# AI Usage & Prompts Journal

## Phase 0: Architectural Planning & Design
- **Goal:** Validate and refine the system architecture, component tree, and data pipeline strategy before writing code.
- **Prompt:** "I am designing a real-time fleet management dashboard in Angular using standalone components and Signals. I want to separate concerns into 3 services (FleetApiService, TelemetryService, DispatcherPresenceService) and process incoming SSE telemetry through a pure function pipeline for out-of-order GPS and sensor anomalies. Review this architecture and suggest potential edge cases."
- **Critical Evaluation:** The AI confirmed the 3-service split and suggested adding a sorting buffer for the out-of-order timestamps, which was incorporated into our pipeline design.

## Phase 1: Fleet Overview + SSE + Truck Map
- **Goal:** Render all 12 trucks with live SSE positions on a Leaflet map, with every server data quirk handled before the data reaches the dispatcher.
- **Prompt:** "Real-time truck monitoring client in Angular. Read the existing server to match the code exactly. Build fleet overview + SSE connection + basic truck map with Leaflet. Use a separate SSE service (TelemetryService). Handle: GPS batch readings (don't render 30 markers for one truck), out-of-order GPS timestamps, stuck speed sensor on Truck #7 (999 km/h), fuel sensor glitch (0% during braking), and 503 retry on the fleet endpoint respecting Retry-After."
- **Critical Evaluation:**
  - Accepted the proposed split of transport (`TelemetryService`) from logic (`telemetry-pipeline.ts`). Keeping the quirk rules as pure functions made all six of them directly testable — 36 tests now cover the quirks rather than asserting on rendered DOM.
  - **Rejected** the initial suggestion to read `Retry-After` straight from a cross-origin response. `Retry-After` is not a CORS-safelisted response header, so the browser would have hidden it and the retry would have silently degraded to plain backoff. Solved with a dev-server proxy instead of modifying `server.js`.
  - **Rejected** clamping the stuck speed sensor to the 130 km/h ceiling — a clamped number still reads as a real measurement. Holding the last trusted value plus an explicit fault flag is honest about what is known.
  - Added a two-part guard for the fuel glitch (reject the impossible sample *and* require 3 consecutive trusted readings before alerting); rejecting the sample alone would still have let a sustained glitch raise a false alarm.

### Known fixture artifact: trucks positioned in the sea
About 5 of the 12 trucks render in the Mediterranean. This is **correct client behaviour** — the
simulator, not the client, puts them there:

- `initFleet()` spawns the fleet on a circle of radius `0.02 + random * 0.03` degrees (~1.9–4.7 km)
  around `CITY_CENTER` (32.0853, 34.7818), which sits only ~1.5–2 km east of the Tel Aviv shoreline.
  Every truck on the western arc (`sin(angle) < 0`, i.e. roughly `truck_8`–`truck_12`) lands offshore.
- `simulateTrucks()` only steers back when `distFromCenter > 0.05`, and that boundary is the same
  circle — so it re-contains them into an area that still covers open sea. The simulator has no
  landmass awareness.

**Decision: not corrected — and not correctable.** `server.js` is a fixed given for this exercise and
must not be modified, so the simulator geometry cannot be changed at the source.

It is also not one of the five labelled quirks (`QUIRK 1/2/3/5` + the 503), so it is incidental
simulator noise rather than a data problem the client is expected to handle. Correcting it
client-side was rejected on principle: it would mean moving a marker away from the coordinate the
server actually reported — falsifying position data, and the exact opposite of the rest of the
pipeline's contract. We hold back a bad *speed* reading and label it a fault; silently *relocating a
truck* would feed the dispatcher a position that was never measured.



