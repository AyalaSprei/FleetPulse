import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
  TestRequest,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { RouteApiService, toRouteConflict } from './route-api.service';
import { DispatcherIdentityService } from './dispatcher-identity.service';
import { Route } from '../models/route.model';

const NOW = 1_700_000_000_000;

function route(overrides: Partial<Route> = {}): Route {
  return {
    id: 'route_1',
    truckId: 'truck_1',
    destination: 'Haifa Port',
    priority: 'normal',
    notes: '',
    status: 'assigned',
    assignedBy: 'dispatcher_alice',
    assignedAt: NOW,
    _version: 1,
    ...overrides,
  };
}

function conflict(body: unknown): HttpErrorResponse {
  return new HttpErrorResponse({ status: 409, statusText: 'Conflict', error: body });
}

describe('toRouteConflict', () => {
  it('reads the actor from a truck-already-assigned 409 (POST /api/routes)', () => {
    // server.js:225
    const result = toRouteConflict(
      conflict({ error: 'Truck already assigned', currentRouteId: 'route_7', assignedBy: 'dispatcher_bob' }),
    );

    expect(result).toMatchObject({
      kind: 'truck-busy',
      routeId: 'route_7',
      by: 'dispatcher_bob',
      message: 'Truck already assigned',
    });
  });

  it('reads the actor and both versions from an If-Match 409 (PATCH)', () => {
    // server.js:271
    const result = toRouteConflict(
      conflict({
        error: 'Route was modified by another dispatcher',
        currentVersion: 4,
        yourVersion: 2,
        lastModifiedBy: 'dispatcher_carol',
      }),
      { routeId: 'route_1' },
    );

    expect(result).toMatchObject({
      kind: 'version',
      by: 'dispatcher_carol',
      currentVersion: 4,
      yourVersion: 2,
      routeId: 'route_1',
    });
  });

  it('does NOT invent an actor for the mid-processing 409', () => {
    // server.js:283 returns only { error, currentVersion } — no attribution.
    const result = toRouteConflict(
      conflict({ error: 'Route was modified during processing', currentVersion: 5 }),
      { routeId: 'route_1', attemptedVersion: 3 },
    );

    expect(result?.by).toBeNull();
    expect(result?.currentVersion).toBe(5);
    // Falls back to the version we attempted, since the server did not echo it.
    expect(result?.yourVersion).toBe(3);
  });

  it('handles the reassign target-busy 409, which also names nobody', () => {
    // server.js:329
    const result = toRouteConflict(conflict({ error: 'Target truck already has an assigned route' }), {
      routeId: 'route_1',
    });

    expect(result).toMatchObject({ kind: 'target-busy', by: null });
  });

  it('returns null for anything that is not a 409', () => {
    expect(toRouteConflict(new HttpErrorResponse({ status: 500 }))).toBeNull();
    expect(toRouteConflict(new HttpErrorResponse({ status: 404 }))).toBeNull();
    expect(toRouteConflict(new Error('boom'))).toBeNull();
  });

  it('survives a 409 with an empty body', () => {
    const result = toRouteConflict(conflict(null));

    expect(result).not.toBeNull();
    expect(result?.by).toBeNull();
    expect(result?.message).toBeTruthy();
  });
});

describe('RouteApiService', () => {
  let service: RouteApiService;
  let http: HttpTestingController;
  let dispatcherId: string;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(RouteApiService);
    http = TestBed.inject(HttpTestingController);
    dispatcherId = TestBed.inject(DispatcherIdentityService).id;
  });

  afterEach(() => http.verify());

  function expectOne(method: string, urlEnd: string): TestRequest {
    return http.expectOne((r) => r.method === method && r.url.endsWith(urlEnd));
  }

  it('sends X-Dispatcher-Id when creating a route', () => {
    service.createRoute({ truckId: 'truck_1', destination: 'Eilat', priority: 'high', notes: '' }).subscribe();

    const request = expectOne('POST', '/api/routes');
    expect(request.request.headers.get('X-Dispatcher-Id')).toBe(dispatcherId);
    expect(request.request.body).toEqual({
      truckId: 'truck_1',
      destination: 'Eilat',
      priority: 'high',
      notes: '',
    });
    request.flush(route());
  });

  it('sends If-Match with the route version on update (optimistic locking)', () => {
    service.updateRoute(route({ _version: 4 }), { status: 'in-progress' }).subscribe();

    const request = expectOne('PATCH', '/api/routes/route_1');
    expect(request.request.headers.get('If-Match')).toBe('4');
    expect(request.request.headers.get('X-Dispatcher-Id')).toBe(dispatcherId);
    expect(request.request.body).toEqual({ status: 'in-progress' });
    request.flush(route({ _version: 5, status: 'in-progress' }));
  });

  it('posts the new truck id when reassigning', () => {
    service.reassignRoute(route(), 'truck_9').subscribe();

    const request = expectOne('PUT', '/api/routes/route_1/reassign');
    expect(request.request.body).toEqual({ newTruckId: 'truck_9' });
    expect(request.request.headers.get('X-Dispatcher-Id')).toBe(dispatcherId);
    request.flush(route({ truckId: 'truck_9', _version: 2 }));
  });

  it('unwraps the routes array from the list response', () => {
    const received: Route[][] = [];
    service.loadRoutes().subscribe((routes) => received.push(routes));

    expectOne('GET', '/api/routes').flush({ routes: [route()], timestamp: NOW });

    expect(received[0]).toHaveLength(1);
    expect(received[0][0].id).toBe('route_1');
  });
});
