import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import { FleetApiService } from './fleet-api.service';
import { TelemetryService } from './telemetry.service';
import { isStale, TruckTelemetry } from './telemetry-pipeline';
import { FleetSummary, FleetTruck, TruckView } from '../models/truck.model';

/** The roster rarely changes, but route assignments do — re-read periodically. */
const ROSTER_REFRESH_MS = 30_000;

/** Drives the "stale reading" indicator without waiting for the next SSE frame. */
const CLOCK_TICK_MS = 2_000;

/**
 * Single read-model for the dashboard: the REST roster (names, route ids) merged
 * with the cleaned SSE telemetry (position, speed, fuel).
 *
 * Neither source alone is sufficient — `/api/fleet` has no live updates and the
 * telemetry stream carries no truck names.
 */
@Injectable({ providedIn: 'root' })
export class FleetStore {
  private readonly api = inject(FleetApiService);
  private readonly telemetryService = inject(TelemetryService);

  private readonly _roster = signal<FleetTruck[]>([]);
  private readonly _loading = signal(false);
  private readonly _error = signal<string | null>(null);
  private readonly _lastRosterAt = signal<number | null>(null);
  private readonly _now = signal(Date.now());

  readonly loading = this._loading.asReadonly();
  readonly error = this._error.asReadonly();
  readonly lastRosterAt = this._lastRosterAt.asReadonly();
  /** Ticking clock, so "12s ago" labels stay honest between SSE frames. */
  readonly now = this._now.asReadonly();

  /** Re-exported so the dashboard depends on this store alone. */
  readonly connection = this.telemetryService.connection;
  readonly telemetryStats = this.telemetryService.stats;
  readonly telemetryError = this.telemetryService.lastError;
  readonly retryNotice = this.api.retryNotice;

  readonly trucks = computed<TruckView[]>(() => {
    const telemetry = this.telemetryService.renderTelemetry();
    const roster = this._roster();
    const now = this._now();

    const views = roster.map((truck) => this.toView(truck, telemetry.get(truck.id), now));

    // Trucks seen on the stream but missing from the roster (e.g. the very first
    // fleet request is still retrying a 503) must still reach the map.
    const known = new Set(roster.map((truck) => truck.id));
    for (const [id, state] of telemetry) {
      if (!known.has(id)) views.push(this.toView(null, state, now, id));
    }

    return views.sort((a, b) => a.name.localeCompare(b.name));
  });

  readonly summary = computed<FleetSummary>(() => {
    const trucks = this.trucks();
    const trustedSpeeds = trucks
      .filter((truck) => truck.status === 'active' && truck.speedFault === null)
      .map((truck) => truck.speed)
      .filter((speed): speed is number => speed !== null);

    return {
      total: trucks.length,
      active: trucks.filter((truck) => truck.status === 'active').length,
      idle: trucks.filter((truck) => truck.status === 'idle').length,
      maintenance: trucks.filter((truck) => truck.status === 'maintenance').length,
      lowFuel: trucks.filter((truck) => truck.lowFuel).length,
      sensorFaults: trucks.filter((truck) => truck.speedFault || truck.fuelFault).length,
      stale: trucks.filter((truck) => truck.stale).length,
      averageSpeed: trustedSpeeds.length
        ? trustedSpeeds.reduce((sum, speed) => sum + speed, 0) / trustedSpeeds.length
        : null,
    };
  });

  constructor() {
    const clock = setInterval(() => this._now.set(Date.now()), CLOCK_TICK_MS);
    const rosterPoll = setInterval(() => this.refresh(true), ROSTER_REFRESH_MS);

    inject(DestroyRef).onDestroy(() => {
      clearInterval(clock);
      clearInterval(rosterPoll);
    });
  }

  /** Starts the SSE stream and loads the roster. Safe to call more than once. */
  start(): void {
    this.telemetryService.connect();
    this.refresh();
  }

  /**
   * Reloads the roster. 503s are retried inside FleetApiService; only a final
   * failure surfaces here.
   *
   * @param background suppresses the loading spinner for the periodic poll.
   */
  refresh(background = false): void {
    if (this._loading()) return;

    if (!background) this._loading.set(true);
    this.api.loadFleet().subscribe({
      next: (fleet) => {
        this._roster.set(fleet);
        this._lastRosterAt.set(Date.now());
        this._error.set(null);
        this._loading.set(false);
      },
      error: (error: unknown) => {
        this._error.set(this.describe(error));
        this._loading.set(false);
      },
    });
  }

  private toView(
    roster: FleetTruck | null,
    state: TruckTelemetry | undefined,
    now: number,
    fallbackId?: string,
  ): TruckView {
    const id = roster?.id ?? state?.truckId ?? fallbackId ?? 'unknown';

    if (!state) {
      // Roster-only: show what REST gave us, but never claim it is live data.
      return {
        id,
        name: roster?.name ?? id,
        status: roster?.status ?? 'idle',
        location: roster?.location ?? { lat: 0, lng: 0 },
        heading: roster?.heading ?? 0,
        speed: roster?.speed ?? null,
        rawSpeed: roster?.speed ?? null,
        speedFault: null,
        fuel: roster?.fuel ?? null,
        rawFuel: roster?.fuel ?? null,
        fuelFault: null,
        lowFuel: false,
        engineTemp: roster?.engineTemp ?? null,
        currentRouteId: roster?.currentRouteId ?? null,
        lastReadingAt: null,
        lastAppliedAt: null,
        outOfOrderDropped: 0,
        batchesCollapsed: 0,
        lastBatchSize: 0,
        hasTelemetry: false,
        stale: false,
      };
    }

    return {
      id,
      name: roster?.name ?? id,
      // Telemetry wins: route assignment flips status faster than the poll.
      status: state.status,
      location: state.location,
      heading: state.heading,
      speed: state.speed,
      rawSpeed: state.rawSpeed,
      speedFault: state.speedFault,
      fuel: state.fuel,
      rawFuel: state.rawFuel,
      fuelFault: state.fuelFault,
      lowFuel: state.lowFuel,
      engineTemp: state.engineTemp,
      currentRouteId: roster?.currentRouteId ?? null,
      lastReadingAt: state.lastReadingAt || null,
      lastAppliedAt: state.lastAppliedAt || null,
      outOfOrderDropped: state.outOfOrderDropped,
      batchesCollapsed: state.batchesCollapsed,
      lastBatchSize: state.lastBatchSize,
      hasTelemetry: true,
      stale: isStale(state.lastAppliedAt || null, now),
    };
  }

  private describe(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'status' in error) {
      const status = (error as { status: number }).status;
      if (status === 0) return 'Cannot reach the FleetPulse server — is it running on port 3000?';
      if (status === 503) return 'Fleet service is under heavy load; retries exhausted.';
      return `Fleet request failed (HTTP ${status}).`;
    }
    return 'Fleet request failed.';
  }
}
