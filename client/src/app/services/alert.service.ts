import { HttpErrorResponse } from '@angular/common/http';
import { computed, inject, Injectable, signal } from '@angular/core';
import { AlertApiService } from './alert-api.service';
import { FleetSocketService } from './fleet-socket.service';
import { DispatcherIdentityService } from './dispatcher-identity.service';
import {
  MAX_ALERT_MESSAGE_LENGTH,
  SendAlertInput,
  TruckAlert,
  normaliseSeverity,
} from '../models/alert.model';
import { ServerSocketMessage } from '../models/presence.model';

/** Session-local log size. Alerts are not persisted anywhere, here or on the server. */
export const ALERT_LOG_CAPACITY = 60;

/**
 * Dispatcher-to-truck alerts.
 *
 * A third independent consumer of `FleetSocketService`, alongside
 * `DispatcherPresenceService` and `RouteStore` — the reason the raw socket was
 * given its own service in Phase 3.
 *
 * The log is deliberately session-local: the server keeps no alert state and
 * offers no way to read one back, so anything shown here is only what this tab
 * has seen since it connected. Nothing pretends otherwise.
 */
@Injectable({ providedIn: 'root' })
export class AlertService {
  private readonly api = inject(AlertApiService);
  private readonly socket = inject(FleetSocketService);
  private readonly identity = inject(DispatcherIdentityService);

  /** Newest first. */
  private readonly _alerts = signal<readonly TruckAlert[]>([]);
  private readonly _sending = signal<ReadonlySet<string>>(new Set());
  private readonly _error = signal<string | null>(null);
  private readonly _lastSentAt = signal<number | null>(null);

  readonly alerts = this._alerts.asReadonly();
  readonly error = this._error.asReadonly();
  readonly lastSentAt = this._lastSentAt.asReadonly();

  /** truckId -> its alerts, newest first. */
  readonly byTruck = computed<ReadonlyMap<string, TruckAlert[]>>(() => {
    const map = new Map<string, TruckAlert[]>();
    for (const alert of this._alerts()) {
      const list = map.get(alert.truckId) ?? [];
      list.push(alert);
      map.set(alert.truckId, list);
    }
    return map;
  });

  constructor() {
    this.socket.messages.subscribe((message) => this.handle(message));
  }

  isSending(truckId: string): boolean {
    return this._sending().has(truckId);
  }

  alertsFor(truckId: string): TruckAlert[] {
    return this.byTruck().get(truckId) ?? [];
  }

  dismissError(): void {
    this._error.set(null);
  }

  /**
   * Sends an alert to one truck.
   *
   * The 201 body and the `truck_alert` broadcast are the *same* alert — the
   * server does not exclude the sender from that broadcast — so both paths go
   * through `record`, which is idempotent on `alert.id`.
   */
  send(input: SendAlertInput): void {
    const message = input.message.trim().slice(0, MAX_ALERT_MESSAGE_LENGTH);
    if (!message || this.isSending(input.truckId)) return;

    this.markSending(input.truckId, true);
    this._error.set(null);

    this.api.sendAlert({ ...input, message }).subscribe({
      next: (alert) => {
        this.record(alert);
        this.markSending(input.truckId, false);
        this._lastSentAt.set(Date.now());
      },
      error: (error: unknown) => {
        this.markSending(input.truckId, false);
        this._error.set(this.describe(error));
      },
    });
  }

  private handle(message: ServerSocketMessage): void {
    if (message.type === 'truck_alert' && message.alert) this.record(message.alert);
  }

  /** Ignores an alert we already hold, whichever path delivered it first. */
  private record(alert: TruckAlert): void {
    if (typeof alert.id !== 'string' || !alert.id) return;

    this._alerts.update((current) => {
      if (current.some((existing) => existing.id === alert.id)) return current;

      const normalised: TruckAlert = { ...alert, severity: normaliseSeverity(alert.severity) };
      const next = [normalised, ...current];
      return next.length > ALERT_LOG_CAPACITY ? next.slice(0, ALERT_LOG_CAPACITY) : next;
    });
  }

  /** True when this tab dispatched the alert — used to say "you" in the log. */
  isMine(alert: TruckAlert): boolean {
    return this.identity.isMe(alert.sentBy);
  }

  who(alert: TruckAlert): string {
    return alert.sentBy ? this.identity.label(alert.sentBy) : 'not reported by server';
  }

  private markSending(truckId: string, sending: boolean): void {
    this._sending.update((current) => {
      const next = new Set(current);
      if (sending) next.add(truckId);
      else next.delete(truckId);
      return next;
    });
  }

  private describe(error: unknown): string {
    if (error instanceof HttpErrorResponse) {
      const body = error.error as { error?: string } | null;
      if (error.status === 0) return 'Cannot reach the FleetPulse server.';
      if (error.status === 404) return 'That truck no longer exists on the server.';
      return body?.error ?? `Alert failed (HTTP ${error.status}).`;
    }
    return 'Alert failed.';
  }
}
