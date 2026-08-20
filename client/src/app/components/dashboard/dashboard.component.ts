import { DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, OnInit, signal } from '@angular/core';
import { FleetMapComponent } from '../fleet-map/fleet-map.component';
import { TruckListComponent } from '../truck-list/truck-list.component';
import { RouteManagerComponent } from '../route-manager/route-manager.component';
import { PresenceBarComponent } from '../presence-bar/presence-bar.component';
import { VehicleDetailComponent } from '../vehicle-detail/vehicle-detail.component';
import { FleetStore } from '../../services/fleet.store';
import { RouteStore } from '../../services/route.store';
import { DispatcherPresenceService } from '../../services/dispatcher-presence.service';
import { VehicleDetailStore } from '../../services/vehicle-detail.store';
import { ConnectionState } from '../../models/telemetry.model';

const CONNECTION_LABELS: Record<ConnectionState, string> = {
  idle: 'Not connected',
  connecting: 'Connecting…',
  open: 'Live',
  reconnecting: 'Reconnecting…',
  closed: 'Disconnected',
};

/**
 * Phase 1 dashboard: fleet overview, live SSE telemetry and the truck map.
 *
 * It orchestrates only — the roster/telemetry merge lives in FleetStore and all
 * sensor-quirk handling lives in the telemetry pipeline.
 */
@Component({
  selector: 'app-dashboard',
  imports: [
    DecimalPipe,
    FleetMapComponent,
    TruckListComponent,
    RouteManagerComponent,
    PresenceBarComponent,
    VehicleDetailComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './dashboard.component.html',
  styleUrl: './dashboard.component.css',
})
export class DashboardComponent implements OnInit {
  private readonly store = inject(FleetStore);
  private readonly routes = inject(RouteStore);
  private readonly presence = inject(DispatcherPresenceService);
  private readonly detail = inject(VehicleDetailStore);

  readonly panel = signal<'fleet' | 'routes'>('fleet');
  readonly openRouteCount = computed(() => this.routes.openRoutes().length);
  readonly viewersByTruck = this.presence.viewersByTruck;

  readonly trucks = this.store.trucks;
  readonly summary = this.store.summary;
  readonly now = this.store.now;
  readonly loading = this.store.loading;
  readonly error = this.store.error;
  readonly retryNotice = this.store.retryNotice;
  readonly telemetryStats = this.store.telemetryStats;
  readonly telemetryError = this.store.telemetryError;

  /**
   * Owned by VehicleDetailStore so the map, the roster, the detail panel and the
   * presence beacon all read one value rather than four copies of it.
   */
  readonly selectedTruckId = this.detail.selectedTruckId;

  readonly connectionLabel = computed(() => CONNECTION_LABELS[this.store.connection()]);
  readonly connectionState = this.store.connection;

  /** Kept as a computed so the template avoids narrowing a `number | null` pipe input. */
  readonly averageSpeedLabel = computed(() => {
    const average = this.summary().averageSpeed;
    return average === null ? '—' : average.toFixed(0);
  });

  readonly selectedTruck = computed(() => {
    const id = this.selectedTruckId();
    return id === null ? null : (this.trucks().find((truck) => truck.id === id) ?? null);
  });

  ngOnInit(): void {
    this.store.start();
    this.routes.start();
    this.presence.connect();
  }

  showPanel(panel: 'fleet' | 'routes'): void {
    this.panel.set(panel);
  }

  onSelect(truckId: string): void {
    // Clicking the selected truck again clears the selection. The store also
    // broadcasts the change to the other dispatchers.
    this.detail.toggle(truckId);
  }

  retry(): void {
    this.store.refresh();
  }
  
}
