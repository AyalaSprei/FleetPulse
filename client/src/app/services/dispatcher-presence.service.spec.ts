import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import {
  BEACON_INTERVAL_MS,
  DispatcherPresenceService,
  PRESENCE_CONFIRM_MS,
  RESYNC_GRACE_MS,
  SWEEP_MS,
} from './dispatcher-presence.service';
import { FleetSocketService } from './fleet-socket.service';
import { DispatcherIdentityService } from './dispatcher-identity.service';
import { ClientSocketMessage, ServerSocketMessage, SocketState } from '../models/presence.model';

/** Stand-in for the real socket: we drive frames in and record frames out. */
class FakeSocket {
  readonly messages = new Subject<ServerSocketMessage>();
  readonly opened = new Subject<void>();
  readonly stateSignal = signal<SocketState>('open');
  readonly state = this.stateSignal.asReadonly();
  readonly sent: ClientSocketMessage[] = [];

  connect(): void {}
  disconnect(): void {}
  send(message: ClientSocketMessage): void {
    this.sent.push(message);
  }

  emit(message: ServerSocketMessage): void {
    this.messages.next(message);
  }

  beacons(): ClientSocketMessage[] {
    return this.sent.filter((message) => message.type === 'viewing_truck');
  }
}

describe('DispatcherPresenceService', () => {
  let socket: FakeSocket;
  let service: DispatcherPresenceService;
  let myId: string;

  const joined = (
    dispatcherId: string,
    name = `${dispatcherId}#sess1`,
    activeDispatchers = 2,
  ): ServerSocketMessage => ({
    type: 'dispatcher_joined',
    dispatcherId,
    name,
    timestamp: Date.now(),
    activeDispatchers,
  });

  const left = (dispatcherId: string, activeDispatchers = 1): ServerSocketMessage => ({
    type: 'dispatcher_left',
    dispatcherId,
    timestamp: Date.now(),
    activeDispatchers,
  });

  /** A presence beacon — what every client broadcasts on an interval. */
  const beacon = (dispatcherId: string | null, truckId: string | null = null): ServerSocketMessage => ({
    type: 'dispatcher_viewing',
    dispatcherId,
    truckId,
    timestamp: Date.now(),
  });

  const ids = () => service.others().map((presence) => presence.id);

  /** Advances time while feeding beacons, the way a live peer behaves. */
  function advanceWithBeaconsFrom(dispatcherId: string, ms: number): void {
    let elapsed = 0;
    while (elapsed < ms) {
      vi.advanceTimersByTime(BEACON_INTERVAL_MS);
      socket.emit(beacon(dispatcherId));
      elapsed += BEACON_INTERVAL_MS;
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    socket = new FakeSocket();

    TestBed.configureTestingModule({
      providers: [{ provide: FleetSocketService, useValue: socket }],
    });

    service = TestBed.inject(DispatcherPresenceService);
    myId = TestBed.inject(DispatcherIdentityService).id;

    // Leave the initial resync grace window unless a test opts back into it.
    vi.advanceTimersByTime(RESYNC_GRACE_MS + 1_000);
  });

  afterEach(() => vi.useRealTimers());

  describe('registration and sync', () => {
    it('registers with our dispatcher id and a per-session token', () => {
      socket.opened.next();

      const register = socket.sent.find((m) => m.type === 'register_dispatcher');
      expect(register).toMatchObject({ dispatcherId: myId });
      // name is `label#session`, which is how peers detect a restart.
      expect((register as { name: string }).name).toMatch(/#[0-9a-f]+$/i);
    });

    it('registers under a name that does not depend on who is reading it', () => {
      // Regression: the name was built with identity.label(), which answers
      // "you" for our own id. Every client therefore announced itself as "you"
      // and each peer rendered a second "you" chip next to the real one.
      socket.opened.next();

      const register = socket.sent.find((m) => m.type === 'register_dispatcher');
      const name = (register as { name: string }).name;

      expect(name.split('#')[0]).not.toBe('you');
      expect(name).toContain(myId.replace(/^dispatcher_/, ''));
    });

    it('beacons immediately on connect so peers learn about us', () => {
      socket.sent.length = 0;
      socket.opened.next();

      expect(socket.beacons().length).toBeGreaterThan(0);
    });

    it('KEEPS the roster across a reconnect instead of wiping it', () => {
      socket.emit(joined('dispatcher_bob'));
      expect(ids()).toEqual(['dispatcher_bob']);

      socket.opened.next();

      expect(ids()).toEqual(['dispatcher_bob']);
    });

    it('re-announces and opens a grace window when the tab regains focus', () => {
      socket.sent.length = 0;
      service.resync('focus');

      expect(socket.beacons().length).toBe(1);
      expect(service.lastSyncAt()).not.toBeNull();
    });

    it('does not evict the roster after the tab was suspended', () => {
      // Reproduces the background-tab bug. Suspension is a clock jump with the
      // timers frozen — NOT elapsed ticks — so the wall clock moves without any
      // sweep running. The silence means we stopped listening, not that peers left.
      socket.emit(joined('dispatcher_bob'));

      vi.setSystemTime(Date.now() + PRESENCE_CONFIRM_MS * 3);
      vi.advanceTimersByTime(SWEEP_MS); // first sweep after waking up

      expect(ids()).toEqual(['dispatcher_bob']);
    });

    it('re-syncs itself after waking from suspension', () => {
      socket.emit(joined('dispatcher_bob'));
      socket.sent.length = 0;

      vi.setSystemTime(Date.now() + PRESENCE_CONFIRM_MS * 3);
      vi.advanceTimersByTime(SWEEP_MS);

      expect(socket.beacons().length).toBeGreaterThan(0);
    });

    it('does not evict during the post-focus grace window', () => {
      socket.emit(joined('dispatcher_bob'));
      vi.setSystemTime(Date.now() + PRESENCE_CONFIRM_MS * 3);

      service.resync('focus');
      vi.advanceTimersByTime(RESYNC_GRACE_MS - 2_000);

      expect(ids()).toEqual(['dispatcher_bob']);
    });

    it('beacons on an interval without any prompting', () => {
      socket.sent.length = 0;
      vi.advanceTimersByTime(BEACON_INTERVAL_MS * 3);

      expect(socket.beacons().length).toBe(3);
    });

    it('answers an unknown dispatcher with a beacon so they learn about us', () => {
      socket.sent.length = 0;
      socket.emit(beacon('dispatcher_newcomer'));

      expect(socket.beacons().length).toBe(1);
    });

    it('does not hello-back a dispatcher we already know', () => {
      socket.emit(beacon('dispatcher_bob'));
      socket.sent.length = 0;

      socket.emit(beacon('dispatcher_bob'));

      expect(socket.beacons().length).toBe(0);
    });
  });

  describe('discovery', () => {
    it('learns about a dispatcher from a beacon alone', () => {
      socket.emit(beacon('dispatcher_carol', 'truck_5'));

      expect(ids()).toEqual(['dispatcher_carol']);
      expect(service.others()[0].viewingTruckId).toBe('truck_5');
    });

    it('never displays a peer as "you", even if that is the name they sent', () => {
      // A tab still running the old build broadcasts the literal name "you".
      // The name is a hint from an untrusted peer; the id is the fact.
      socket.emit(joined('dispatcher_bob', 'you#sess1'));

      const bob = service.others().find((peer) => peer.id === 'dispatcher_bob');

      expect(bob?.name).toBe('bob');
      expect(service.others().some((peer) => peer.name.toLowerCase() === 'you')).toBe(false);
    });

    it('shows a peer by their short id, not the raw dispatcher_ prefix', () => {
      socket.emit(joined('dispatcher_bob'));

      expect(service.others()[0].name).toBe('bob');
    });

    it('names a beacon-discovered peer by their short id', () => {
      // Beacons carry no name at all, so this is the fallback path.
      socket.emit(beacon('dispatcher_carol'));

      expect(service.others()[0].name).toBe('carol');
    });

    it('never lists ourselves as a peer', () => {
      socket.emit(joined(myId));
      socket.emit(beacon(myId, 'truck_1'));

      expect(ids()).toEqual([]);
    });

    it('ignores a beacon with no dispatcher id', () => {
      socket.emit(beacon(null, 'truck_2'));

      expect(ids()).toEqual([]);
    });

    it('counts heads from beacons rather than from server events', () => {
      socket.emit(beacon('dispatcher_bob'));
      socket.emit(beacon('dispatcher_carol'));

      expect(service.activeCount()).toBe(3); // bob + carol + us
    });

    it('reports a sync gap only while the server count exceeds proven peers', () => {
      socket.emit(joined('dispatcher_bob', 'bob#s1', 4));
      expect(service.unidentifiedCount()).toBe(2);

      socket.emit(beacon('dispatcher_carol'));
      socket.emit(beacon('dispatcher_dave'));

      expect(service.unidentifiedCount()).toBe(0);
    });

    it('groups viewers by truck for the collaborative cursor', () => {
      socket.emit(beacon('dispatcher_bob', 'truck_5'));
      socket.emit(beacon('dispatcher_carol', 'truck_5'));
      socket.emit(beacon('dispatcher_dave', 'truck_9'));

      expect(service.viewersByTruck().get('truck_5')?.map((v) => v.id)).toEqual([
        'dispatcher_bob',
        'dispatcher_carol',
      ]);
      expect(service.viewersByTruck().get('truck_9')).toHaveLength(1);
    });

    it('starts a fresh session when the session token changes', () => {
      socket.emit(beacon('dispatcher_bob', 'truck_5'));
      socket.emit(joined('dispatcher_bob', 'bob#sess1'));
      socket.emit(joined('dispatcher_bob', 'bob#sess2')); // restarted

      expect(service.others()[0].sessionId).toBe('sess2');
      expect(service.others()[0].viewingTruckId).toBeNull();
    });
  });

  describe('ghost presence (evidence-based, not timer-based)', () => {
    it('a beacon after a leave restores the dispatcher', () => {
      socket.emit(joined('dispatcher_bob'));
      socket.emit(left('dispatcher_bob')); // possibly a delayed ghost
      socket.emit(beacon('dispatcher_bob')); // ...but they are demonstrably alive

      vi.advanceTimersByTime(BEACON_INTERVAL_MS);

      expect(ids()).toEqual(['dispatcher_bob']);
      expect(service.others()[0].unconfirmedSince).toBeNull();
      expect(service.ghostLeavesIgnored()).toBe(1);
    });

    it('keeps a beaconing dispatcher forever, regardless of leave events', () => {
      socket.emit(joined('dispatcher_bob'));
      socket.emit(left('dispatcher_bob'));

      advanceWithBeaconsFrom('dispatcher_bob', PRESENCE_CONFIRM_MS * 4);

      expect(ids()).toEqual(['dispatcher_bob']);
    });

    it('removes a dispatcher that stops beaconing after a leave', () => {
      socket.emit(joined('dispatcher_bob'));
      socket.emit(left('dispatcher_bob'));

      vi.advanceTimersByTime(PRESENCE_CONFIRM_MS + 2_000);

      expect(ids()).toEqual([]);
    });

    it('removes a silent dispatcher even when no leave ever arrives', () => {
      socket.emit(joined('dispatcher_bob'));

      vi.advanceTimersByTime(PRESENCE_CONFIRM_MS + 2_000);

      expect(ids()).toEqual([]);
    });

    it('never removes a dispatcher who reconnected before the delayed leave landed', () => {
      socket.emit(joined('dispatcher_bob', 'bob#sess1'));
      vi.advanceTimersByTime(3_000);
      socket.emit(joined('dispatcher_bob', 'bob#sess2')); // reconnect, new session
      socket.emit(left('dispatcher_bob')); // stale leave for sess1

      advanceWithBeaconsFrom('dispatcher_bob', PRESENCE_CONFIRM_MS * 2);

      expect(ids()).toEqual(['dispatcher_bob']);
      expect(service.others()[0].sessionId).toBe('sess2');
    });

    it('treats a leave for an unknown dispatcher as a silent no-op', () => {
      expect(() => socket.emit(left('dispatcher_nobody'))).not.toThrow();
      expect(ids()).toEqual([]);
    });

    it('treats a duplicate leave as a silent no-op', () => {
      socket.emit(joined('dispatcher_bob'));
      socket.emit(left('dispatcher_bob'));
      vi.advanceTimersByTime(PRESENCE_CONFIRM_MS + 2_000);

      expect(() => socket.emit(left('dispatcher_bob'))).not.toThrow();
      expect(ids()).toEqual([]);
    });
  });

  describe('viewing', () => {
    it('beacons the new selection immediately', () => {
      socket.sent.length = 0;
      service.setViewing('truck_4');

      expect(socket.beacons()).toContainEqual({ type: 'viewing_truck', truckId: 'truck_4' });
    });

    it('beacons null to clear the selection', () => {
      service.setViewing('truck_4');
      socket.sent.length = 0;
      service.setViewing(null);

      expect(socket.beacons()).toContainEqual({ type: 'viewing_truck', truckId: null });
    });

    it('does not re-send an unchanged selection', () => {
      service.setViewing('truck_4');
      socket.sent.length = 0;
      service.setViewing('truck_4');

      expect(socket.beacons().length).toBe(0);
    });
  });
});
