import { HistoryPoint } from '../models/telemetry.model';
import { MAX_PLAUSIBLE_SPEED_KMH, TruckTelemetry } from './telemetry-pipeline';

/**
 * The per-truck time series behind the vehicle-detail charts.
 *
 * ## Why the client owns the history
 *
 * The server keeps none. `sendTelemetrySSE` computes readings on the fly and
 * writes them to the socket; `simulateTrucks` mutates trucks in place. Nothing
 * is stored anywhere in the process.
 *
 * `GET /api/telemetry/history/:truckId` is therefore not a recording — it is a
 * history-shaped *generator*. It invents every point from the truck's current
 * values (`speed ± 20`, `fuel + i*0.02`, location scattered by up to
 * `±0.001 * i` degrees), so two calls return two different pasts for the same
 * truck (`server.js:412-432`).
 *
 * Consequences encoded here:
 *  - The endpoint is a **one-time cosmetic seed** so a freshly opened chart is
 *    not empty. It is never re-fetched; re-fetching would rewrite the past
 *    under the dispatcher, which is worse than showing nothing.
 *  - Seed samples are tagged `source: 'seed'` and drawn dashed. Synthetic data
 *    is labelled as synthetic rather than passed off as measurement.
 *  - Seed points are **prepend-only**: they may fill in before the oldest real
 *    sample, never overwrite one.
 *
 * ## Why quirks 1 and 5 need no handling here
 *
 * Samples are taken from `TruckTelemetry`, i.e. *after* the pipeline. Its
 * `lastReadingAt` only ever moves forward (the out-of-order gate in
 * `applyReading`), and `applyBatch` has already collapsed a 10–30 fix GPS burst
 * to a single fix. Keying on `lastReadingAt` instead of wall-clock inherits both
 * fixes; sampling on a timer would throw them away.
 */

/** ~5 minutes at the server's 2s cadence. */
export const HISTORY_CAPACITY = 150;

/** Points requested from the synthetic backfill (the server caps at 300). */
export const HISTORY_SEED_LIMIT = 90;

export interface HistorySample {
  /** Reading timestamp from the server — never our arrival time. */
  t: number;

  /** Trusted values, as the pipeline reported them. `null` until one arrives. */
  speed: number | null;
  fuel: number | null;
  engineTemp: number | null;

  /**
   * The sensor was faulty at this instant and the value shown is the last
   * trusted one carried forward. The chart draws these spans dashed instead of
   * pretending a held number was measured.
   */
  speedHeld: boolean;
  fuelHeld: boolean;

  /** `'seed'` came from the synthetic endpoint, `'live'` from the SSE stream. */
  source: 'seed' | 'live';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Takes a chart sample from cleaned telemetry, or `null` when the truck has not
 * yet produced an accepted reading.
 */
export function sampleFromTelemetry(state: TruckTelemetry): HistorySample | null {
  if (!isFiniteNumber(state.lastReadingAt) || state.lastReadingAt <= 0) return null;

  return {
    t: state.lastReadingAt,
    speed: state.speed,
    fuel: state.fuel,
    engineTemp: state.engineTemp,
    speedHeld: state.speedFault !== null,
    fuelHeld: state.fuelFault !== null,
    source: 'live',
  };
}

/**
 * Appends a live sample if it is genuinely newer.
 *
 * Returns the original array unchanged when it is not, so a signal holding the
 * buffer does not notify on every idle tick. The pipeline already drops
 * out-of-order readings, so this is a guard against re-sampling the *same*
 * reading, which happens on every render pass where no new frame arrived.
 */
export function appendLive(
  buffer: readonly HistorySample[],
  sample: HistorySample,
  capacity: number = HISTORY_CAPACITY,
): readonly HistorySample[] {
  const newest = buffer.length > 0 ? buffer[buffer.length - 1] : null;
  if (newest !== null && sample.t <= newest.t) return buffer;

  const next = [...buffer, sample];
  return next.length > capacity ? next.slice(next.length - capacity) : next;
}

/**
 * Converts the synthetic backfill into samples, dropping anything implausible.
 *
 * The endpoint bypasses the SSE stream entirely, so these points have never
 * been through a single quirk rule. They happen to be free of the 999 km/h
 * (the handler reads the truck's internal speed, not the value injected at SSE
 * time), but "happens to be clean" is not a guarantee worth relying on.
 */
export function seedFromHistory(points: readonly HistoryPoint[]): HistorySample[] {
  return points
    .filter(
      (point) =>
        isFiniteNumber(point.timestamp) &&
        isFiniteNumber(point.speed) &&
        point.speed >= 0 &&
        point.speed <= MAX_PLAUSIBLE_SPEED_KMH &&
        isFiniteNumber(point.fuel) &&
        point.fuel >= 0 &&
        point.fuel <= 100 &&
        isFiniteNumber(point.engineTemp),
    )
    .map((point) => ({
      t: point.timestamp,
      speed: point.speed,
      fuel: point.fuel,
      engineTemp: point.engineTemp,
      speedHeld: false,
      fuelHeld: false,
      source: 'seed' as const,
    }))
    .sort((a, b) => a.t - b.t);
}

/**
 * Merges the backfill in front of what we have already measured.
 *
 * Strictly prepend-only. The seed is stamped `Date.now() - i * 2000` at request
 * time while live readings keep arriving during the fetch, and quirk 5 backdates
 * ~10% of readings by 3–8s, so the two sets overlap at the seam. Live always
 * wins: a generated point must never displace a real measurement.
 */
export function mergeSeed(
  buffer: readonly HistorySample[],
  seed: readonly HistorySample[],
  capacity: number = HISTORY_CAPACITY,
): readonly HistorySample[] {
  if (seed.length === 0) return buffer;

  const oldestLive = buffer.length > 0 ? buffer[0].t : null;
  const usable = oldestLive === null ? seed : seed.filter((sample) => sample.t < oldestLive);
  if (usable.length === 0) return buffer;

  const merged = [...usable, ...buffer];
  return merged.length > capacity ? merged.slice(merged.length - capacity) : merged;
}

/** Samples inside the trailing window, for rendering. */
export function windowOf(
  buffer: readonly HistorySample[],
  windowMs: number,
): readonly HistorySample[] {
  if (buffer.length === 0) return buffer;
  const cutoff = buffer[buffer.length - 1].t - windowMs;
  const start = buffer.findIndex((sample) => sample.t >= cutoff);
  return start <= 0 ? buffer : buffer.slice(start);
}

/** How much of what is on screen is real measurement rather than backfill. */
export function sampleCounts(buffer: readonly HistorySample[]): {
  live: number;
  seeded: number;
  total: number;
} {
  let live = 0;
  for (const sample of buffer) {
    if (sample.source === 'live') live++;
  }
  return { live, seeded: buffer.length - live, total: buffer.length };
}
