import { RawReading } from '../models/telemetry.model';
import { applyBatch, applyReading, TruckTelemetry } from './telemetry-pipeline';
import capture from './__fixtures__/gps-batch-capture.json';

/**
 * Replays GPS batches captured from the real FleetPulse server through the real
 * pipeline. The synthetic tests in telemetry-pipeline.spec.ts prove the rules;
 * these prove the rules match what the server actually sends.
 *
 * Regenerate the fixture with `node capture-batches.js` while the server runs.
 */

interface CapturedBatch {
  truckId: string;
  before: RawReading[];
  batch: RawReading[];
  after: RawReading[];
}

const scenarios = capture as CapturedBatch[];

function replay(readings: RawReading[], state: TruckTelemetry | undefined): TruckTelemetry {
  let current = state;
  for (const reading of readings) {
    current = applyReading(current, reading, reading.timestamp).state;
  }
  return current!;
}

describe('GPS batch handling against captured server payloads', () => {
  it('captured at least one real batch', () => {
    expect(scenarios.length).toBeGreaterThan(0);
  });

  it('every captured batch is a genuine multi-reading burst', () => {
    for (const scenario of scenarios) {
      // server.js sends 10 + rand(20) readings per batch.
      expect(scenario.batch.length).toBeGreaterThanOrEqual(10);
      expect(scenario.batch.every((r) => r.truckId === scenario.truckId)).toBe(true);
      expect(scenario.batch.every((r) => r._batch === true)).toBe(true);
    }
  });

  for (const [index, scenario] of scenarios.entries()) {
    describe(`batch ${index + 1}: ${scenario.truckId} (${scenario.batch.length} readings)`, () => {
      const newest = scenario.batch.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));

      it('collapses to exactly one position, never one per reading', () => {
        const before = replay(scenario.before, undefined);
        const positionBefore = before.location;

        const outcome = applyBatch(before, scenario.batch, Date.now());

        // Whatever happens, the truck ends up at exactly one of two places:
        // the newest fix in the burst, or where it already was.
        const endedAt = outcome.state.location;
        const movedToNewest =
          endedAt.lat === newest.location.lat && endedAt.lng === newest.location.lng;
        const stayedPut =
          endedAt.lat === positionBefore.lat && endedAt.lng === positionBefore.lng;

        expect(movedToNewest || stayedPut).toBe(true);
        expect(outcome.batchSize).toBe(scenario.batch.length);
        expect(outcome.state.batchesCollapsed).toBe(1);
      });

      it('never selects anything other than the newest reading in the burst', () => {
        const before = replay(scenario.before, undefined);
        const outcome = applyBatch(before, scenario.batch, Date.now());

        if (outcome.applied) {
          expect(outcome.state.lastReadingAt).toBe(newest.timestamp);
          expect(outcome.state.location).toEqual(newest.location);
        } else {
          // Rejected only because the live stream was already ahead of it.
          expect(newest.timestamp).toBeLessThanOrEqual(before.lastReadingAt);
        }
      });

      it('never moves the truck backwards in time', () => {
        const before = replay(scenario.before, undefined);
        const outcome = applyBatch(before, scenario.batch, Date.now());

        expect(outcome.state.lastReadingAt).toBeGreaterThanOrEqual(before.lastReadingAt);
      });

      it('does not count the batch as a quirk-5 out-of-order drop', () => {
        const before = replay(scenario.before, undefined);
        const outcome = applyBatch(before, scenario.batch, Date.now());

        expect(outcome.state.outOfOrderDropped).toBe(before.outOfOrderDropped);
      });

      it('retains no array of history after the burst', () => {
        const before = replay(scenario.before, undefined);
        const outcome = applyBatch(before, scenario.batch, Date.now());

        expect(Object.values(outcome.state).some((value) => Array.isArray(value))).toBe(false);
      });

      it('keeps following the live stream normally afterwards', () => {
        const before = replay(scenario.before, undefined);
        const afterBatch = applyBatch(before, scenario.batch, Date.now()).state;
        const final = replay(scenario.after, afterBatch);

        const lastLive = scenario.after[scenario.after.length - 1];
        expect(final.lastReadingAt).toBe(lastLive.timestamp);
        expect(final.location).toEqual(lastLive.location);
      });
    });
  }

  it('documents how the real server times its batches relative to the live stream', () => {
    const observations = scenarios.map((scenario) => {
      const before = replay(scenario.before, undefined);
      const newest = scenario.batch.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));
      return {
        truckId: scenario.truckId,
        size: scenario.batch.length,
        spanSeconds:
          (newest.timestamp -
            scenario.batch.reduce((a, b) => (b.timestamp < a.timestamp ? b : a)).timestamp) /
          1000,
        newestVsLiveSeconds: (newest.timestamp - before.lastReadingAt) / 1000,
      };
    });

    console.table(observations);
    expect(observations.length).toBe(scenarios.length);
  });
});
