import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
  TestRequest,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { FleetApiService, parseRetryAfter } from './fleet-api.service';
import { FleetResponse, FleetTruck } from '../models/truck.model';

const NOW = 1_700_000_000_000;

function truck(id: string): FleetTruck {
  return {
    id,
    name: `Truck ${id}`,
    status: 'active',
    location: { lat: 32.0853, lng: 34.7818 },
    speed: 40,
    heading: 90,
    fuel: 60,
    engineTemp: 80,
    currentRouteId: null,
    _version: 1,
  };
}

describe('parseRetryAfter', () => {
  it('reads delay-seconds, the form the server sends', () => {
    // server.js: res.set('Retry-After', '3')
    expect(parseRetryAfter('3', NOW)).toBe(3000);
  });

  it('reads the HTTP-date form', () => {
    const date = new Date(NOW + 5000).toUTCString();
    expect(parseRetryAfter(date, NOW)).toBe(5000);
  });

  it('treats a date in the past as "retry now"', () => {
    expect(parseRetryAfter(new Date(NOW - 60_000).toUTCString(), NOW)).toBe(0);
  });

  it('caps an absurd delay so the UI cannot be blocked indefinitely', () => {
    expect(parseRetryAfter('99999', NOW)).toBe(30_000);
  });

  it('returns null when the header is missing or unparseable', () => {
    expect(parseRetryAfter(null, NOW)).toBeNull();
    expect(parseRetryAfter('soon', NOW)).toBeNull();
    expect(parseRetryAfter('', NOW)).toBeNull();
  });

  it('tolerates surrounding whitespace', () => {
    expect(parseRetryAfter('  3  ', NOW)).toBe(3000);
  });
});

describe('FleetApiService', () => {
  let service: FleetApiService;
  let http: HttpTestingController;

  beforeEach(() => {
    vi.useFakeTimers();
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(FleetApiService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function expectFleetRequest(): TestRequest {
    return http.expectOne((request) => request.url.endsWith('/api/fleet'));
  }

  function respond503(request: TestRequest, retryAfter: string | null): void {
    request.flush(
      { error: 'Service under heavy load' },
      {
        status: 503,
        statusText: 'Service Unavailable',
        headers: retryAfter === null ? {} : { 'Retry-After': retryAfter },
      },
    );
  }

  it('returns the fleet on a successful response', async () => {
    const received: FleetTruck[][] = [];
    service.loadFleet().subscribe((fleet) => received.push(fleet));

    const body: FleetResponse = { fleet: [truck('truck_1')], timestamp: NOW };
    expectFleetRequest().flush(body);

    expect(received[0]).toHaveLength(1);
    expect(received[0][0].id).toBe('truck_1');
    expect(service.retryNotice()).toBeNull();
  });

  it('retries a 503 and waits exactly as long as Retry-After says', async () => {
    const received: FleetTruck[][] = [];
    service.loadFleet().subscribe((fleet) => received.push(fleet));

    respond503(expectFleetRequest(), '3');

    // The delay came from the header, not from client-side backoff.
    expect(service.retryNotice()).toEqual({
      attempt: 1,
      maxAttempts: 5,
      waitMs: 3000,
      fromHeader: true,
    });

    // Still waiting one millisecond before the deadline...
    await vi.advanceTimersByTimeAsync(2999);
    http.expectNone((request) => request.url.endsWith('/api/fleet'));

    await vi.advanceTimersByTimeAsync(1);
    expectFleetRequest().flush({ fleet: [truck('truck_2')], timestamp: NOW });

    expect(received[0][0].id).toBe('truck_2');
    expect(service.retryNotice()).toBeNull();
  });

  it('falls back to client backoff when Retry-After is absent', async () => {
    service.loadFleet().subscribe({ error: () => undefined });

    respond503(expectFleetRequest(), null);

    expect(service.retryNotice()?.fromHeader).toBe(false);
    expect(service.retryNotice()?.waitMs).toBe(500);

    await vi.advanceTimersByTimeAsync(500);
    expectFleetRequest();
  });

  it('survives a run of consecutive 503s', async () => {
    const received: FleetTruck[][] = [];
    service.loadFleet().subscribe((fleet) => received.push(fleet));

    for (let attempt = 0; attempt < 4; attempt++) {
      respond503(expectFleetRequest(), '1');
      await vi.advanceTimersByTimeAsync(1000);
    }

    expectFleetRequest().flush({ fleet: [truck('truck_3')], timestamp: NOW });
    expect(received[0][0].id).toBe('truck_3');
  });

  it('gives up after the retry budget and clears the retry notice', async () => {
    const errors: unknown[] = [];
    service.loadFleet().subscribe({ error: (error: unknown) => errors.push(error) });

    // 1 initial attempt + 5 retries, all failing.
    for (let attempt = 0; attempt < 6; attempt++) {
      respond503(expectFleetRequest(), '1');
      await vi.advanceTimersByTimeAsync(1000);
    }

    expect(errors).toHaveLength(1);
    expect(service.retryNotice()).toBeNull();
    http.verify();
  });

  it('does not retry a non-503 failure', async () => {
    const errors: unknown[] = [];
    service.loadFleet().subscribe({ error: (error: unknown) => errors.push(error) });

    expectFleetRequest().flush(
      { error: 'nope' },
      { status: 500, statusText: 'Internal Server Error' },
    );

    await vi.advanceTimersByTimeAsync(10_000);

    expect(errors).toHaveLength(1);
    http.verify();
  });

  
});
