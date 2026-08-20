import { HttpClient, HttpHeaders } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { API_BASE_URL } from './api.config';
import { DispatcherIdentityService } from './dispatcher-identity.service';
import { SendAlertInput, TruckAlert } from '../models/alert.model';

/**
 * `POST /api/fleet/:truckId/alert`.
 *
 * The server does not require `X-Dispatcher-Id` here (no 401, unlike the route
 * endpoints) but it does echo it back as `sentBy`, so we always send it —
 * otherwise the alert log could not say who dispatched what.
 */
@Injectable({ providedIn: 'root' })
export class AlertApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = inject(API_BASE_URL);
  private readonly identity = inject(DispatcherIdentityService);

  sendAlert(input: SendAlertInput): Observable<TruckAlert> {
    return this.http.post<TruckAlert>(
      `${this.baseUrl}/api/fleet/${input.truckId}/alert`,
      { message: input.message, severity: input.severity },
      {
        headers: new HttpHeaders({
          'Content-Type': 'application/json',
          'X-Dispatcher-Id': this.identity.id,
        }),
      },
    );
  }
}
