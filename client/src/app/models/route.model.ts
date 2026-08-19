/**
 * Route models mirroring the FleetPulse server contract
 * (`POST/PATCH /api/routes`, `PUT /api/routes/:id/reassign`).
 */

export type RouteStatus = 'assigned' | 'in-progress' | 'completed' | 'cancelled';

export type RoutePriority = 'low' | 'normal' | 'high' | 'urgent';

export interface Route {
  id: string;
  truckId: string;
  destination: string;
  priority: RoutePriority;
  notes: string;
  status: RouteStatus;

  /** Creator — the server never overwrites these two. */
  assignedBy: string;
  assignedAt: number;

  /** Most recent PATCH. Overwritten by every subsequent PATCH. */
  lastModifiedBy?: string;
  lastModifiedAt?: number;

  /** Most recent reassign. Overwritten by every subsequent reassign. */
  reassignedBy?: string;
  reassignedAt?: number;

  /** Bumped on every PATCH and reassign; sent back as If-Match. */
  _version: number;
}

export interface RoutesResponse {
  routes: Route[];
  timestamp: number;
}

export interface CreateRouteInput {
  truckId: string;
  destination: string;
  priority: RoutePriority;
  notes: string;
}

export interface UpdateRouteInput {
  status?: RouteStatus;
  notes?: string;
  priority?: RoutePriority;
}

/**
 * A rejected write, normalised from the server's three different 409 shapes.
 * `by` is null when the server does not name anyone — we never invent an actor.
 */
export interface RouteConflict {
  kind: 'truck-busy' | 'version' | 'target-busy' | 'unknown';
  routeId: string | null;
  by: string | null;
  currentVersion: number | null;
  yourVersion: number | null;
  message: string;
  at: number;
}

/** Terminal states release the truck (server sets it back to idle). */
export const TERMINAL_ROUTE_STATUSES: readonly RouteStatus[] = ['completed', 'cancelled'];

/** Legal status transitions, enforced client-side — the server accepts anything. */
export const NEXT_ROUTE_STATUSES: Record<RouteStatus, readonly RouteStatus[]> = {
  assigned: ['in-progress', 'cancelled'],
  'in-progress': ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export const ROUTE_PRIORITIES: readonly RoutePriority[] = ['low', 'normal', 'high', 'urgent'];

export function isRouteOpen(route: Route): boolean {
  return !TERMINAL_ROUTE_STATUSES.includes(route.status);
}
