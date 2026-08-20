import {
  HistorySample,
  appendLive,
  mergeSeed,
  sampleCounts,
  sampleFromTelemetry,
  seedFromHistory,
  windowOf,
} from './telemetry-history';
import { TruckTelemetry } from './telemetry-pipeline';
import { HistoryPoint } from '../models/telemetry.model';

const NOW = 1_700_000_000_000;

function telemetry(overrides: Partial<TruckTelemetry> = {}): TruckTelemetry {
  return {
    truckId: 'truck_1',
    status: 'active',
    location: { lat: 32, lng: 34 },
    heading: 90,
    speed: 40,
    rawSpeed: 40,
    speedFault: null,
    fuel: 60,
    rawFuel: 60,
    fuelFault: null,
    lowFuelStreak: 0,
    lowFuel: false,
    engineTemp: 88,
    lastReadingAt: NOW,
    lastAppliedAt: NOW,
    outOfOrderDropped: 0,
    batchesCollapsed: 0,
    lastBatchSize: 0,
    ...overrides,
  };
}

function live(t: number, overrides: Partial<HistorySample> = {}): HistorySample {
  return {
    t,
    speed: 40,
    fuel: 60,
    engineTemp: 88,
    speedHeld: false,
    fuelHeld: false,
    source: 'live',
    ...overrides,
  };
}

function historyPoint(overrides: Partial<HistoryPoint> = {}): HistoryPoint {
  return {
    truckId: 'truck_1',
    location: { lat: 32, lng: 34 },
    speed: 30,
    fuel: 70,
    engineTemp: 85,
    timestamp: NOW - 10_000,
    ...overrides,
  };
}

describe('sampleFromTelemetry', () => {
  it('takes the reading timestamp, not the arrival time', () => {
    // Arrival time would reintroduce quirk 5: a backdated frame would be
    // charted as if it had just happened.
    const sample = sampleFromTelemetry(
      telemetry({ lastReadingAt: NOW - 8_000, lastAppliedAt: NOW }),
    );

    expect(sample?.t).toBe(NOW - 8_000);
  });

  it('returns null before any reading has been accepted', () => {
    expect(sampleFromTelemetry(telemetry({ lastReadingAt: 0 }))).toBeNull();
  });

  it('records the held value AND the fact that it was held', () => {
    // Quirk 3: truck_7 reports 999. The pipeline holds the last trusted speed;
    // the chart must plot that value but mark the span as not-measured.
    const sample = sampleFromTelemetry(
      telemetry({ speed: 55, rawSpeed: 999, speedFault: 'implausible' }),
    );

    expect(sample?.speed).toBe(55);
    expect(sample?.speedHeld).toBe(true);
  });

  it('flags a held fuel level the same way', () => {
    const sample = sampleFromTelemetry(
      telemetry({ fuel: 42, rawFuel: 0, fuelFault: 'implausible' }),
    );

    expect(sample?.fuel).toBe(42);
    expect(sample?.fuelHeld).toBe(true);
  });
});

describe('appendLive', () => {
  it('appends a newer sample', () => {
    const buffer = appendLive([live(NOW - 2_000)], live(NOW));

    expect(buffer).toHaveLength(2);
    expect(buffer[1].t).toBe(NOW);
  });

  it('returns the same array reference when nothing is newer', () => {
    // Identity matters: the store compares references to avoid notifying a
    // signal on every idle render pass.
    const buffer = [live(NOW)];

    expect(appendLive(buffer, live(NOW))).toBe(buffer);
    expect(appendLive(buffer, live(NOW - 5_000))).toBe(buffer);
  });

  it('is bounded, discarding the oldest samples', () => {
    let buffer: readonly HistorySample[] = [];
    for (let i = 0; i < 10; i++) buffer = appendLive(buffer, live(NOW + i * 1_000), 4);

    expect(buffer).toHaveLength(4);
    expect(buffer[0].t).toBe(NOW + 6_000);
    expect(buffer[3].t).toBe(NOW + 9_000);
  });
});

describe('seedFromHistory', () => {
  it('maps points and marks them as seeded, not measured', () => {
    const seed = seedFromHistory([historyPoint()]);

    expect(seed).toHaveLength(1);
    expect(seed[0].source).toBe('seed');
    expect(seed[0].speedHeld).toBe(false);
  });

  it('rejects implausible values the endpoint has never had cleaned', () => {
    // This data arrives over HTTP and has been through no quirk rule at all.
    const seed = seedFromHistory([
      historyPoint({ speed: 999 }),
      historyPoint({ fuel: -5 }),
      historyPoint({ speed: Number.NaN }),
      historyPoint({ timestamp: Number.NaN }),
      historyPoint({ engineTemp: Number.POSITIVE_INFINITY }),
      historyPoint({ speed: 50 }),
    ]);

    expect(seed).toHaveLength(1);
    expect(seed[0].speed).toBe(50);
  });

  it('sorts ascending regardless of the order received', () => {
    const seed = seedFromHistory([
      historyPoint({ timestamp: NOW }),
      historyPoint({ timestamp: NOW - 20_000 }),
      historyPoint({ timestamp: NOW - 10_000 }),
    ]);

    expect(seed.map((sample) => sample.t)).toEqual([NOW - 20_000, NOW - 10_000, NOW]);
  });
});

describe('mergeSeed', () => {
  it('fills an empty buffer entirely', () => {
    const seed = seedFromHistory([historyPoint({ timestamp: NOW - 4_000 })]);

    expect(mergeSeed([], seed)).toHaveLength(1);
  });

  it('never overwrites a real measurement', () => {
    // The seam: the seed is stamped at request time while live readings keep
    // arriving, so the two sets overlap. Live wins.
    const buffer = [live(NOW - 4_000, { speed: 11 }), live(NOW - 2_000, { speed: 12 })];
    const seed = seedFromHistory([
      historyPoint({ timestamp: NOW - 6_000, speed: 99 }),
      historyPoint({ timestamp: NOW - 4_000, speed: 99 }),
      historyPoint({ timestamp: NOW - 1_000, speed: 99 }),
    ]);

    const merged = mergeSeed(buffer, seed);

    expect(merged).toHaveLength(3);
    expect(merged[0].t).toBe(NOW - 6_000);
    expect(merged.filter((sample) => sample.source === 'live').map((s) => s.speed)).toEqual([
      11, 12,
    ]);
    // Nothing generated may appear after the oldest measurement.
    expect(merged.every((s) => s.source === 'seed' || s.t >= NOW - 4_000)).toBe(true);
  });

  it('keeps the buffer untouched when every seed point is too recent', () => {
    const buffer = [live(NOW - 10_000)];
    const seed = seedFromHistory([historyPoint({ timestamp: NOW })]);

    expect(mergeSeed(buffer, seed)).toBe(buffer);
  });

  it('stays ordered oldest-first after merging', () => {
    const buffer = [live(NOW - 2_000)];
    const seed = seedFromHistory([
      historyPoint({ timestamp: NOW - 6_000 }),
      historyPoint({ timestamp: NOW - 4_000 }),
    ]);

    const times = mergeSeed(buffer, seed).map((sample) => sample.t);

    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('respects the capacity, dropping the oldest seed first', () => {
    const buffer = [live(NOW)];
    const seed = seedFromHistory([
      historyPoint({ timestamp: NOW - 6_000 }),
      historyPoint({ timestamp: NOW - 4_000 }),
      historyPoint({ timestamp: NOW - 2_000 }),
    ]);

    const merged = mergeSeed(buffer, seed, 2);

    expect(merged).toHaveLength(2);
    expect(merged[merged.length - 1].t).toBe(NOW);
  });
});

describe('windowOf', () => {
  it('keeps only the trailing window, measured from the newest sample', () => {
    const buffer = [live(NOW - 30_000), live(NOW - 20_000), live(NOW - 5_000), live(NOW)];

    expect(windowOf(buffer, 10_000).map((s) => s.t)).toEqual([NOW - 5_000, NOW]);
  });

  it('returns everything when the buffer is shorter than the window', () => {
    const buffer = [live(NOW - 1_000), live(NOW)];

    expect(windowOf(buffer, 60_000)).toBe(buffer);
  });
});

describe('sampleCounts', () => {
  it('separates measured from backfilled', () => {
    const seed = seedFromHistory([historyPoint({ timestamp: NOW - 10_000 })]);
    const counts = sampleCounts([...seed, live(NOW)]);

    expect(counts).toEqual({ live: 1, seeded: 1, total: 2 });
  });
});
