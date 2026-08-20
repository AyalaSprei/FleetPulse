import { HttpErrorResponse } from '@angular/common/http';
import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import { RouteApiService, toRouteConflict } from './route-api.service';
import { FleetStore } from './fleet.store';
import { FleetSocketService } from './fleet-socket.service';
import {
  CreateRouteInput,
  isRouteOpen,
  Route,
  RouteConflict,
  RouteStatus,
  UpdateRouteInput,
} from '../models/route.model';

/**
 * Fallback poll. Route changes normally arrive over the WebSocket, so this only
 * has to cover a dropped socket — hence the long interval.
 */
const ROUTES_REFRESH_MS = 30_000;

/**
 * A rejected write held open for the dispatcher to resolve.
 *
 * While one of these exists its route is **quarantined**: neither the fallback
 * poll nor the `route_updated` broadcast may write to it. The winning version is
 * captured in `theirs` instead of being merged, so the dispatcher keeps looking
 * at the state they acted on until they choose.
 */
export interface PendingConflict {
  routeId: string;
  /** The route as the dispatcher saw it when they acted. Stays on screen. */
  mine: Route;
  /** The change they attempted, replayed verbatim if they choose to force it. */
  changes: UpdateRouteInput;
  /** The winning server state, held aside rather than applied. */
  theirs: Route | null;
  /** Who made the last change to the winning route, read off the route itself. */
  by: string | null;
  conflict: RouteConflict;
}

/**
 * The most recent actor the route object records.
 *
 * This is why the winning route is fetched at all. The server's three 409 bodies
 * do not consistently name anyone — the mid-processing conflict
 * (`server.js:283`) returns only `{ error, currentVersion }` — but the route
 * *itself* always carries who touched it last.
 */
function lastActor(route: Route): string | null {
  return route.lastModifiedBy ?? route.reassignedBy ?? route.assignedBy ?? null;
}

/**
 * Route state and write operations.
 *
 * On a 409 the local copy is refreshed from the server before the conflict is
 * surfaced, so the dispatcher is looking at the winning version — not the stale
 * one their write was rejected against.
 */
@Injectable({ providedIn: 'root' })
export class RouteStore {
  private readonly api = inject(RouteApiService);
  private readonly fleet = inject(FleetStore);
  private readonly socket = inject(FleetSocketService);

  private readonly _routes = signal<Route[]>([]);
  private readonly _conflict = signal<RouteConflict | null>(null);
  private readonly _error = signal<string | null>(null);
  private readonly _busy = signal<ReadonlySet<string>>(new Set());
  private readonly _creating = signal(false);
  private readonly _remotelyChanged = signal<ReadonlySet<string>>(new Set());
  private readonly _pending = signal<ReadonlyMap<string, PendingConflict>>(new Map());

  readonly routes = this._routes.asReadonly();
  readonly conflict = this._conflict.asReadonly();
  readonly pending = this._pending.asReadonly();
  readonly error = this._error.asReadonly();
  readonly creating = this._creating.asReadonly();

  readonly openRoutes = computed(() => this._routes().filter(isRouteOpen));

  /**
   * The conflict awaiting a decision.
   *
   * Deliberately independent of `_conflict`, which every subsequent write clears
   * — assigning another route must not erase the banner and strand a route in
   * quarantine with no way to resolve it.
   */
  readonly firstPending = computed<PendingConflict | null>(
    () => [...this._pending().values()][0] ?? null,
  );

  readonly sortedRoutes = computed(() =>
    [...this._routes()].sort((a, b) => {
      // Open routes first, newest first within each group.
      const openDelta = Number(isRouteOpen(b)) - Number(isRouteOpen(a));
      return openDelta !== 0 ? openDelta : b.assignedAt - a.assignedAt;
    }),
  );

  /** Trucks that can take a new route: not in maintenance, not already assigned. */
  readonly assignableTrucks = computed(() => {
    const taken = new Set(this.openRoutes().map((route) => route.truckId));
    return this.fleet
      .trucks()
      .filter((truck) => truck.status !== 'maintenance' && !taken.has(truck.id));
  });

  constructor() {
    const poll = setInterval(() => this.refresh(), ROUTES_REFRESH_MS);
    inject(DestroyRef).onDestroy(() => clearInterval(poll));

    // Live updates from other dispatchers. The server broadcasts the full route
    // object, so we merge it directly instead of re-fetching the whole list.
    this.socket.messages.subscribe((message) => {
      switch (message.type) {
        case 'route_assigned':
        case 'route_updated':
        case 'route_reassigned':
          this.upsert(message.route);
          this.noteRemoteChange(message.route.id);
          // Assignment and completion both change truck status/currentRouteId.
          this.fleet.refresh(true);
          break;

        case 'fleet_reset':
          this._routes.set([]);
          // Every route it referred to is gone; there is nothing left to resolve.
          this._pending.set(new Map());
          this._conflict.set(null);
          this.fleet.refresh(true);
          break;

        default:
          break;
      }
    });
  }

  isBusy(routeId: string): boolean {
    return this._busy().has(routeId);
  }

  /** True briefly after another dispatcher changed this route, so the card can flag it. */
  isRemotelyChanged(routeId: string): boolean {
    return this._remotelyChanged().has(routeId);
  }

  /**
   * Marks a route as just-changed-by-someone-else. Skipped while we have an
   * in-flight write of our own, so our own broadcast does not flash at us.
   */
  private noteRemoteChange(routeId: string): void {
    // A frozen route already has an explicit banner; a "changed" flash on top of
    // it would suggest the card updated, which is the opposite of what happened.
    if (this.isBusy(routeId) || this._creating() || this.isFrozen(routeId)) return;

    this._remotelyChanged.update((current) => new Set(current).add(routeId));
    setTimeout(() => {
      this._remotelyChanged.update((current) => {
        const next = new Set(current);
        next.delete(routeId);
        return next;
      });
    }, 6_000);
  }

  truckName(truckId: string): string {
    return this.fleet.trucks().find((truck) => truck.id === truckId)?.name ?? truckId;
  }

  dismissConflict(): void {
    this._conflict.set(null);
  }

  start(): void {
    this.refresh();
  }

  refresh(): void {
    this.api.loadRoutes().subscribe({
      next: (routes) => {
        this.applyServerRoutes(routes);
        this._error.set(null);
      },
      error: (error: unknown) => this._error.set(this.describe(error)),
    });
  }

  create(input: CreateRouteInput): void {
    if (this._creating()) return;

    this._creating.set(true);
    this._conflict.set(null);

    this.api.createRoute(input).subscribe({
      next: (route) => {
        this.upsert(route);
        this._creating.set(false);
        this._error.set(null);
        // Assignment flips the truck to active and sets currentRouteId.
        this.fleet.refresh(true);
      },
      error: (error: unknown) => {
        this._creating.set(false);
        this.handleWriteError(error, {});
      },
    });
  }

  updateStatus(route: Route, status: RouteStatus): void {
    this.update(route, { status });
  }

  update(route: Route, changes: UpdateRouteInput): void {
    if (this.isBusy(route.id)) return;

    this.markBusy(route.id, true);
    this._conflict.set(null);

    this.api.updateRoute(route, changes).subscribe({
      next: (updated) => {
        this.upsert(updated);
        this.markBusy(route.id, false);
        this._error.set(null);
        if (!isRouteOpen(updated)) this.fleet.refresh(true);
      },
      error: (error: unknown) => {
        this.markBusy(route.id, false);
        this.handleWriteError(error, {
          routeId: route.id,
          attemptedVersion: route._version,
          // Retained so the rejected change can be shown and, if the dispatcher
          // insists, replayed against whichever version won.
          mine: route,
          changes,
        });
      },
    });
  }

  reassign(route: Route, newTruckId: string): void {
    if (this.isBusy(route.id)) return;

    this.markBusy(route.id, true);
    this._conflict.set(null);

    this.api.reassignRoute(route, newTruckId).subscribe({
      next: (updated) => {
        this.upsert(updated);
        this.markBusy(route.id, false);
        this._error.set(null);
        // Both the old and new truck change status.
        this.fleet.refresh(true);
      },
      error: (error: unknown) => {
        this.markBusy(route.id, false);
        this.handleWriteError(error, { routeId: route.id, attemptedVersion: route._version });
      },
    });
  }

  private handleWriteError(
    error: unknown,
    context: {
      routeId?: string;
      attemptedVersion?: number;
      mine?: Route;
      changes?: UpdateRouteInput;
    },
  ): void {
    const conflict = toRouteConflict(error, context);

    if (conflict) {
      this._conflict.set(conflict);

      // Only a version conflict has a "mine versus theirs" to resolve. The
      // truck-busy 409 is about a *different* route we never held a version of,
      // and reassign is not version-guarded at all, so neither is frozen.
      if (conflict.kind === 'version' && context.mine && context.changes) {
        this.freeze(context.mine, context.changes, conflict);
      }

      // Registered before the re-read on purpose: `applyServerRoutes` then
      // captures the winning version into `theirs` instead of displaying it.
      this.refresh();
      return;
    }

    this._error.set(this.describe(error));
  }

  private freeze(mine: Route, changes: UpdateRouteInput, conflict: RouteConflict): void {
    this._pending.update((current) =>
      new Map(current).set(mine.id, {
        routeId: mine.id,
        mine,
        changes,
        theirs: null,
        by: conflict.by,
        conflict,
      }),
    );
  }

  private release(routeId: string): void {
    this._pending.update((current) => {
      if (!current.has(routeId)) return current;
      const next = new Map(current);
      next.delete(routeId);
      return next;
    });

    if (this._conflict()?.routeId === routeId) this._conflict.set(null);
  }

  isFrozen(routeId: string): boolean {
    return this._pending().has(routeId);
  }

  pendingFor(routeId: string): PendingConflict | null {
    return this._pending().get(routeId) ?? null;
  }

  /** Adopt the version that won and let the route go live again. */
  keepTheirs(routeId: string): void {
    const entry = this._pending().get(routeId);
    if (!entry) return;

    const winner = entry.theirs;
    this.release(routeId);

    // Written after release so it is not caught by the quarantine it resolves.
    if (winner) this.writeRoute(winner);
    else this.refresh();
  }

  /**
   * Re-send the original change against the version that won.
   *
   * The server accepts any status string, so this really can override a
   * transition the dispatcher might not want — which is exactly why it is a
   * deliberate second click and never automatic.
   */
  applyMine(routeId: string): void {
    const entry = this._pending().get(routeId);
    if (!entry) return;

    const base = entry.theirs;
    const changes = entry.changes;

    this.release(routeId);

    if (!base) {
      // Never learned the winning version, so there is no safe If-Match to send.
      this.refresh();
      return;
    }

    // Shown before the write lands, so a second rejection re-freezes against the
    // newer version rather than stacking on a stale one.
    this.writeRoute(base);
    this.update(base, changes);
  }

  private upsert(route: Route): void {
    // Quarantine. This is the path the other dispatcher's successful PATCH takes
    // into our list, and it is the reason suppressing the REST re-read alone
    // would not have frozen anything.
    if (this._pending().has(route.id)) {
      this.holdIncoming(route);
      return;
    }

    this.writeRoute(route);
  }

  private writeRoute(route: Route): void {
    this._routes.update((routes) => {
      const index = routes.findIndex((existing) => existing.id === route.id);
      if (index === -1) return [...routes, route];

      const next = [...routes];
      next[index] = route;
      return next;
    });
  }

  /**
   * Captures a winning version without showing it.
   *
   * Version-guarded so a slow poll cannot replace a newer broadcast that already
   * arrived — the same only-move-forward rule the telemetry pipeline uses.
   */
  private holdIncoming(route: Route): void {
    this._pending.update((current) => {
      const entry = current.get(route.id);
      if (!entry) return current;
      if (entry.theirs !== null && route._version <= entry.theirs._version) return current;

      const next = new Map(current);
      next.set(route.id, { ...entry, theirs: route, by: lastActor(route) });
      return next;
    });
  }

  /**
   * Applies a freshly fetched list, leaving quarantined routes as the dispatcher
   * last saw them while still capturing what the server now says.
   */
  private applyServerRoutes(incoming: Route[]): void {
    const pending = this._pending();
    if (pending.size === 0) {
      this._routes.set(incoming);
      return;
    }

    for (const route of incoming) {
      if (pending.has(route.id)) this.holdIncoming(route);
    }

    this._routes.set(incoming.map((route) => pending.get(route.id)?.mine ?? route));
  }

  private markBusy(routeId: string, busy: boolean): void {
    this._busy.update((current) => {
      const next = new Set(current);
      if (busy) next.add(routeId);
      else next.delete(routeId);
      return next;
    });
  }

  private describe(error: unknown): string {
    if (error instanceof HttpErrorResponse) {
      const body = error.error as { error?: string } | null;
      if (error.status === 0) return 'Cannot reach the FleetPulse server.';
      if (error.status === 401) return 'Missing dispatcher identity — reload the page.';
      return body?.error ?? `Route request failed (HTTP ${error.status}).`;
    }
    return 'Route request failed.';
  }
}
