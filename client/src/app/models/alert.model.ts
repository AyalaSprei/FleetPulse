/**
 * Truck alerts — `POST /api/fleet/:truckId/alert` (`server.js:363-381`) and the
 * `truck_alert` WebSocket broadcast.
 *
 * Four things about this endpoint shape the client:
 *
 * 1. **Alerts are never stored.** The handler builds the object, broadcasts it
 *    and returns it. There is no collection, no `GET`, no replay. The log is
 *    therefore session-local: it is lost on reload and invisible to a tab that
 *    connects later. The UI says so rather than implying durability.
 * 2. **`acknowledged` is a dead field.** It is hard-coded `false` and no
 *    endpoint can ever flip it, so an "acknowledge" control would be fiction.
 * 3. **The broadcast is not sender-excluded**, unlike every dispatcher event
 *    (`broadcastWS({...})` with no `excludeWs`). We receive our own alerts, so
 *    the log must dedupe against the 201 response by `alert.id`.
 * 4. **Nothing is validated.** `severity` is free text and `X-Dispatcher-Id` is
 *    not required here (no 401, unlike the route endpoints), so `sentBy` can
 *    come back `undefined`. The vocabulary below is the client's, not the
 *    server's.
 */

export type AlertSeverity = 'info' | 'warning' | 'critical';

export const ALERT_SEVERITIES: readonly AlertSeverity[] = ['info', 'warning', 'critical'];

/** Kept short so the dispatcher writes an instruction, not an essay. */
export const MAX_ALERT_MESSAGE_LENGTH = 200;

/** As returned by the POST and carried on the broadcast. */
export interface TruckAlert {
  id: string;
  truckId: string;
  message: string;
  /** Free text on the wire — normalise before using it to style anything. */
  severity: string;
  /** Absent when the sender omitted `X-Dispatcher-Id`; the server does not require it. */
  sentBy?: string;
  timestamp: number;
  /** Always false. No endpoint exists to change it. */
  acknowledged: boolean;
}

export interface SendAlertInput {
  truckId: string;
  message: string;
  severity: AlertSeverity;
}

/** Falls back to `info` for anything the server let through that we don't know. */
export function normaliseSeverity(raw: string | undefined | null): AlertSeverity {
  const value = (raw ?? '').trim().toLowerCase();
  return (ALERT_SEVERITIES as readonly string[]).includes(value)
    ? (value as AlertSeverity)
    : 'info';
}
