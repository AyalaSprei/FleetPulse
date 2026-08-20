import { HttpClient, HttpErrorResponse, HttpResponse } from '@angular/common/http';
import { inject, Injectable, signal } from '@angular/core';
import { Observable, throwError, timer } from 'rxjs';
import { catchError, map, retry, tap } from 'rxjs/operators';
import { API_BASE_URL } from './api.config';
import { FleetResponse, FleetTruck, TruckDetail } from '../models/truck.model';
import { HistoryPoint, HistoryResponse } from '../models/telemetry.model';
import { HISTORY_SEED_LIMIT } from './telemetry-history';

/** `GET /api/fleet` fails with 503 about 15% of the time; it is worth retrying. */
const MAX_RETRIES = 5;

/** Used only when the server sends a 503 without a usable Retry-After header. */
const FALLBACK_BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000];

/** Guard against a hostile or absurd Retry-After value blocking the UI. */
const MAX_RETRY_AFTER_MS = 30_000;

export interface RetryNotice {
  attempt: number;
  maxAttempts: number;
  waitMs: number;
  /** True when the delay came from the server's Retry-After header. */
  fromHeader: boolean;
}

/**
 * Parses a Retry-After header, which may be either delay-seconds or an HTTP-date
 * (RFC 9110 §10.2.3). Returns null when the value is missing or unusable.
 */
export function parseRetryAfter(headerValue: string | null, now: number): number | null {
  if (!headerValue) return null;

  const trimmed = headerValue.trim();

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS);
  }

  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.min(Math.max(dateMs - now, 0), MAX_RETRY_AFTER_MS);
  }

  return null;
}

/**
 * REST access to the fleet roster. The SSE stream carries live telemetry but not
 * truck names or route assignments, so this endpoint supplies the roster the
 * telemetry is merged onto.
 */
@Injectable({ providedIn: 'root' })
export class FleetApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = inject(API_BASE_URL);

  private readonly _retryNotice = signal<RetryNotice | null>(null);

  /** Non-null while a 503 is being retried — the dashboard surfaces this. */
  readonly retryNotice = this._retryNotice.asReadonly();

  /**
   * Loads the fleet roster, transparently retrying 503s and honouring the
   * server's Retry-After header. Any other status fails immediately.
   */
  loadFleet(): Observable<FleetTruck[]> {
    return this.http.get<FleetResponse>(`${this.baseUrl}/api/fleet`, { observe: 'response' }).pipe(
      retry({
        count: MAX_RETRIES,
        delay: (error: unknown, attempt: number) => {
          if (!(error instanceof HttpErrorResponse) || error.status !== 503) {
            return throwError(() => error);
          }

          const fromHeader = parseRetryAfter(error.headers.get('Retry-After'), Date.now());
          const waitMs =
            fromHeader ??
            FALLBACK_BACKOFF_MS[Math.min(attempt - 1, FALLBACK_BACKOFF_MS.length - 1)];

          this._retryNotice.set({
            attempt,
            maxAttempts: MAX_RETRIES,
            waitMs,
            fromHeader: fromHeader !== null,
          });

          return timer(waitMs);
        },
        resetOnSuccess: true,
      }),
      tap(() => this._retryNotice.set(null)),
      catchError((error: unknown) => {
        // Retries are exhausted or the failure was not retryable — stop showing
        // "retrying…" so the dashboard can render a real error instead.
        this._retryNotice.set(null);
        return throwError(() => error);
      }),
      map((response: HttpResponse<FleetResponse>) => response.body?.fleet ?? []),
    );
  }

  /**
   * One truck, in full. Unlike `/api/fleet` this endpoint has no 503 quirk, so
   * it is not retried.
   *
   * Fetched only for `mileage`, which the list endpoint omits — see `TruckDetail`.
   */
  loadTruck(truckId: string): Observable<TruckDetail> {
    return this.http.get<TruckDetail>(`${this.baseUrl}/api/fleet/${truckId}`);
  }

  /**
   * The synthetic backfill for an empty chart. Called **once per truck**: the
   * server regenerates the "history" from current values on every request, so
   * calling it again would rewrite the past that is already on screen.
   */
  loadHistory(truckId: string, limit = HISTORY_SEED_LIMIT): Observable<HistoryPoint[]> {
    return this.http
      .get<HistoryResponse>(`${this.baseUrl}/api/telemetry/history/${truckId}`, {
        params: { limit: String(limit) },
      })
      .pipe(map((response) => response.history ?? []));
  }
}
