import { DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { GaugeComponent } from '../gauge/gauge.component';
import { SparklineComponent } from '../sparkline/sparkline.component';
import { AlertPanelComponent } from '../alert-panel/alert-panel.component';
import { FleetStore } from '../../services/fleet.store';
import { RouteStore } from '../../services/route.store';
import { DispatcherIdentityService } from '../../services/dispatcher-identity.service';
import { CHART_WINDOW_MS, VehicleDetailStore } from '../../services/vehicle-detail.store';
import { HistorySample, windowOf } from '../../services/telemetry-history';
import { Scale, SeriesPoint, autoScale, fixedScale } from '../../services/sparkline';
import { LOW_FUEL_THRESHOLD_PCT } from '../../services/telemetry-pipeline';
import { Route } from '../../models/route.model';
import { TruckView } from '../../models/truck.model';

/** Above this the engine is running hot; the simulator tops out near 99°C. */
const HOT_ENGINE_C = 95;

interface MetricChart {
  key: 'speed' | 'fuel' | 'engineTemp';
  label: string;
  unit: string;
  points: SeriesPoint[];
  scale: Scale;
  tone: 'ok' | 'warn' | 'danger';
}

/**
 * Detail panel for one truck: live gauges, the accumulated time series, the
 * odometer, the assigned route and the alert channel.
 *
 * Live metrics come from the telemetry pipeline via `FleetStore`, never from
 * `GET /api/fleet/:truckId` — that endpoint reports the simulator's internal
 * values, which are free of the injected sensor faults, so reading them here
 * would show a different speed than the truck list two panels away.
 */
@Component({
  selector: 'app-vehicle-detail',
  imports: [DecimalPipe, GaugeComponent, SparklineComponent, AlertPanelComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './vehicle-detail.component.html',
  styleUrl: './vehicle-detail.component.css',
})
export class VehicleDetailComponent {
  private readonly fleet = inject(FleetStore);
  private readonly routes = inject(RouteStore);
  private readonly identity = inject(DispatcherIdentityService);
  private readonly store = inject(VehicleDetailStore);

  readonly detail = this.store.detail;
  readonly detailError = this.store.detailError;
  readonly detailLoading = this.store.detailLoading;
  readonly seedState = this.store.seedState;
  readonly counts = this.store.counts;
  readonly now = this.fleet.now;
  readonly chartWindowLabel = `${Math.round(CHART_WINDOW_MS / 60_000)}m`;

  readonly truck = computed<TruckView | null>(() => {
    const id = this.store.selectedTruckId();
    return id === null ? null : (this.fleet.trucks().find((t) => t.id === id) ?? null);
  });

  /** Samples inside the visible window, oldest first. */
  readonly visible = computed<readonly HistorySample[]>(() =>
    windowOf(this.store.samples(), CHART_WINDOW_MS),
  );

  /**
   * Fixed time axis, anchored to the newest sample. Deriving it from the data
   * would make the whole chart shift horizontally whenever a gap appeared.
   */
  readonly domain = computed(() => {
    const samples = this.visible();
    if (samples.length === 0) return undefined;
    const to = samples[samples.length - 1].t;
    return { from: to - CHART_WINDOW_MS, to };
  });

  readonly speedScale = computed(() =>
    // Always show the 0–80 band the simulator operates in, so a slow truck's
    // jitter is not magnified into dramatic peaks.
    autoScale(this.visible().map((s) => s.speed), { include: [0, 80], hardMin: 0 }),
  );

  readonly fuelScale = fixedScale(0, 100);

  readonly tempScale = computed(() =>
    autoScale(this.visible().map((s) => s.engineTemp), {
      include: [70, 100],
      minSpan: 20,
      padFraction: 0.08,
    }),
  );

  readonly charts = computed<MetricChart[]>(() => {
    const samples = this.visible();
    const truck = this.truck();

    const toPoints = (
      pick: (sample: HistorySample) => number | null,
      held: (sample: HistorySample) => boolean,
    ): SeriesPoint[] =>
      samples.map((sample) => ({
        t: sample.t,
        value: pick(sample),
        // Backfilled points are provisional for the same reason held ones are:
        // neither was measured at the instant it is plotted.
        provisional: held(sample) || sample.source === 'seed',
      }));

    return [
      {
        key: 'speed',
        label: 'Speed',
        unit: 'km/h',
        points: toPoints((s) => s.speed, (s) => s.speedHeld),
        scale: this.speedScale(),
        tone: truck?.speedFault ? 'warn' : 'ok',
      },
      {
        key: 'fuel',
        label: 'Fuel',
        unit: '%',
        points: toPoints((s) => s.fuel, (s) => s.fuelHeld),
        scale: this.fuelScale,
        tone: truck?.lowFuel ? 'danger' : truck?.fuelFault ? 'warn' : 'ok',
      },
      {
        key: 'engineTemp',
        label: 'Engine temp',
        unit: '°C',
        points: toPoints((s) => s.engineTemp, () => false),
        scale: this.tempScale(),
        tone: (truck?.engineTemp ?? 0) >= HOT_ENGINE_C ? 'warn' : 'ok',
      },
    ];
  });

  readonly fuelTone = computed<'ok' | 'warn' | 'danger'>(() => {
    const truck = this.truck();
    if (truck?.lowFuel) return 'danger';
    if (truck?.fuelFault) return 'warn';
    return (truck?.fuel ?? 100) <= LOW_FUEL_THRESHOLD_PCT ? 'warn' : 'ok';
  });

  readonly tempTone = computed<'ok' | 'warn' | 'danger'>(() =>
    (this.truck()?.engineTemp ?? 0) >= HOT_ENGINE_C ? 'warn' : 'ok',
  );

  readonly speedTone = computed<'ok' | 'warn' | 'danger'>(() =>
    this.truck()?.speedFault ? 'warn' : 'ok',
  );

  /** The truck's open route. Read-only here — writes belong to the Routes tab. */
  readonly route = computed<Route | null>(() => {
    const truck = this.truck();
    if (truck === null) return null;

    // Matched on `route.truckId`, which reassign updates, rather than on the
    // roster's `currentRouteId`, which is only as fresh as the last poll.
    return this.routes.openRoutes().find((r) => r.truckId === truck.id) ?? null;
  });

  /** A completed or cancelled route the truck finished most recently. */
  readonly lastClosedRoute = computed<Route | null>(() => {
    const truck = this.truck();
    if (truck === null || this.route() !== null) return null;

    const closed = this.routes
      .routes()
      .filter((r) => r.truckId === truck.id)
      .sort((a, b) => (b.lastModifiedAt ?? b.assignedAt) - (a.lastModifiedAt ?? a.assignedAt));

    return closed[0] ?? null;
  });

  readonly speedFaultNote = computed(() => {
    const truck = this.truck();
    if (!truck?.speedFault) return null;
    const raw = truck.rawSpeed !== null ? `${truck.rawSpeed.toFixed(0)} km/h` : 'an invalid value';
    return `Speed sensor is reporting ${raw}. Showing the last trusted reading instead.`;
  });

  readonly fuelFaultNote = computed(() =>
    this.truck()?.fuelFault
      ? 'Fuel sensor glitch — holding the last trusted level and suppressing the low-fuel alert.'
      : null,
  );

  who(actor: string | null | undefined): string {
    return this.identity.label(actor);
  }

  /** Compact "12s ago" for the newest accepted reading. */
  age(): string {
    const truck = this.truck();
    if (!truck || truck.lastAppliedAt === null) return 'no telemetry yet';
    const seconds = Math.max(0, Math.round((this.now() - truck.lastAppliedAt) / 1000));
    return seconds < 60 ? `${seconds}s ago` : `${Math.floor(seconds / 60)}m ago`;
  }

  close(): void {
    this.store.select(null);
  }

  refreshDetail(): void {
    this.store.refreshDetail();
  }
}
