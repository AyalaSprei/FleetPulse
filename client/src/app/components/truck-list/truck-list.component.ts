import { DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { TruckView } from '../../models/truck.model';
import { DispatcherPresence } from '../../models/presence.model';

/**
 * Roster panel. Presentational only — it receives already-cleaned data and is
 * responsible for making the cleaning *visible* (faults annotated, not hidden).
 */
@Component({
  selector: 'app-truck-list',
  imports: [DecimalPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './truck-list.component.html',
  styleUrl: './truck-list.component.css',
})
export class TruckListComponent {
  readonly trucks = input.required<TruckView[]>();
  readonly selectedTruckId = input<string | null>(null);
  readonly now = input.required<number>();
  /** Other dispatchers currently viewing each truck, keyed by truckId. */
  readonly viewersByTruck = input<ReadonlyMap<string, DispatcherPresence[]>>(new Map());

  readonly truckSelected = output<string>();

  /** Speed is only ever shown when the sensor is trusted. */
  speedLabel(truck: TruckView): string {
    if (truck.speedFault !== null) {
      return truck.speed !== null ? `${truck.speed.toFixed(0)}*` : '—';
    }
    return truck.speed !== null ? truck.speed.toFixed(0) : '—';
  }

  speedFaultNote(truck: TruckView): string | null {
    if (truck.speedFault === null) return null;
    const raw = truck.rawSpeed !== null ? `${truck.rawSpeed.toFixed(0)} km/h` : 'invalid value';
    return truck.speed !== null
      ? `Speed sensor reporting ${raw} — showing last trusted reading`
      : `Speed sensor reporting ${raw} — no trusted reading yet`;
  }

  fuelFaultNote(truck: TruckView): string | null {
    if (truck.fuelFault === null) return null;
    return 'Fuel sensor glitch — holding last trusted level, low-fuel alert suppressed';
  }

  fuelPercent(truck: TruckView): number {
    return truck.fuel === null ? 0 : Math.max(0, Math.min(100, truck.fuel));
  }

  /** Compact "12s ago" for the last accepted reading. */
  age(truck: TruckView): string {
    if (truck.lastAppliedAt === null) return 'no telemetry';
    const seconds = Math.max(0, Math.round((this.now() - truck.lastAppliedAt) / 1000));
    if (seconds < 60) return `${seconds}s ago`;
    return `${Math.floor(seconds / 60)}m ago`;
  }

  viewers(truckId: string): DispatcherPresence[] {
    return this.viewersByTruck().get(truckId) ?? [];
  }

  viewerTitle(truckId: string): string {
    const names = this.viewers(truckId).map((viewer) => viewer.name);
    return names.length ? `Also viewing: ${names.join(', ')}` : '';
  }

  select(truckId: string): void {
    this.truckSelected.emit(truckId);
  }
}
