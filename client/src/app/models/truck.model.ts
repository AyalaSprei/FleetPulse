/**
 * Domain models mirroring the FleetPulse server contract.
 * See `GET /api/fleet` and the telemetry SSE stream in server.js.
 */

export type TruckStatus = 'active' | 'idle' | 'maintenance';

export interface GeoPoint {
  lat: number;
  lng: number;
}

/** A single item of the `fleet` array returned by `GET /api/fleet`. */
export interface FleetTruck {
  id: string;
  name: string;
  status: TruckStatus;
  location: GeoPoint;
  speed: number;
  heading: number;
  fuel: number;
  engineTemp: number;
  currentRouteId: string | null;
  _version: number;
}

/** Response body of `GET /api/fleet`. */
export interface FleetResponse {
  fleet: FleetTruck[];
  timestamp: number;
}

/**
 * Response of `GET /api/fleet/:truckId` — the whole truck object, which the
 * list endpoint deliberately trims (`server.js:195-200`).
 *
 * This is the only endpoint carrying `mileage`, and it is used for nothing
 * else. Its speed/fuel/engineTemp are the simulator's *internal* values, so
 * they never carry the injected 999 km/h or the fuel-0 glitch — reading live
 * metrics from here would quietly show a different number than the truck list
 * beside it. Live values come from the pipeline; this supplies the odometer.
 */
export interface TruckDetail extends FleetTruck {
  /** Set once in `initFleet()` and never incremented by the simulator. */
  mileage: number;
  lastUpdate: number;
}

/**
 * Why a sensor value is not trustworthy.
 * `null` reason means the value is good.
 */
export type SensorFault = 'implausible' | 'out-of-range' | 'impossible-jump';

/**
 * The cleaned, dispatcher-facing state of one truck: the fleet roster row merged
 * with everything the telemetry pipeline has learned from the SSE stream.
 */
export interface TruckView {
  id: string;
  name: string;
  status: TruckStatus;
  location: GeoPoint;
  heading: number;

  /** Last trusted speed (km/h). `null` until a trusted reading arrives. */
  speed: number | null;
  /** Raw value the sensor reported, kept so the dispatcher can see the fault. */
  rawSpeed: number | null;
  speedFault: SensorFault | null;

  /** Last trusted fuel level (%). `null` until a trusted reading arrives. */
  fuel: number | null;
  rawFuel: number | null;
  fuelFault: SensorFault | null;
  /** Only true after the low level is confirmed by several trusted readings. */
  lowFuel: boolean;

  engineTemp: number | null;

  currentRouteId: string | null;

  /** Timestamp (epoch ms) of the newest accepted reading. */
  lastReadingAt: number | null;
  /** Wall-clock time we last accepted a reading — used for the "stale" badge. */
  lastAppliedAt: number | null;
  /** Readings dropped because their timestamp was older than what we already had. */
  outOfOrderDropped: number;
  /** GPS batches collapsed to a single fix instead of rendered as many markers. */
  batchesCollapsed: number;
  /** Number of readings in the most recent batch (0 if none). */
  lastBatchSize: number;

  /** False while we only know this truck from the REST roster. */
  hasTelemetry: boolean;
  /** No accepted reading for a while — the position on screen may be outdated. */
  stale: boolean;
}

export interface FleetSummary {
  total: number;
  active: number;
  idle: number;
  maintenance: number;
  /** Confirmed low fuel only — transient sensor glitches are excluded. */
  lowFuel: number;
  sensorFaults: number;
  stale: number;
  /** Mean of trusted speeds across active trucks, or null if none are trusted. */
  averageSpeed: number | null;
}
