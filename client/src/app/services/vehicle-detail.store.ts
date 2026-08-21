import { HttpErrorResponse } from '@angular/common/http';
import { computed, effect, inject, Injectable, signal } from '@angular/core';
import { FleetApiService } from './fleet-api.service';
import { TelemetryService } from './telemetry.service';
import { FleetSocketService } from './fleet-socket.service';
import { DispatcherPresenceService } from './dispatcher-presence.service';
import {
  HISTORY_CAPACITY,
  HistorySample,
  appendLive,
  mergeSeed,
  sampleCounts,
  sampleFromTelemetry,
  seedFromHistory,
} from './telemetry-history';
import { TruckDetail } from '../models/truck.model';

/** Trailing window drawn on the charts (~2 minutes at the 2s cadence). */
export const CHART_WINDOW_MS = 120_000;

type SeedState = 'pending' | 'loaded' | 'failed';

/**
 * The vehicle detail panel's state: which truck is selected, its odometer
 * snapshot, and the per-truck chart series.
 *
 * Selection lives here rather than in the dashboard component so the panel, the
 * map, the roster and the presence beacon all read one value.
 *
 * History accumulates for **every** truck, not just the selected one, so
 * switching back to a truck shows what was actually measured while you were
 * away instead of re-seeding synthetic data. Twelve trucks x 150 samples is
 * negligible, and it is bounded.
 */
@Injectable({ providedIn: 'root' })
export class VehicleDetailStore {
  private readonly api = inject(FleetApiService);
  private readonly telemetry = inject(TelemetryService);
  private readonly socket = inject(FleetSocketService);
  private readonly presence = inject(DispatcherPresenceService);

  private readonly _selectedTruckId = signal<string | null>(null);
  private readonly _history = signal<ReadonlyMap<string, readonly HistorySample[]>>(new Map());
  private readonly _seeds = signal<ReadonlyMap<string, SeedState>>(new Map());

  private readonly _detail = signal<TruckDetail | null>(null);
  private readonly _detailLoading = signal(false);
  private readonly _detailError = signal<string | null>(null);

  readonly selectedTruckId = this._selectedTruckId.asReadonly();
  readonly detail = this._detail.asReadonly();
  readonly detailLoading = this._detailLoading.asReadonly();
  readonly detailError = this._detailError.asReadonly();

  /** Chart series for the selected truck, oldest first. */
  readonly samples = computed<readonly HistorySample[]>(() => {
    const id = this._selectedTruckId();
    return id === null ? [] : (this._history().get(id) ?? []);
  });

  /** How much of the visible series is measured versus backfilled. */
  readonly counts = computed(() => sampleCounts(this.samples()));

  readonly seedState = computed<SeedState | null>(() => {
    const id = this._selectedTruckId();
    return id === null ? null : (this._seeds().get(id) ?? null);
  });

  constructor() {
    // Every accepted reading becomes one chart sample. Keyed on the pipeline's
    // `lastReadingAt`, so out-of-order frames and collapsed GPS batches are
    // already dealt with — sampling on a wall-clock timer would undo both.
    effect(() => {
      const telemetry = this.telemetry.renderTelemetry();
      if (telemetry.size === 0) return;

      this._history.update((current) => {
        let next: Map<string, readonly HistorySample[]> | null = null;

        for (const [truckId, state] of telemetry) {
          const sample = sampleFromTelemetry(state);
          if (sample === null) continue;

          const buffer = current.get(truckId) ?? [];
          const updated = appendLive(buffer, sample, HISTORY_CAPACITY);
          if (updated === buffer) continue;

          next ??= new Map(current);
          next.set(truckId, updated);
        }

        return next ?? current;
      });
    });

    // A reset re-initialises the fleet, so every series describes a world that
    // no longer exists.
    this.socket.messages.subscribe((message) => {
      if (message.type !== 'fleet_reset') return;
      this._history.set(new Map());
      this._seeds.set(new Map());
      this._detail.set(null);
    });
  }

  /** Selecting the truck that is already selected clears the selection. */
  toggle(truckId: string): void {
    this.select(this._selectedTruckId() === truckId ? null : truckId);
  }

  select(truckId: string | null): void {
    if (this._selectedTruckId() === truckId) return;

    this._selectedTruckId.set(truckId);
    this._detail.set(null);
    this._detailError.set(null);

    // Announced here rather than at the call sites: the panel's own close button
    // is a third way to change the selection, and it would otherwise leave the
    // other dispatchers seeing us on a truck we had left.
    this.presence.setViewing(truckId);

    if (truckId === null) return;

    this.loadDetail(truckId);
    this.seedHistory(truckId);
  }

  /** Re-reads the odometer snapshot. Nothing else on the panel needs it. */
  refreshDetail(): void {
    const id = this._selectedTruckId();
    if (id !== null) this.loadDetail(id);
  }

  private loadDetail(truckId: string): void {
    this._detailLoading.set(true);

    this.api.loadTruck(truckId).subscribe({
      next: (detail) => {
        // A slow response for a truck we have since navigated away from must not
        // overwrite the panel we are now looking at.
        if (this._selectedTruckId() !== truckId) return;
        this._detail.set(detail);
        this._detailError.set(null);
        this._detailLoading.set(false);
      },
      error: (error: unknown) => {
        if (this._selectedTruckId() !== truckId) return;
        this._detailError.set(this.describe(error));
        this._detailLoading.set(false);
      },
    });
  }

  /**
   * Fetches the synthetic backfill, once per truck per session.
   *
   * Never repeated: the endpoint regenerates its "history" from the truck's
   * current values on every call, so a second fetch would silently redraw a
   * different past under the dispatcher.
   */
  private seedHistory(truckId: string): void {
    if (this._seeds().has(truckId)) return;
    this.setSeedState(truckId, 'pending');

    this.api.loadHistory(truckId).subscribe({
      next: (points) => {
        const seed = seedFromHistory(points);

        this._history.update((current) => {
          const buffer = current.get(truckId) ?? [];
          const merged = mergeSeed(buffer, seed, HISTORY_CAPACITY);
          if (merged === buffer) return current;

          const next = new Map(current);
          next.set(truckId, merged);
          return next;
        });

        this.setSeedState(truckId, 'loaded');
      },
      // A failed seed is cosmetic only — the chart fills from the live stream
      // regardless, so this never surfaces as an error banner.
      error: () => this.setSeedState(truckId, 'failed'),
    });
  }

  private setSeedState(truckId: string, state: SeedState): void {
    this._seeds.update((current) => new Map(current).set(truckId, state));
  }

  private describe(error: unknown): string {
    if (error instanceof HttpErrorResponse) {
      if (error.status === 0) return 'Cannot reach the FleetPulse server.';
      if (error.status === 404) return 'This truck is no longer on the server.';
      return `Could not load truck details (HTTP ${error.status}).`;
    }
    return 'Could not load truck details.';
  }
}
