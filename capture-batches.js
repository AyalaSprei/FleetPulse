// Captures real gps_batch events (and the live readings surrounding them) from the
// running server into a test fixture, so the pipeline can be tested against actual
// server payloads rather than hand-written ones. Run: node capture-batches.js
const http = require('http');
const fs = require('fs');
const path = require('path');

const WANTED = 3;
const CONTEXT = 3; // live readings kept either side of each batch
const OUT = path.join(
  __dirname,
  'client/src/app/services/__fixtures__/gps-batch-capture.json',
);

const recent = new Map(); // truckId -> last CONTEXT live readings
const pending = []; // batches still collecting their "after" readings
const done = [];

http
  .get('http://localhost:3000/api/telemetry/stream', (res) => {
    let buffer = '';
    res.on('data', (chunk) => {
      buffer += chunk.toString();
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';

      for (const frame of frames) {
        const line = frame.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const event = JSON.parse(line.slice(6));

        if (event.type === 'telemetry') {
          for (const r of event.readings) {
            const list = recent.get(r.truckId) ?? [];
            list.push(r);
            if (list.length > CONTEXT) list.shift();
            recent.set(r.truckId, list);
          }
          for (const p of pending) {
            const reading = event.readings.find((r) => r.truckId === p.truckId);
            if (reading) p.after.push(reading);
          }
          while (pending.length && pending[0].after.length >= CONTEXT) {
            done.push(pending.shift());
            console.log(`captured batch ${done.length}/${WANTED}`);
          }
        }

        if (event.type === 'gps_batch' && done.length + pending.length < WANTED) {
          pending.push({
            truckId: event.truckId,
            before: [...(recent.get(event.truckId) ?? [])],
            batch: event.readings,
            after: [],
          });
          console.log(`saw gps_batch for ${event.truckId} (${event.readings.length} readings)`);
        }
      }

      if (done.length >= WANTED) {
        fs.mkdirSync(path.dirname(OUT), { recursive: true });
        fs.writeFileSync(OUT, JSON.stringify(done, null, 2));
        console.log(`\nwrote ${done.length} captured batches to ${OUT}`);
        process.exit(0);
      }
    });
  })
  .on('error', (e) => {
    console.error('cannot reach server:', e.message);
    process.exit(1);
  });

setTimeout(() => {
  console.error(`timed out with only ${done.length} complete captures`);
  process.exit(1);
}, 400_000);
