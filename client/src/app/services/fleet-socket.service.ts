import { DestroyRef, inject, Injectable, signal } from '@angular/core';
import { Observable, Subject } from 'rxjs';
import { API_BASE_URL } from './api.config';
import { ClientSocketMessage, ServerSocketMessage, SocketState } from '../models/presence.model';

const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 15_000];

/**
 * Raw WebSocket transport for `/ws`. Knows how to stay connected and how to
 * parse frames — nothing about presence or routes.
 *
 * Both DispatcherPresenceService and RouteStore consume this, which is why the
 * socket lives in its own service: one connection, two independent consumers,
 * no circular dependency between them.
 */
@Injectable({ providedIn: 'root' })
export class FleetSocketService {
  private readonly baseUrl = inject(API_BASE_URL);

  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private deliberateClose = false;

  /** Frames sent before the socket opened, replayed on connect. */
  private readonly outbox: ClientSocketMessage[] = [];

  private readonly _messages = new Subject<ServerSocketMessage>();
  private readonly _state = signal<SocketState>('idle');
  private readonly _opened = new Subject<void>();

  readonly messages: Observable<ServerSocketMessage> = this._messages.asObservable();
  /** Emits on every (re)connection, so consumers can re-register. */
  readonly opened: Observable<void> = this._opened.asObservable();
  readonly state = this._state.asReadonly();

  constructor() {
    inject(DestroyRef).onDestroy(() => this.disconnect());
  }

  connect(): void {
    if (this.socket) return;

    this.deliberateClose = false;
    this.clearReconnectTimer();
    this._state.set(this.reconnectAttempt === 0 ? 'connecting' : 'reconnecting');

    const socket = new WebSocket(this.socketUrl());
    this.socket = socket;

    socket.onopen = () => {
      this.reconnectAttempt = 0;
      this._state.set('open');
      this.flushOutbox();
      this._opened.next();
    };

    socket.onmessage = (event: MessageEvent<string>) => {
      let message: ServerSocketMessage;
      try {
        message = JSON.parse(event.data) as ServerSocketMessage;
      } catch {
        return; // A malformed frame must not tear down the socket.
      }
      this._messages.next(message);
    };

    socket.onclose = () => {
      this.socket = null;
      if (this.deliberateClose) {
        this._state.set('closed');
        return;
      }
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      // 'error' is always followed by 'close'; reconnection is handled there.
      if (this._state() === 'open') this._state.set('reconnecting');
    };
  }

  disconnect(): void {
    this.deliberateClose = true;
    this.clearReconnectTimer();
    this.outbox.length = 0;

    if (this.socket) {
      this.socket.onclose = null;
      this.socket.close();
      this.socket = null;
    }
    this._state.set('closed');
  }

  /** Queues the message if the socket is not open yet. */
  send(message: ClientSocketMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
      return;
    }
    this.outbox.push(message);
  }

  private flushOutbox(): void {
    const queued = this.outbox.splice(0, this.outbox.length);
    for (const message of queued) this.send(message);
  }

  private scheduleReconnect(): void {
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt++;
    this._state.set('reconnecting');

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private socketUrl(): string {
    // Empty base = same origin via proxy.conf.json, which forwards /ws with ws:true.
    if (this.baseUrl) return `${this.baseUrl.replace(/^http/, 'ws')}/ws`;

    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    return `${scheme}://${location.host}/ws`;
  }
}
