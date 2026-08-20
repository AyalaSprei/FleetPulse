import { Route } from './route.model';

/**
 * WebSocket contract at `/ws` (server.js:434-499 for presence, plus the route
 * broadcasts emitted from the REST handlers).
 */

/* ---------- client -> server ---------- */

export type ClientSocketMessage =
  | { type: 'register_dispatcher'; dispatcherId: string; name: string }
  | { type: 'ping' }
  | { type: 'viewing_truck'; truckId: string | null };

/* ---------- server -> client ---------- */

export interface RegisteredMessage {
  type: 'registered';
  dispatcherId: string;
}

export interface DispatcherJoinedMessage {
  type: 'dispatcher_joined';
  dispatcherId: string;
  name: string;
  timestamp: number;
  /** Server-side count of registered dispatchers, including us. */
  activeDispatchers: number;
}

export interface DispatcherLeftMessage {
  type: 'dispatcher_left';
  dispatcherId: string;
  /** Stamped when the event FIRES, not when the socket closed — see ghost handling. */
  timestamp: number;
  activeDispatchers: number;
}

export interface DispatcherViewingMessage {
  type: 'dispatcher_viewing';
  /** Null when the sender never registered — server reads it from a closure. */
  dispatcherId: string | null;
  truckId: string | null;
  timestamp: number;
}

export interface PongMessage {
  type: 'pong';
  timestamp: number;
}

export interface RouteAssignedMessage {
  type: 'route_assigned';
  route: Route;
  truckId: string;
  assignedBy: string;
  truckVersion: number;
  timestamp: number;
}

export interface RouteUpdatedMessage {
  type: 'route_updated';
  route: Route;
  updatedBy: string;
  timestamp: number;
}

export interface RouteReassignedMessage {
  type: 'route_reassigned';
  route: Route;
  oldTruckId?: string;
  newTruckId: string;
  reassignedBy: string;
  timestamp: number;
}

export interface TruckAlertMessage {
  type: 'truck_alert';
  alert: {
    id: string;
    truckId: string;
    message: string;
    severity: string;
    sentBy?: string;
    timestamp: number;
    acknowledged: boolean;
  };
}

export interface FleetResetMessage {
  type: 'fleet_reset';
  timestamp: number;
}

export interface SocketErrorMessage {
  type: 'error';
  message: string;
}

export type ServerSocketMessage =
  | RegisteredMessage
  | DispatcherJoinedMessage
  | DispatcherLeftMessage
  | DispatcherViewingMessage
  | PongMessage
  | RouteAssignedMessage
  | RouteUpdatedMessage
  | RouteReassignedMessage
  | TruckAlertMessage
  | FleetResetMessage
  | SocketErrorMessage;

export type SocketState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

/* ---------- derived presence state ---------- */

export interface DispatcherPresence {
  id: string;
  name: string;
  /**
   * Per-page-load token carried in `register_dispatcher.name` and echoed back in
   * `dispatcher_joined.name`. A different value for the same dispatcher id means
   * they restarted — which is how a reconnect is told apart from a duplicate.
   */
  sessionId: string | null;
  /** Truck they last told us they were looking at. */
  viewingTruckId: string | null;
  /** Last positive evidence of liveness (any event from them). */
  lastSeenAt: number;
  /** When their current session was first observed. */
  joinedAt: number;
  /**
   * Set when a `dispatcher_left` arrived. Not a removal — it downgrades them to
   * unconfirmed until either a beacon proves them alive or the confirmation
   * window passes with silence.
   */
  unconfirmedSince: number | null;
}
