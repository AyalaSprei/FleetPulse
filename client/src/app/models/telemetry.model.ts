import { GeoPoint, TruckStatus } from './truck.model';

/**
 * Raw shapes pushed over `GET /api/telemetry/stream` (SSE).
 * Everything arrives as unnamed `data:` frames, discriminated by `type`.
 */

export interface RawReading {
  truckId: string;
  location: GeoPoint;
  speed: number;
  heading: number;
  fuel: number;
  engineTemp: number;
  status: TruckStatus;
  /** Epoch ms. Authoritative ordering key — arrival order is NOT reliable. */
  timestamp: number;

  /** Server-side markers, present only on synthetic quirk payloads. */
  _batch?: boolean;
  _batchIndex?: number;
  _batchTotal?: number;
  _reordered?: boolean;
}

export interface ConnectedEvent {
  type: 'connected';
  truckCount: number;
  timestamp: number;
}

export interface HeartbeatEvent {
  type: 'heartbeat';
  timestamp: number;
}

export interface TelemetryEvent {
  type: 'telemetry';
  readings: RawReading[];
  timestamp: number;
}

/** A burst of buffered GPS fixes for a single truck (10–30 readings). */
export interface GpsBatchEvent {
  type: 'gps_batch';
  truckId: string;
  readings: RawReading[];
}

export type SseEvent = ConnectedEvent | HeartbeatEvent | TelemetryEvent | GpsBatchEvent;

/**
 * One point of `GET /api/telemetry/history/:truckId`.
 *
 * Despite the name this is not a recording — the server stores no telemetry and
 * generates every point on request from the truck's *current* values, so two
 * calls return two different pasts (`server.js:412-432`). Used once as a
 * cosmetic seed for an empty chart; see `telemetry-history.ts`.
 */
export interface HistoryPoint {
  truckId: string;
  location: GeoPoint;
  speed: number;
  fuel: number;
  engineTemp: number;
  timestamp: number;
}

export interface HistoryResponse {
  history: HistoryPoint[];
  count: number;
}

export type ConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

/** Counters surfaced in the UI so the data cleaning is visible, not hidden. */
export interface TelemetryStats {
  eventsReceived: number;
  readingsApplied: number;
  outOfOrderDropped: number;
  batchesCollapsed: number;
  /** Redundant batch fixes discarded after keeping only the newest one. */
  batchPointsDiscarded: number;
  speedFaults: number;
  fuelGlitches: number;
  lastHeartbeatAt: number | null;
  connectedAt: number | null;
  reconnects: number;
}
