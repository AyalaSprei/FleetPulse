import { RawReading } from '../models/telemetry.model';
import { GeoPoint, SensorFault, TruckStatus } from '../models/truck.model';

/**
 * Pure telemetry-cleaning functions. No Angular, no I/O — so every server quirk
 * is unit-testable in isolation and the service stays a thin transport layer.
 *
 * Quirks handled here (all reproduced by server.js):
 *  1. GPS batches of 10–30 readings for one truck  -> collapsed to the newest fix
 *  2. Fuel sensor reporting 0% while braking       -> held + flagged, no false alert
 *  3. Truck #7 speed sensor stuck at 999 km/h      -> clamped + flagged
 *  5. Readings arriving with older timestamps      -> ordered by timestamp, not arrival
 *
 * No positional history is retained: each truck keeps only its latest known state.
 */

/** Simulator caps trucks at 80 km/h; anything above this is a broken sensor. */
export const MAX_PLAUSIBLE_SPEED_KMH = 130;

/** Fuel never legitimately reaches 0 — the simulator floors it at 5%. */
export const MIN_PLAUSIBLE_FUEL_PCT = 1;

/** Burn rate is ~0.01%/tick, so a multi-point drop between readings is a glitch. */
export const MAX_PLAUSIBLE_FUEL_DROP_PCT = 5;

export const LOW_FUEL_THRESHOLD_PCT = 15;

/** A low-fuel alert needs this many consecutive *trusted* readings to fire. */
export const LOW_FUEL_CONFIRMATIONS = 3;

/** A truck with no accepted reading for this long is shown as stale. */
export const STALE_READING_MS = 12_000;

/** Internal per-truck accumulator owned by TelemetryService. */
export interface TruckTelemetry {
  truckId: string;
  status: TruckStatus;
  location: GeoPoint;
  heading: number;

  speed: number | null;
  rawSpeed: number | null;
  speedFault: SensorFault | null;

  fuel: number | null;
  rawFuel: number | null;
  fuelFault: SensorFault | null;
  lowFuelStreak: number;
  lowFuel: boolean;

  engineTemp: number | null;

  /** Newest reading timestamp accepted so far — the out-of-order gate. */
  lastReadingAt: number;
  lastAppliedAt: number;
  outOfOrderDropped: number;
  batchesCollapsed: number;
  /** Size of the most recent GPS batch (0 if none seen). */
  lastBatchSize: number;
}

export interface ApplyOutcome {
  state: TruckTelemetry;
  /** False when the reading was rejected as stale or unusable. */
  applied: boolean;
  speedFaulted: boolean;
  fuelGlitched: boolean;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidPoint(point: GeoPoint | undefined): point is GeoPoint {
  return (
    !!point &&
    isFiniteNumber(point.lat) &&
    isFiniteNumber(point.lng) &&
    Math.abs(point.lat) <= 90 &&
    Math.abs(point.lng) <= 180
  );
}

/**
 * Quirk 3 — stuck speed sensor (Truck #7 reports a flat 999 km/h).
 * We never show the bogus number as if it were real: the last trusted speed is
 * held and the reading is flagged so the dispatcher sees "sensor fault" instead.
 */
export function sanitizeSpeed(
  previous: number | null,
  raw: number,
): { value: number | null; fault: SensorFault | null } {
  if (!isFiniteNumber(raw) || raw < 0) {
    return { value: previous, fault: 'out-of-range' };
  }
  if (raw > MAX_PLAUSIBLE_SPEED_KMH) {
    return { value: previous, fault: 'implausible' };
  }
  return { value: raw, fault: null };
}

/**
 * Quirk 2 — fuel sensor dropping to 0% during braking.
 * A physically impossible jump is rejected and the previous level is held, so a
 * transient 0 can never reach the low-fuel alerting logic.
 */
export function sanitizeFuel(
  previous: number | null,
  raw: number,
): { value: number | null; fault: SensorFault | null } {
  if (!isFiniteNumber(raw) || raw < 0 || raw > 100) {
    return { value: previous, fault: 'out-of-range' };
  }
  if (raw < MIN_PLAUSIBLE_FUEL_PCT) {
    return { value: previous, fault: 'implausible' };
  }
  if (previous !== null && previous - raw > MAX_PLAUSIBLE_FUEL_DROP_PCT) {
    return { value: previous, fault: 'impossible-jump' };
  }
  return { value: raw, fault: null };
}

/**
 * Low fuel is only reported once several *trusted* readings agree, so a single
 * glitchy sample can neither raise nor clear the alert.
 */
export function trackLowFuel(
  streak: number,
  fuel: number | null,
  trusted: boolean,
): { streak: number; lowFuel: boolean } {
  if (!trusted || fuel === null) {
    // Untrusted sample: freeze the streak rather than resetting it.
    return { streak, lowFuel: streak >= LOW_FUEL_CONFIRMATIONS };
  }
  const next = fuel <= LOW_FUEL_THRESHOLD_PCT ? streak + 1 : 0;
  return { streak: next, lowFuel: next >= LOW_FUEL_CONFIRMATIONS };
}

function seed(truckId: string, reading: RawReading): TruckTelemetry {
  return {
    truckId,
    status: reading.status,
    location: reading.location,
    heading: reading.heading,
    speed: null,
    rawSpeed: null,
    speedFault: null,
    fuel: null,
    rawFuel: null,
    fuelFault: null,
    lowFuelStreak: 0,
    lowFuel: false,
    engineTemp: null,
    lastReadingAt: 0,
    lastAppliedAt: 0,
    outOfOrderDropped: 0,
    batchesCollapsed: 0,
    lastBatchSize: 0,
  };
}

/**
 * Quirk 5 — applies a single live reading, but only if it is genuinely newer
 * than what we already have. Arrival order is ignored entirely.
 */
export function applyReading(
  previous: TruckTelemetry | undefined,
  reading: RawReading,
  now: number,
): ApplyOutcome {
  const state = previous ?? seed(reading.truckId, reading);

  if (!isFiniteNumber(reading.timestamp)) {
    return { state, applied: false, speedFaulted: false, fuelGlitched: false };
  }

  // Out-of-order guard: a reading stamped at or before the newest one we have
  // describes the past, so it must not overwrite the live position.
  if (reading.timestamp <= state.lastReadingAt) {
    return {
      state: { ...state, outOfOrderDropped: state.outOfOrderDropped + 1 },
      applied: false,
      speedFaulted: false,
      fuelGlitched: false,
    };
  }

  const speed = sanitizeSpeed(state.speed, reading.speed);
  const fuel = sanitizeFuel(state.fuel, reading.fuel);
  const low = trackLowFuel(state.lowFuelStreak, fuel.value, fuel.fault === null);

  const positionValid = isValidPoint(reading.location);

  return {
    state: {
      ...state,
      status: reading.status ?? state.status,
      location: positionValid ? reading.location : state.location,
      heading: isFiniteNumber(reading.heading) ? reading.heading : state.heading,
      speed: speed.value,
      rawSpeed: isFiniteNumber(reading.speed) ? reading.speed : state.rawSpeed,
      speedFault: speed.fault,
      fuel: fuel.value,
      rawFuel: isFiniteNumber(reading.fuel) ? reading.fuel : state.rawFuel,
      fuelFault: fuel.fault,
      lowFuelStreak: low.streak,
      lowFuel: low.lowFuel,
      engineTemp: isFiniteNumber(reading.engineTemp) ? reading.engineTemp : state.engineTemp,
      lastReadingAt: reading.timestamp,
      lastAppliedAt: now,
    },
    applied: true,
    speedFaulted: speed.fault !== null,
    fuelGlitched: fuel.fault !== null,
  };
}

export interface BatchOutcome extends ApplyOutcome {
  /** How many readings the burst contained. All but the newest are discarded. */
  batchSize: number;
}

/**
 * Quirk 1 — a burst of 10–30 buffered fixes for one truck is not 10–30 current
 * positions. Only the newest fix in the burst can describe where the truck is
 * now, so the batch collapses to that single reading and the rest are dropped.
 *
 * The collapsed fix still has to pass the out-of-order gate: if the live stream
 * has already delivered something fresher, the whole batch is history and is
 * discarded rather than dragging the marker backwards.
 */
export function applyBatch(
  previous: TruckTelemetry,
  readings: RawReading[],
  now: number,
): BatchOutcome {
  const usable = readings.filter((r) => isValidPoint(r.location) && isFiniteNumber(r.timestamp));

  const counted: TruckTelemetry = {
    ...previous,
    batchesCollapsed: previous.batchesCollapsed + 1,
    lastBatchSize: usable.length,
  };

  if (usable.length === 0) {
    return {
      state: counted,
      applied: false,
      speedFaulted: false,
      fuelGlitched: false,
      batchSize: 0,
    };
  }

  // Pick the newest fix directly — no need to sort the whole burst, and the wire
  // order is not guaranteed anyway.
  const newest = usable.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));

  // Checked here rather than relying on applyReading's guard, so a superseded
  // batch does not inflate the out-of-order counter that tracks quirk 5.
  if (newest.timestamp <= previous.lastReadingAt) {
    return {
      state: counted,
      applied: false,
      speedFaulted: false,
      fuelGlitched: false,
      batchSize: usable.length,
    };
  }

  const outcome = applyReading(counted, newest, now);
  return { ...outcome, batchSize: usable.length };
}

export function isStale(lastAppliedAt: number | null, now: number): boolean {
  return lastAppliedAt !== null && now - lastAppliedAt > STALE_READING_MS;
}
