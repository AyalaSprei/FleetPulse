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
}
