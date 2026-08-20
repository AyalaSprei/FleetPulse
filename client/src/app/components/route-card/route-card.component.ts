import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { DispatcherIdentityService } from '../../services/dispatcher-identity.service';
import { NEXT_ROUTE_STATUSES, Route, RouteStatus, isRouteOpen } from '../../models/route.model';
import { TruckView } from '../../models/truck.model';

export interface ReassignRequest {
  route: Route;
  newTruckId: string;
}

export interface StatusChangeRequest {
  route: Route;
  status: RouteStatus;
}

/** One line of the route's attribution, straight from the server's fields. */
interface AuditLine {
  label: string;
  actor: string;
  at: number;
}

@Component({
  selector: 'app-route-card',
  imports: [DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './route-card.component.html',
  styleUrl: './route-card.component.css',
})
export class RouteCardComponent {
  private readonly identity = inject(DispatcherIdentityService);

  readonly route = input.required<Route>();
  readonly truckName = input.required<string>();
  readonly reassignTargets = input.required<TruckView[]>();
  readonly busy = input(false);
  /** Another dispatcher just changed this route (arrived over the WebSocket). */
  readonly remotelyChanged = input(false);

  readonly statusChange = output<StatusChangeRequest>();
  readonly reassign = output<ReassignRequest>();

  readonly isOpen = computed(() => isRouteOpen(this.route()));

  readonly nextStatuses = computed<readonly RouteStatus[]>(
    () => NEXT_ROUTE_STATUSES[this.route().status],
  );

  /**
   * Who created the route and who touched it last.
   *
   * The server keeps only the most recent editor per change type, so this is at
   * most three lines however many times the route changed — `_version` is shown
   * alongside so a partial record is visible as partial.
   */
  readonly audit = computed<AuditLine[]>(() => {
    const route = this.route();
    const lines: AuditLine[] = [
      { label: 'Created by', actor: route.assignedBy, at: route.assignedAt },
    ];

    if (route.reassignedBy && route.reassignedAt) {
      lines.push({ label: 'Reassigned by', actor: route.reassignedBy, at: route.reassignedAt });
    }
    if (route.lastModifiedBy && route.lastModifiedAt) {
      lines.push({ label: 'Changed by', actor: route.lastModifiedBy, at: route.lastModifiedAt });
    }

    return lines.sort((a, b) => a.at - b.at);
  });

  /**
   * Changes the server counted (`_version - 1`) but cannot attribute, because
   * each `*By` field holds only the latest actor.
   */
  readonly unattributedChanges = computed(() => {
    const route = this.route();
    const named = (route.reassignedAt ? 1 : 0) + (route.lastModifiedAt ? 1 : 0);
    return Math.max(0, route._version - 1 - named);
  });

  who(actor: string): string {
    return this.identity.label(actor);
  }

  onStatus(status: RouteStatus): void {
    this.statusChange.emit({ route: this.route(), status });
  }

  onReassign(event: Event): void {
    const select = event.target as HTMLSelectElement;
    const newTruckId = select.value;
    if (!newTruckId) return;

    select.value = '';
    this.reassign.emit({ route: this.route(), newTruckId });
  }
}
