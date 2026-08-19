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

## Phase 2: Route Management, Optimistic Locking & Conflicts
- **Goal:** Let dispatchers create, advance, and reassign routes safely while several of them work the same fleet — detect collisions instead of silently overwriting, and show who caused them.
- **Prompt:** "We are moving to phase 2, complete this list of demands: create new routes with truck assignment; update route status (assigned → in-progress → completed / cancelled); handle 409 conflicts gracefully — show the dispatcher WHO made the conflicting change; implement optimistic locking via If-Match header with route version; reassign routes between trucks; show route history / audit log."
- **Critical Evaluation:**
  - **Rejected the AI's first plan for the audit log.** It proposed opening a WebSocket to collect `route_assigned` / `route_updated` / `route_reassigned` broadcasts. Before accepting that, we asked it to inspect what the Route object already carries — it found `assignedBy`/`assignedAt`, `lastModifiedBy`/`lastModifiedAt`, `reassignedBy`/`reassignedAt` and `_version`. The audit line is now derived from those fields alone, so a whole real-time channel was avoided for a read-only display.
  - The AI also proposed a standalone design document for the audit log; **rejected as over-engineering** for what is three lines on a card.
  - Inspection of `server.js` revealed **three different 409 bodies**, and only two of them name an actor — the mid-processing conflict (line 283) returns just `{ error, currentVersion }`. We chose to render *"not reported by server"* for those rather than let the UI imply attribution it does not have. There is a test asserting no actor is invented.
  - Noted that the server validates `If-Match` **twice** (before and after its artificial 200–800ms delay) to narrow a check-then-act race. Only safe because Node is single-threaded; a real database would do this atomically as `UPDATE ... WHERE version = ?`.
  - Decided the store must **re-read the server state before rendering a conflict**, so the dispatcher resolves against the winning version rather than the stale one their write was rejected against.
  - Status transitions are enforced client-side (`NEXT_ROUTE_STATUSES`) because the server accepts any status string it is given.

### Known server gaps carried into Phase 2
- **Reassign is not version-guarded.** `PUT /api/routes/:id/reassign` never reads `If-Match`; it only checks that the target truck is free and not in maintenance. Reassign is therefore last-write-wins. Not fixable client-side without modifying `server.js`.
- **Audit history is inherently partial.** Each `*By` field holds only the most recent actor, so a route can name at most three people no matter how many times it changed. The card compares that against `_version - 1` and states how many earlier changes exist with no recorded editor, rather than presenting an incomplete timeline as complete.
- **A failed `If-Match` returns 409, not 412.** RFC 9110 specifies 412 Precondition Failed. The client accepts 409 because that is what this server sends.



