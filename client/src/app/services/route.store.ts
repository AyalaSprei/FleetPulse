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

  readonly routes = this._routes.asReadonly();
  readonly conflict = this._conflict.asReadonly();
  readonly error = this._error.asReadonly();
  readonly creating = this._creating.asReadonly();

  readonly openRoutes = computed(() => this._routes().filter(isRouteOpen));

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
    if (this.isBusy(routeId) || this._creating()) return;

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
        this._routes.set(routes);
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
        this.handleWriteError(error, { routeId: route.id, attemptedVersion: route._version });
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
    context: { routeId?: string; attemptedVersion?: number },
  ): void {
    const conflict = toRouteConflict(error, context);

    if (conflict) {
      this._conflict.set(conflict);
      // Pull the winning state so the card shows what actually happened.
      this.refresh();
      return;
    }

    this._error.set(this.describe(error));
  }

  private upsert(route: Route): void {
    this._routes.update((routes) => {
      const index = routes.findIndex((existing) => existing.id === route.id);
      if (index === -1) return [...routes, route];

      const next = [...routes];
      next[index] = route;
      return next;
    });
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
