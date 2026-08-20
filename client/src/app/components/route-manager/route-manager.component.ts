

import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouteCardComponent, ReassignRequest, StatusChangeRequest } from '../route-card/route-card.component';
import { RouteStore } from '../../services/route.store';
import { FleetStore } from '../../services/fleet.store';
import { DispatcherIdentityService } from '../../services/dispatcher-identity.service';
import { ROUTE_PRIORITIES, RoutePriority } from '../../models/route.model';

/**
 * Route management panel: create, advance status, reassign, and surface 409
 * conflicts with the name of whoever the server says made the clashing change.
 */
@Component({
  selector: 'app-route-manager',
  imports: [RouteCardComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './route-manager.component.html',
  styleUrl: './route-manager.component.css',
})
export class RouteManagerComponent {
  private readonly store = inject(RouteStore);
  private readonly fleet = inject(FleetStore);
  private readonly identity = inject(DispatcherIdentityService);

  readonly routes = this.store.sortedRoutes;
  readonly conflict = this.store.conflict;
  readonly error = this.store.error;
  readonly creating = this.store.creating;
  readonly assignableTrucks = this.store.assignableTrucks;
  readonly priorities = ROUTE_PRIORITIES;
  readonly dispatcherLabel = this.identity.label(this.identity.id);

  readonly truckId = signal('');
  readonly destination = signal('');
  readonly priority = signal<RoutePriority>('normal');
  readonly notes = signal('');

  readonly canSubmit = computed(
    () => this.truckId() !== '' && this.destination().trim() !== '' && !this.creating(),
  );

  /**
   * One short sentence explaining the rejection, phrased per conflict kind.
   *
   * The Phase 2 rule still holds: when the server does not name an actor we say
   * so plainly rather than writing "someone else" and letting it read like
   * attribution the response never contained.
   */
  readonly conflictReason = computed<string>(() => {
    // The frozen entry keeps its own copy, so the message survives a later write
    // clearing the transient conflict signal.
    const clash = this.frozen()?.conflict ?? this.conflict();
    if (clash === null) return '';

    // Prefer the name read off the winning route: the mid-processing 409 names
    // nobody, but the route object always records who touched it last.
    const actor = this.frozenBy() ?? (clash.by === null ? null : this.who(clash.by));

    switch (clash.kind) {
      case 'version':
        return actor === null
          ? 'It changed on the server first, and the response did not say who changed it.'
          : `Because ${actor} changed the status first.`;

      case 'truck-busy':
        return actor === null
          ? 'That truck already has a route.'
          : `Because ${actor} already assigned that truck.`;

      case 'target-busy':
        return 'The truck you reassigned to already has a route.';

      default:
        return clash.message;
    }
  });

  /**
   * The frozen route awaiting a decision, if any.
   *
   * While this is non-null the route below is deliberately *not* live: it shows
   * what the dispatcher acted on, and the winning version is held aside.
   */
  readonly frozen = this.store.firstPending;

  /** The banner is shown for a frozen route or for a plain unresolved conflict. */
  readonly showConflict = computed(() => this.frozen() !== null || this.conflict() !== null);

  /** Who the winning route says touched it last. */
  readonly frozenBy = computed<string | null>(() => {
    const by = this.frozen()?.by ?? null;
    return by === null ? null : this.who(by);
  });

  /** The status the dispatcher tried to set, when the change was a status change. */
  readonly attemptedStatus = computed<string | null>(() => this.frozen()?.changes.status ?? null);

  readonly winningStatus = computed<string | null>(() => this.frozen()?.theirs?.status ?? null);

  /** Versions and route id, kept off the banner but available on hover. */
  readonly conflictDetail = computed<string>(() => {
    const clash = this.frozen()?.conflict ?? this.conflict();
    if (clash === null) return '';

    const parts: string[] = [];
    if (clash.routeId) parts.push(clash.routeId);
    if (clash.yourVersion !== null) parts.push(`your v${clash.yourVersion}`);
    if (clash.currentVersion !== null) parts.push(`server v${clash.currentVersion}`);
    parts.push(clash.message);

    return parts.join(' · ');
  });

  /** Trucks a given route can move to — excludes its current truck. */
  reassignTargets(currentTruckId: string) {
    return this.assignableTrucks().filter((truck) => truck.id !== currentTruckId);
  }

  truckName(truckId: string): string {
    return this.store.truckName(truckId);
  }

  isBusy(routeId: string): boolean {
    return this.store.isBusy(routeId);
  }

  isRemotelyChanged(routeId: string): boolean {
    return this.store.isRemotelyChanged(routeId);
  }

  who(actor: string | null): string {
    return this.identity.label(actor);
  }

  setTruck(event: Event): void {
    this.truckId.set((event.target as HTMLSelectElement).value);
  }

  setDestination(event: Event): void {
    this.destination.set((event.target as HTMLInputElement).value);
  }

  setPriority(event: Event): void {
    this.priority.set((event.target as HTMLSelectElement).value as RoutePriority);
  }

  setNotes(event: Event): void {
    this.notes.set((event.target as HTMLInputElement).value);
  }

  submit(event: Event): void {
    event.preventDefault();
    if (!this.canSubmit()) return;

    this.store.create({
      truckId: this.truckId(),
      destination: this.destination().trim(),
      priority: this.priority(),
      notes: this.notes().trim(),
    });

    this.truckId.set('');
    this.destination.set('');
    this.notes.set('');
    this.priority.set('normal');
  }

  onStatusChange({ route, status }: StatusChangeRequest): void {
    this.store.updateStatus(route, status);
  }

  onReassign({ route, newTruckId }: ReassignRequest): void {
    this.store.reassign(route, newTruckId);
  }

  dismissConflict(): void {
    this.store.dismissConflict();
  }

  refresh(): void {
    this.store.refresh();
    this.fleet.refresh(true);
  }

  /**
   * Re-reads the winning state and clears the banner.
   *
   * The store already refreshes when a 409 comes back, so this is usually a
   * confirmation rather than a repair — but it is the one action the dispatcher
   * can take, and it guarantees they are looking at the current version before
   * they retry.
   */
  loadLatest(): void {
    this.refresh();
    this.dismissConflict();
  }

  /** Adopt the version that won and let the route update live again. */
  keepTheirs(): void {
    const frozen = this.frozen();
    if (frozen) this.store.keepTheirs(frozen.routeId);
  }

  /** Re-send the rejected change against the version that won. */
  applyMine(): void {
    const frozen = this.frozen();
    if (frozen) this.store.applyMine(frozen.routeId);
  }
}
