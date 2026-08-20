import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import { FleetSocketService } from './fleet-socket.service';
import { DispatcherIdentityService } from './dispatcher-identity.service';
import { DispatcherPresence, ServerSocketMessage } from '../models/presence.model';

/**
 * How often every client re-announces itself. This is the synchronisation
 * heartbeat: presence is proven by a beacon arriving, never assumed.
 */
export const BEACON_INTERVAL_MS = 5_000;

/** Silence for this long (two missed beacons + slack) means gone. */
export const PRESENCE_CONFIRM_MS = 13_000;

/** After connect/focus, hold off eviction until a sync round-trip can complete. */
export const RESYNC_GRACE_MS = 6_000;

/** Floor between outgoing beacons, so hello/hello-back cannot ping-pong. */
const BEACON_THROTTLE_MS = 750;

export const SWEEP_MS = 1_000;

/**
 * A sweep arriving this much later than scheduled means our timers were frozen
 * (background tab, sleeping machine) rather than that peers went quiet.
 */
const SUSPEND_GAP_MS = SWEEP_MS * 4;

/**
 * Dispatcher presence over the shared WebSocket.
 *
 * The server offers no roster: `broadcastWS` excludes the sender, nothing replays
 * existing dispatchers to a new connection, and there is no `request_roster`
 * handler to add one (`server.js` handles only `register_dispatcher`, `ping` and
 * `viewing_truck`; unknown types are ignored silently).
 *
 * So synchronisation is done peer-to-peer over the one primitive the server does
 * relay to everybody — `viewing_truck` → `dispatcher_viewing`:
 *
 * - **Beacon.** Every client re-broadcasts its current view on an interval. A
 *   beacon is positive, repeated evidence of liveness.
 * - **Hello / hello-back.** Seeing a dispatcher we do not know triggers an
 *   immediate beacon of our own, so a newcomer and everyone already present learn
 *   about each other within one round trip, whatever order they connected in.
 * - **Resync on connect and on focus.** Returning from a background tab sends a
 *   beacon immediately and opens a grace window, instead of dropping the roster.
 *
 * Departure is then evidence-based rather than timer-based: `dispatcher_left` only
 * downgrades a dispatcher to *unconfirmed*, and the next beacon restores them. A
 * delayed ghost leave for a dispatcher who is still beaconing can never evict them.
 */
@Injectable({ providedIn: 'root' })
export class DispatcherPresenceService {
  private readonly socket = inject(FleetSocketService);
  private readonly identity = inject(DispatcherIdentityService);

  /** New per page load — this is what distinguishes a reconnect from a duplicate. */
  private readonly sessionId = this.newSessionId();

  private readonly _peers = signal<ReadonlyMap<string, DispatcherPresence>>(new Map());
  private readonly _serverActiveCount = signal<number | null>(null);
  private readonly _myViewing = signal<string | null>(null);
  private readonly _ghostLeavesIgnored = signal(0);
  private readonly _lastSyncAt = signal<number | null>(null);

  private lastBeaconAt = 0;
  private graceUntil = 0;
  private lastSweepAt = Date.now();

  readonly others = computed(() =>
    [...this._peers().values()].sort((a, b) => a.joinedAt - b.joinedAt),
  );
  readonly connection = this.socket.state;
  readonly myViewing = this._myViewing.asReadonly();
  readonly myId = this.identity.id;
  /** Our own short id — the same form every peer sees for us. */
  readonly myName = this.identity.short(this.identity.id);
  readonly lastSyncAt = this._lastSyncAt.asReadonly();

  /** Stale `dispatcher_left` events that a live beacon overruled. */
  readonly ghostLeavesIgnored = this._ghostLeavesIgnored.asReadonly();

  /** Beacon-derived headcount — us plus every peer proving itself alive. */
  readonly activeCount = computed(() => this._peers().size + 1);

  /**
   * Non-zero only while the server's count disagrees with what beacons have
   * proven. Should collapse to 0 within one beacon round trip.
   */
  readonly unidentifiedCount = computed(() => {
    const serverCount = this._serverActiveCount();
    if (serverCount === null) return 0;
    return Math.max(0, serverCount - this.activeCount());
  });

  /** truckId -> dispatchers currently viewing it. Drives the collaborative cursor. */
  readonly viewersByTruck = computed(() => {
    const map = new Map<string, DispatcherPresence[]>();
    for (const peer of this._peers().values()) {
      if (!peer.viewingTruckId) continue;
      const list = map.get(peer.viewingTruckId) ?? [];
      list.push(peer);
      map.set(peer.viewingTruckId, list);
    }
    return map as ReadonlyMap<string, DispatcherPresence[]>;
  });

  constructor() {
    this.socket.messages.subscribe((message) => this.handle(message));

    // Reconnect: keep the roster and re-verify it. Clearing it here is what made
    // a tab returning from the background look like everyone had vanished.
    this.socket.opened.subscribe(() => {
      this.socket.send({
        type: 'register_dispatcher',
        dispatcherId: this.identity.id,
        // `short()`, never `label()`: label() answers "you" for our own id, so
        // registering with it told every peer our name was literally "you".
        name: `${this.identity.short(this.identity.id)}#${this.sessionId}`,
      });
      this.resync('reconnect');
    });

    const beacon = setInterval(() => this.sendBeacon(), BEACON_INTERVAL_MS);
    const sweeper = setInterval(() => this.sweep(), SWEEP_MS);

    const onVisible = () => {
      if (document.visibilityState === 'visible') this.resync('focus');
    };
    const onFocus = () => this.resync('focus');

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener('focus', onFocus);
      window.addEventListener('online', onFocus);
    }

    inject(DestroyRef).onDestroy(() => {
      clearInterval(beacon);
      clearInterval(sweeper);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisible);
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('online', onFocus);
      }
    });
  }

  connect(): void {
    this.socket.connect();
  }

  /** Announce which truck this dispatcher is looking at (null = nothing). */
  setViewing(truckId: string | null): void {
    if (this._myViewing() === truckId) return;
    this._myViewing.set(truckId);
    this.sendBeacon(true);
  }

  /**
   * Re-announce and give peers time to answer.
   *
   * Background tabs get their timers throttled, so on return our beacons and
   * sweeps have not been running and every peer looks stale. The grace window
   * stops the sweeper from evicting the whole roster before the answers land.
   */
  resync(_reason: 'reconnect' | 'focus'): void {
    this.graceUntil = Date.now() + RESYNC_GRACE_MS;
    this._lastSyncAt.set(Date.now());
    this.sendBeacon(true);
  }

  label(dispatcherId: string): string {
    return this.identity.label(dispatcherId);
  }

  /** Broadcasts our current view. `force` bypasses the anti-ping-pong throttle. */
  private sendBeacon(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastBeaconAt < BEACON_THROTTLE_MS) return;

    this.lastBeaconAt = now;
    this.socket.send({ type: 'viewing_truck', truckId: this._myViewing() });
  }

  private handle(message: ServerSocketMessage): void {
    switch (message.type) {
      case 'dispatcher_joined': {
        this._serverActiveCount.set(message.activeDispatchers);
        const { label, sessionId } = this.parseName(message.name, message.dispatcherId);
        this.observe(message.dispatcherId, { name: label, sessionId });
        break;
      }

      case 'dispatcher_viewing':
        // A beacon. Also the only way we learn about anyone who connected first.
        this.observe(message.dispatcherId, { viewingTruckId: message.truckId ?? null });
        break;

      case 'dispatcher_left':
        this._serverActiveCount.set(message.activeDispatchers);
        this.markUnconfirmed(message.dispatcherId);
        break;

      default:
        break; // route/telemetry frames belong to other consumers
    }
  }

  /**
   * Records positive evidence that a dispatcher exists, from any event.
   * Anything we hear from them clears an unconfirmed departure.
   */
  private observe(
    dispatcherId: string | null,
    patch: { name?: string; sessionId?: string | null; viewingTruckId?: string | null },
  ): void {
    if (!this.isPeer(dispatcherId)) return;

    const now = Date.now();
    const known = this._peers().get(dispatcherId);

    // Hearing from a dispatcher who was reported as gone means that leave was a
    // ghost. This is the moment it is overruled, so count it here.
    if (known?.unconfirmedSince != null) {
      this._ghostLeavesIgnored.update((count) => count + 1);
    }

    // A different session id means they restarted: start a fresh session rather
    // than carrying over stale state from the old one.
    const restarted =
      patch.sessionId !== undefined &&
      patch.sessionId !== null &&
      known?.sessionId != null &&
      known.sessionId !== patch.sessionId;

    this._peers.update((current) => {
      const next = new Map(current);
      next.set(dispatcherId, {
        id: dispatcherId,
        // Beacons carry no name, so a peer discovered from one is known only by
        // its id until it re-registers.
        name: patch.name ?? known?.name ?? this.identity.short(dispatcherId),
        sessionId: patch.sessionId ?? known?.sessionId ?? null,
        viewingTruckId:
          patch.viewingTruckId !== undefined
            ? patch.viewingTruckId
            : restarted
              ? null
              : (known?.viewingTruckId ?? null),
        lastSeenAt: now,
        joinedAt: restarted || !known ? now : known.joinedAt,
        unconfirmedSince: null,
      });
      return next;
    });

    // Hello-back: make sure a dispatcher we just met also learns about us.
    if (!known) this.sendBeacon();
  }

  /**
   * `dispatcher_left` is a hint, not an instruction.
   *
   * The event carries no session id and its timestamp is written when it fires
   * rather than when the socket closed, so it cannot be attributed to a specific
   * session. Instead of guessing, we downgrade the dispatcher to unconfirmed and
   * let the beacon stream decide: one more beacon and they are restored, silence
   * through the confirmation window and they are removed.
   */
  private markUnconfirmed(dispatcherId: string): void {
    if (!this.isPeer(dispatcherId)) return;

    const known = this._peers().get(dispatcherId);
    if (!known) return; // unknown or already gone — silent no-op

    this._peers.update((current) => {
      const next = new Map(current);
      next.set(dispatcherId, { ...known, unconfirmedSince: Date.now() });
      return next;
    });
  }

  private sweep(): void {
    const now = Date.now();
    const sinceLastSweep = now - this.lastSweepAt;
    this.lastSweepAt = now;

    // Our timers were frozen, so the silence tells us nothing about the peers —
    // it only tells us we were not listening. Re-sync instead of evicting.
    if (sinceLastSweep > SUSPEND_GAP_MS) {
      this.resync('focus');
      return;
    }

    if (now < this.graceUntil) return; // resync in flight — evidence still arriving

    const expired: string[] = [];

    for (const peer of this._peers().values()) {
      // Explicitly reported as gone and silent ever since — two missed beacons
      // is enough, no need to wait out the full confirmation window.
      const leftAndSilent =
        peer.unconfirmedSince !== null &&
        peer.lastSeenAt <= peer.unconfirmedSince &&
        now - peer.unconfirmedSince > BEACON_INTERVAL_MS * 2;

      if (leftAndSilent || now - peer.lastSeenAt > PRESENCE_CONFIRM_MS) expired.push(peer.id);
    }

    if (expired.length === 0) return;

    this._peers.update((current) => {
      const next = new Map(current);
      for (const id of expired) next.delete(id);
      return next;
    });
  }

  /** `label#session` as packed into `register_dispatcher.name`. */
  private parseName(
    raw: string | undefined,
    fallback: string,
  ): { label: string; sessionId: string | null } {
    if (!raw) return { label: this.identity.short(fallback), sessionId: null };

    const hash = raw.lastIndexOf('#');
    const label = hash <= 0 ? raw : raw.slice(0, hash);
    const sessionId = hash <= 0 ? null : raw.slice(hash + 1);

    return { label: this.peerName(label, fallback), sessionId };
  }

  /**
   * A peer is by definition never "you".
   *
   * Earlier builds registered with a viewer-relative label, so a tab still
   * running one broadcasts the literal name "you". Trusting it renders a second
   * "you" chip beside our own. The name is a display hint from an untrusted
   * peer; the dispatcher id is the fact, so we fall back to that.
   */
  private peerName(label: string, fallback: string): string {
    const trimmed = label.trim();
    if (!trimmed || trimmed.toLowerCase() === 'you') return this.identity.short(fallback);
    return this.identity.short(trimmed);
  }

  private newSessionId(): string {
    try {
      return crypto.randomUUID().slice(0, 8);
    } catch {
      return Math.floor(Math.random() * 1e8).toString(16);
    }
  }

  /** Guards against null ids and against listing ourselves as a peer. */
  private isPeer(dispatcherId: string | null): dispatcherId is string {
    return (
      typeof dispatcherId === 'string' &&
      dispatcherId.length > 0 &&
      dispatcherId !== this.identity.id
    );
  }
}
