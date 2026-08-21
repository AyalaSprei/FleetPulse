import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { auditTime } from 'rxjs/operators';
import { API_BASE_URL } from './api.config';
import {
  ConnectionState,
  GpsBatchEvent,
  RawReading,
  SseEvent,
  TelemetryEvent,
  TelemetryStats,
} from '../models/telemetry.model';
import { applyBatch, applyReading, TruckTelemetry } from './telemetry-pipeline';

const EMPTY_STATS: TelemetryStats = {
  eventsReceived: 0,
  readingsApplied: 0,
  outOfOrderDropped: 0,
  batchesCollapsed: 0,
  batchPointsDiscarded: 0,
  speedFaults: 0,
  fuelGlitches: 0,
  lastHeartbeatAt: null,
  connectedAt: null,
  reconnects: 0,
};

/** Backoff used when the browser's own EventSource retry is not enough. */
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 15_000];

/**
 * Minimum gap between UI-facing telemetry updates. With 12 trucks updating
 * every 2s, `_telemetry` itself can change many times a second (single
 * readings + batches); components should render off `renderTelemetry`
 * instead, which is capped to this rate.
 */
const RENDER_THROTTLE_MS = 500;

/**
 * Owns the SSE connection to `/api/telemetry/stream` and nothing else.
 *
 * Responsibilities are deliberately narrow: open/close the stream, parse frames,
 * push each reading through the pure pipeline, and expose the result as signals.
 * All quirk handling lives in `telemetry-pipeline.ts`.
 */
@Injectable({ providedIn: 'root' })
export class TelemetryService {
  private readonly baseUrl = inject(API_BASE_URL);

  private source: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  private readonly _telemetry = signal<ReadonlyMap<string, TruckTelemetry>>(new Map());
  private readonly _connection = signal<ConnectionState>('idle');
  private readonly _stats = signal<TelemetryStats>(EMPTY_STATS);
  private readonly _lastError = signal<string | null>(null);

  /**
   * Per-truck cleaned telemetry, keyed by truckId. Updates as soon as a
   * reading is processed — use this for logic that needs the latest value
   * immediately (e.g. alerting), not for rendering.
   */
  readonly telemetry = this._telemetry.asReadonly();

  /**
   * Same data as `telemetry`, but capped to at most one emission every
   * `RENDER_THROTTLE_MS`. Components (map, list, gauges) should read from
   * this instead of `telemetry` directly, so a burst of SSE frames doesn't
   * trigger a re-render per frame.
   */
  readonly renderTelemetry = toSignal(
    toObservable(this._telemetry).pipe(auditTime(RENDER_THROTTLE_MS)),
    { initialValue: this._telemetry() },
  );

  readonly connection = this._connection.asReadonly();
  readonly stats = this._stats.asReadonly();
  readonly lastError = this._lastError.asReadonly();

  readonly isLive = computed(() => this._connection() === 'open');

  constructor() {
    inject(DestroyRef).onDestroy(() => this.disconnect());
  }

  connect(): void {
    if (this.source) return;

    this.clearReconnectTimer();
    this._connection.set(this.reconnectAttempt === 0 ? 'connecting' : 'reconnecting');
    this._lastError.set(null);

    const source = new EventSource(`${this.baseUrl}/api/telemetry/stream`);
    this.source = source;

    source.onopen = () => {
      this.reconnectAttempt = 0;
      this._connection.set('open');
      this._lastError.set(null);
    };

    source.onmessage = (event: MessageEvent<string>) => this.handleFrame(event.data);

    source.onerror = () => {
      // EventSource retries on its own while readyState is CONNECTING; we only
      // take over once the browser has actually given up and closed the stream.
      if (source.readyState === EventSource.CLOSED) {
        this._lastError.set('Telemetry stream closed by the server');
        this.teardownSource();
        this.scheduleReconnect();
      } else {
        this._connection.set('reconnecting');
        this._lastError.set('Telemetry stream interrupted — reconnecting');
      }
    };
  }

  disconnect(): void {
    this.clearReconnectTimer();
    this.teardownSource();
    this.reconnectAttempt = 0;
    this._connection.set('closed');
  }

  /** Drops all accumulated telemetry — used by the dashboard's reset action. */
  clear(): void {
    this._telemetry.set(new Map());
    this._stats.set({ ...EMPTY_STATS, connectedAt: this._stats().connectedAt });
  }

  private handleFrame(data: string): void {
    let event: SseEvent;
    try {
      event = JSON.parse(data) as SseEvent;
    } catch {
      this._lastError.set('Received a malformed telemetry frame');
      return;
    }

    this.bumpStats((stats) => ({ ...stats, eventsReceived: stats.eventsReceived + 1 }));

    switch (event.type) {
      case 'connected':
        this._connection.set('open');
        this.bumpStats((stats) => ({ ...stats, connectedAt: event.timestamp }));
        break;
      case 'heartbeat':
        this.bumpStats((stats) => ({ ...stats, lastHeartbeatAt: event.timestamp }));
        break;
      case 'telemetry':
        this.ingestTelemetry(event);
        break;
      case 'gps_batch':
        this.ingestBatch(event);
        break;
    }
  }

  private ingestTelemetry(event: TelemetryEvent): void {
    if (!Array.isArray(event.readings)) return;

    const now = Date.now();
    let applied = 0;
    let dropped = 0;
    let speedFaults = 0;
    let fuelGlitches = 0;

    const next = new Map(this._telemetry());
    for (const reading of event.readings) {
      if (!this.isReading(reading)) continue;

      const outcome = applyReading(next.get(reading.truckId), reading, now);
      next.set(reading.truckId, outcome.state);

      if (outcome.applied) applied++;
      else dropped++;
      if (outcome.speedFaulted) speedFaults++;
      if (outcome.fuelGlitched) fuelGlitches++;
    }

    this._telemetry.set(next);
    this.bumpStats((stats) => ({
      ...stats,
      readingsApplied: stats.readingsApplied + applied,
      outOfOrderDropped: stats.outOfOrderDropped + dropped,
      speedFaults: stats.speedFaults + speedFaults,
      fuelGlitches: stats.fuelGlitches + fuelGlitches,
    }));
  }

  private ingestBatch(event: GpsBatchEvent): void {
    if (!Array.isArray(event.readings) || event.readings.length === 0) return;

    const readings = event.readings.filter((r) => this.isReading(r));
    if (readings.length === 0) return;

    const now = Date.now();
    const next = new Map(this._telemetry());
    const previous = next.get(event.truckId);

    // The batch may be the first thing we ever see for this truck, so seed an
    // accumulator from its newest fix before collapsing the burst into it.
    const newest = readings.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));
    const anchor = previous ?? applyReading(undefined, newest, now).state;

    const outcome = applyBatch(anchor, readings, now);
    next.set(event.truckId, outcome.state);
    this._telemetry.set(next);

    this.bumpStats((stats) => ({
      ...stats,
      batchesCollapsed: stats.batchesCollapsed + 1,
      batchPointsDiscarded:
        stats.batchPointsDiscarded + Math.max(0, outcome.batchSize - 1),
      readingsApplied: stats.readingsApplied + (outcome.applied ? 1 : 0),
    }));
  }

  private isReading(value: RawReading | undefined): value is RawReading {
    return (
      !!value &&
      typeof value.truckId === 'string' &&
      typeof value.timestamp === 'number' &&
      Number.isFinite(value.timestamp)
    );
  }

  private bumpStats(update: (stats: TelemetryStats) => TelemetryStats): void {
    this._stats.update(update);
  }

  private scheduleReconnect(): void {
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt++;
    this._connection.set('reconnecting');
    this.bumpStats((stats) => ({ ...stats, reconnects: stats.reconnects + 1 }));

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private teardownSource(): void {
    if (!this.source) return;
    this.source.onopen = null;
    this.source.onmessage = null;
    this.source.onerror = null;
    this.source.close();
    this.source = null;
  }
}