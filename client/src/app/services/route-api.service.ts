import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { API_BASE_URL } from './api.config';
import { DispatcherIdentityService } from './dispatcher-identity.service';
import {
  CreateRouteInput,
  Route,
  RouteConflict,
  RoutesResponse,
  UpdateRouteInput,
} from '../models/route.model';

/**
 * REST access to the route endpoints.
 *
 * Every write carries `X-Dispatcher-Id` (the server 401s without it), and every
 * PATCH carries `If-Match` with the route's `_version` for optimistic locking.
 */
@Injectable({ providedIn: 'root' })
export class RouteApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = inject(API_BASE_URL);
  private readonly identity = inject(DispatcherIdentityService);

  loadRoutes(): Observable<Route[]> {
    return this.http
      .get<RoutesResponse>(`${this.baseUrl}/api/routes`)
      .pipe(map((response) => response.routes ?? []));
  }

  createRoute(input: CreateRouteInput): Observable<Route> {
    return this.http.post<Route>(`${this.baseUrl}/api/routes`, input, {
      headers: this.writeHeaders(),
    });
  }

  /**
   * Optimistic update. `If-Match` is the version we believe is current; the
   * server rejects with 409 if someone else has bumped it since we last read.
   */
  updateRoute(route: Route, changes: UpdateRouteInput): Observable<Route> {
    return this.http.patch<Route>(`${this.baseUrl}/api/routes/${route.id}`, changes, {
      headers: this.writeHeaders().set('If-Match', String(route._version)),
    });
  }

  reassignRoute(route: Route, newTruckId: string): Observable<Route> {
    return this.http.put<Route>(
      `${this.baseUrl}/api/routes/${route.id}/reassign`,
      { newTruckId },
      { headers: this.writeHeaders() },
    );
  }

  private writeHeaders(): HttpHeaders {
    return new HttpHeaders({
      'Content-Type': 'application/json',
      'X-Dispatcher-Id': this.identity.id,
    });
  }
}

/**
 * Normalises the server's three different 409 bodies into one shape.
 *
 * Returns null for anything that is not a conflict, so callers can fall through
 * to ordinary error handling.
 */
export function toRouteConflict(
  error: unknown,
  context: { routeId?: string; attemptedVersion?: number } = {},
): RouteConflict | null {
  if (!(error instanceof HttpErrorResponse) || error.status !== 409) return null;

  const body = (error.error ?? {}) as {
    error?: string;
    currentRouteId?: string;
    assignedBy?: string;
    currentVersion?: number;
    yourVersion?: number;
    lastModifiedBy?: string;
  };

  const base = {
    routeId: context.routeId ?? body.currentRouteId ?? null,
    currentVersion: body.currentVersion ?? null,
    yourVersion: body.yourVersion ?? context.attemptedVersion ?? null,
    at: Date.now(),
  };

  // POST /api/routes — the truck already has a route (server.js:225).
  if (body.currentRouteId !== undefined) {
    return {
      ...base,
      kind: 'truck-busy',
      routeId: body.currentRouteId,
      by: body.assignedBy ?? null,
      message: body.error ?? 'Truck already assigned',
    };
  }

  // PATCH — If-Match mismatch (server.js:271). This one names the other editor.
  if (body.lastModifiedBy !== undefined) {
    return { ...base, kind: 'version', by: body.lastModifiedBy, message: body.error ?? 'Route was modified' };
  }

  // PATCH — lost the race during the server's 200-800ms processing delay
  // (server.js:283). No actor is returned, so we must not name one.
  if (body.currentVersion !== undefined) {
    return {
      ...base,
      kind: 'version',
      by: null,
      message: body.error ?? 'Route was modified during processing',
    };
  }

  // PUT reassign — the target truck already has a route (server.js:329).
  return {
    ...base,
    kind: 'target-busy',
    by: null,
    message: body.error ?? 'Conflicting change by another dispatcher',
  };
}
