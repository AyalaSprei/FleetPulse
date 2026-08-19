import { RawReading } from '../models/telemetry.model';
import {
  applyBatch,
  applyReading,
  LOW_FUEL_CONFIRMATIONS,
  sanitizeFuel,
  sanitizeSpeed,
  TruckTelemetry,
} from './telemetry-pipeline';

const T0 = 1_700_000_000_000;

function reading(overrides: Partial<RawReading> = {}): RawReading {
  return {
    truckId: 'truck_1',
    location: { lat: 32.0853, lng: 34.7818 },
    speed: 40,
    heading: 90,
    fuel: 60,
    engineTemp: 80,
    status: 'active',
    timestamp: T0,
    ...overrides,
  };
}

/** Applies a sequence of readings and returns the final accumulated state. */
function applyAll(readings: RawReading[]): TruckTelemetry {
  let state: TruckTelemetry | undefined;
  for (const r of readings) {
    state = applyReading(state, r, r.timestamp).state;
  }
  return state!;
}

describe('telemetry pipeline', () => {
  it('accepts a first reading', () => {
    const outcome = applyReading(undefined, reading(), T0);

    expect(outcome.applied).toBe(true);
    expect(outcome.state.speed).toBe(40);
    expect(outcome.state.fuel).toBe(60);
    expect(outcome.state.lastReadingAt).toBe(T0);
  });

  describe('out-of-order timestamps (quirk 5)', () => {
    it('ignores a reading stamped before the newest one already applied', () => {
      const newest = applyReading(undefined, reading({ timestamp: T0 + 4000 }), T0).state;
      const late = reading({
        timestamp: T0, // arrived later, but describes an earlier moment
        location: { lat: 31.0, lng: 34.0 },
        speed: 12,
      });

      const outcome = applyReading(newest, late, T0);

      expect(outcome.applied).toBe(false);
      expect(outcome.state.location).toEqual(newest.location);
      expect(outcome.state.speed).toBe(40);
      expect(outcome.state.lastReadingAt).toBe(T0 + 4000);
      expect(outcome.state.outOfOrderDropped).toBe(1);
    });

    it('ignores a duplicate of the newest timestamp', () => {
      const first = applyReading(undefined, reading(), T0).state;
      const outcome = applyReading(first, reading({ speed: 77 }), T0);

      expect(outcome.applied).toBe(false);
      expect(outcome.state.speed).toBe(40);
    });

    it('positions the truck by newest timestamp, not by arrival order', () => {
      const at = (lat: number) => ({ lat, lng: 34.7818 });
      const shuffled = [
        reading({ timestamp: T0 + 2000, location: at(32.02), speed: 20 }),
        reading({ timestamp: T0, location: at(32.01), speed: 10 }),
        reading({ timestamp: T0 + 6000, location: at(32.06), speed: 60 }), // newest moment
        reading({ timestamp: T0 + 4000, location: at(32.04), speed: 40 }), // newest arrival
      ];

      const state = applyAll(shuffled);

      // The marker sits on the T0+6000 fix, not on the one that arrived last.
      expect(state.location).toEqual(at(32.06));
      expect(state.lastReadingAt).toBe(T0 + 6000);
      expect(state.speed).toBe(60);
      expect(state.outOfOrderDropped).toBe(2);
    });

    it('discards a superseded fix entirely instead of retaining it', () => {
      const newest = applyReading(
        undefined,
        reading({ timestamp: T0 + 4000, location: { lat: 32.09, lng: 34.78 } }),
        T0,
      ).state;

      const outcome = applyReading(
        newest,
        reading({ timestamp: T0, location: { lat: 32.05, lng: 34.77 } }),
        T0,
      );

      expect(outcome.state.location).toEqual({ lat: 32.09, lng: 34.78 });
      expect(outcome.applied).toBe(false);
    });
  });

  describe('stuck speed sensor (quirk 3 — Truck #7 reports 999 km/h)', () => {
    it('never surfaces the implausible value', () => {
      const first = applyReading(undefined, reading({ speed: 55 }), T0).state;
      const outcome = applyReading(first, reading({ timestamp: T0 + 2000, speed: 999 }), T0);

      expect(outcome.state.speed).toBe(55); // last trusted value held
      expect(outcome.state.speedFault).toBe('implausible');
      expect(outcome.state.rawSpeed).toBe(999); // kept only for annotation
      expect(outcome.speedFaulted).toBe(true);
    });

    it('reports no speed at all rather than 999 when there is no trusted history', () => {
      const outcome = applyReading(undefined, reading({ speed: 999 }), T0);

      expect(outcome.state.speed).toBeNull();
      expect(outcome.state.speedFault).toBe('implausible');
    });

    it('still applies position and fuel from a speed-faulted reading', () => {
      const outcome = applyReading(
        undefined,
        reading({ speed: 999, location: { lat: 32.1, lng: 34.8 }, fuel: 42 }),
        T0,
      );

      expect(outcome.applied).toBe(true);
      expect(outcome.state.location).toEqual({ lat: 32.1, lng: 34.8 });
      expect(outcome.state.fuel).toBe(42);
    });

    it('clears the fault once the sensor recovers', () => {
      const state = applyAll([
        reading({ timestamp: T0, speed: 50 }),
        reading({ timestamp: T0 + 2000, speed: 999 }),
        reading({ timestamp: T0 + 4000, speed: 48 }),
      ]);

      expect(state.speedFault).toBeNull();
      expect(state.speed).toBe(48);
    });

    it('rejects negative speeds too', () => {
      expect(sanitizeSpeed(30, -5).fault).toBe('out-of-range');
      expect(sanitizeSpeed(30, -5).value).toBe(30);
    });

    it('accepts every speed the simulator can legitimately produce', () => {
      for (const speed of [0, 40, 80]) {
        expect(sanitizeSpeed(10, speed)).toEqual({ value: speed, fault: null });
      }
    });
  });

  describe('fuel sensor glitch (quirk 2 — 0% during braking)', () => {
    it('holds the last trusted level instead of showing 0%', () => {
      const first = applyReading(undefined, reading({ fuel: 63 }), T0).state;
      const outcome = applyReading(first, reading({ timestamp: T0 + 2000, fuel: 0 }), T0);

      expect(outcome.state.fuel).toBe(63);
      expect(outcome.state.fuelFault).toBe('implausible');
      expect(outcome.fuelGlitched).toBe(true);
    });

    it('does not raise a low-fuel alert from a 0% glitch', () => {
      const state = applyAll([
        reading({ timestamp: T0, fuel: 70 }),
        reading({ timestamp: T0 + 2000, fuel: 0 }),
        reading({ timestamp: T0 + 4000, fuel: 0 }),
        reading({ timestamp: T0 + 6000, fuel: 0 }),
        reading({ timestamp: T0 + 8000, fuel: 69.9 }),
      ]);

      expect(state.lowFuel).toBe(false);
      expect(state.fuel).toBeCloseTo(69.9);
    });

    it('rejects a physically impossible drop even when it is not zero', () => {
      // Burn rate is ~0.01%/tick, so a 30-point drop between readings is a glitch.
      expect(sanitizeFuel(60, 30)).toEqual({ value: 60, fault: 'impossible-jump' });
    });

    it('accepts a realistic gradual burn', () => {
      expect(sanitizeFuel(60, 59.99)).toEqual({ value: 59.99, fault: null });
    });

    it('accepts refuelling (an upward jump is not a fault)', () => {
      expect(sanitizeFuel(20, 95)).toEqual({ value: 95, fault: null });
    });

    it(`raises a genuine low-fuel alert only after ${LOW_FUEL_CONFIRMATIONS} trusted readings`, () => {
      let state = applyReading(undefined, reading({ fuel: 12 }), T0).state;
      expect(state.lowFuel).toBe(false);

      state = applyReading(state, reading({ timestamp: T0 + 2000, fuel: 11.9 }), T0).state;
      expect(state.lowFuel).toBe(false);

      state = applyReading(state, reading({ timestamp: T0 + 4000, fuel: 11.8 }), T0).state;
      expect(state.lowFuel).toBe(true);
    });

    it('does not let a glitch clear an established low-fuel alert', () => {
      const lowFuel = applyAll([
        reading({ timestamp: T0, fuel: 12 }),
        reading({ timestamp: T0 + 2000, fuel: 11.9 }),
        reading({ timestamp: T0 + 4000, fuel: 11.8 }),
      ]);
      expect(lowFuel.lowFuel).toBe(true);

      const afterGlitch = applyReading(lowFuel, reading({ timestamp: T0 + 6000, fuel: 0 }), T0)
        .state;

      expect(afterGlitch.lowFuel).toBe(true);
      expect(afterGlitch.fuel).toBeCloseTo(11.8);
    });
  });

  describe('GPS batches (quirk 1 — 10 to 30 readings for one truck)', () => {
    /** Mirrors server.js: a burst of older fixes around the truck's position. */
    function batch(size: number, endsAt: number): RawReading[] {
      return Array.from({ length: size }, (_, i) =>
        reading({
          timestamp: endsAt - (size - 1 - i) * 2000,
          location: { lat: 32.0853 + i * 0.0001, lng: 34.7818 + i * 0.0001 },
          _batch: true,
        }),
      );
    }

    it('collapses a 30-reading burst to its newest fix, not 30 positions', () => {
      const live = applyReading(undefined, reading({ timestamp: T0 }), T0).state;

      const outcome = applyBatch(live, batch(30, T0 + 60_000), T0);

      // One position update, taken from the newest reading in the burst.
      expect(outcome.applied).toBe(true);
      expect(outcome.state.lastReadingAt).toBe(T0 + 60_000);
      expect(outcome.state.location).toEqual({ lat: 32.0853 + 29 * 0.0001, lng: 34.7818 + 29 * 0.0001 });

      // The other 29 readings are counted, then dropped — nothing is retained.
      expect(outcome.batchSize).toBe(30);
      expect(outcome.state.batchesCollapsed).toBe(1);
      expect(outcome.state.lastBatchSize).toBe(30);
    });

    it('finds the newest fix regardless of the order it arrived in', () => {
      const live = applyReading(undefined, reading({ timestamp: T0 }), T0).state;
      const shuffled = [...batch(10, T0 + 40_000)].reverse();

      const outcome = applyBatch(live, shuffled, T0);

      expect(outcome.state.lastReadingAt).toBe(T0 + 40_000);
    });

    it('does not drag the marker backwards when the live stream is already ahead', () => {
      // This is the real server's ordering: the burst ends 2s before the live tick.
      const live = applyReading(
        undefined,
        reading({ timestamp: T0 + 100_000, location: { lat: 32.2, lng: 34.9 } }),
        T0,
      ).state;

      const outcome = applyBatch(live, batch(30, T0 + 98_000), T0);

      expect(outcome.applied).toBe(false);
      expect(outcome.state.location).toEqual({ lat: 32.2, lng: 34.9 });
      expect(outcome.state.lastReadingAt).toBe(T0 + 100_000);
      // Counted as handled, but it must not look like a quirk-5 out-of-order drop.
      expect(outcome.state.batchesCollapsed).toBe(1);
      expect(outcome.state.outOfOrderDropped).toBe(0);
    });

    it('ignores batch readings with unusable coordinates', () => {
      const live = applyReading(undefined, reading({ timestamp: T0 }), T0).state;
      const corrupt = [
        reading({ timestamp: T0 + 3000, location: { lat: NaN, lng: 34.7 } }),
        reading({ timestamp: T0 + 2000, location: { lat: 999, lng: 34.7 } }),
        reading({ timestamp: T0 + 1000, location: { lat: 32.09, lng: 34.79 } }),
      ];

      const outcome = applyBatch(live, corrupt, T0);

      // The newest *valid* reading wins, not the newest timestamp overall.
      expect(outcome.batchSize).toBe(1);
      expect(outcome.state.location).toEqual({ lat: 32.09, lng: 34.79 });
      expect(outcome.state.lastReadingAt).toBe(T0 + 1000);
    });

    it('survives a batch with no usable readings at all', () => {
      const live = applyReading(undefined, reading({ timestamp: T0 }), T0).state;

      const outcome = applyBatch(
        live,
        [reading({ timestamp: T0 + 1000, location: { lat: NaN, lng: NaN } })],
        T0,
      );

      expect(outcome.applied).toBe(false);
      expect(outcome.batchSize).toBe(0);
      expect(outcome.state.location).toEqual(live.location);
    });

    it('retains no per-truck history, however many batches arrive', () => {
      let state = applyReading(undefined, reading({ timestamp: T0 }), T0).state;
      for (let i = 1; i <= 20; i++) {
        state = applyBatch(state, batch(30, T0 + i * 60_000), T0).state;
      }

      // 20 batches x 30 readings = 600 fixes seen, and the state is still one point.
      expect(state.batchesCollapsed).toBe(20);
      expect(Object.values(state).every((value) => !Array.isArray(value))).toBe(true);
    });
  });
});
