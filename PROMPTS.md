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

## Phase 3: Dispatcher Presence over WebSocket

- **Goal:** Register over WS, show who else is on the board and which truck each of them is viewing, and survive the server's delayed "ghost" departures. Route broadcasts on the same socket were added so Phase 2 stops relying on polling.
- **Prompt:** "Dispatcher Presence: register as a dispatcher via WebSocket; show other active dispatchers; show which truck each dispatcher is currently viewing (collaborative cursor); handle ghost presence — if a dispatcher leaves but the event is delayed, the UI shouldn't break when the leave event finally arrives. Verify the actual implementation before making assumptions, and inspect only the files relevant to Phase 3."
- **Critical Evaluation:**
  - Inspecting `server.js:434-499` first changed the design twice, and both findings are recorded below as constraints rather than guesses.
  - Put the raw socket in its own `FleetSocketService` so presence and routes are two independent consumers of one connection. Had `RouteStore` consumed the presence service instead, the two would have been circularly dependent.
  - **Rejected timestamp comparison for ghost detection.** It is the obvious approach and it is wrong here — see the constraint below.
  - Presence is modelled as **soft state with a TTL**, not as a ledger of join/leave events. A leave is a *hint*; silence is the real evidence. This is what makes a never-delivered leave, a duplicate leave, and a leave for an unknown dispatcher all harmless.
  - **A test found a real bug.** `applyViewing` preserved `leaveSeenAt`, so a dispatcher who was ghost-flagged and then demonstrably active again stayed rendered as "leaving" permanently. Fixed: any activity clears a withheld departure.

### Constraint: the server never replays the roster

`broadcastWS` excludes the sender, and nothing sends the existing dispatcher list to a new
connection. Identities are therefore *discovered* — only from `dispatcher_joined` and
`dispatcher_viewing` events that fire after we connect. Anyone who connected earlier stays
anonymous until they act.

`activeDispatchers` on join/leave payloads does carry the true server-side count, so the presence
bar shows `N online` from the server and lists `+M not yet identified` for the gap, rather than
silently under-reporting.

### Constraint: `dispatcher_left` timestamps cannot identify a ghost

20% of departures are delayed 10s (`server.js:478-487`), and the payload is stamped with
`Date.now()` **when the delayed event fires**, not when the socket closed. A dispatcher who
reconnects during those 10s therefore has a join that is *older* than the stale leave — so
"ignore leaves older than the last join" fails on exactly the case it is meant to catch. The
payload carries no session id either, so the two sessions are indistinguishable.

Resolution: a leave arriving less than `GHOST_LEAVE_DELAY_MS` after that dispatcher's session
began is withheld, not applied. It is recorded as a pending departure and resolved by whichever
comes first — further activity (cancels it) or continued silence (confirms it). The count of
withheld leaves is shown in the presence bar.

### APIs / models discovered

- `register_dispatcher` → server replies `registered` to the sender only; the `dispatcher_joined`
  broadcast goes to everyone *else*. We never see our own events, so local state is authoritative
  for our own presence.
- `dispatcher_viewing.dispatcherId` is read from a connection closure and is **null** if a client
  sends `viewing_truck` before registering. Guarded.
- `ping` → `pong` exists and is used as the heartbeat.
- Route broadcasts (`route_assigned`, `route_updated`, `route_reassigned`) carry the **full route
  object**, so the store merges them directly instead of re-fetching. `fleet_reset` clears routes.

### Files changed

- New: `models/presence.model.ts`, `services/fleet-socket.service.ts`,
  `services/dispatcher-presence.service.ts`, `components/presence-bar/*`,
  `services/dispatcher-presence.service.spec.ts` (23 tests, 9 of them ghost cases).
- Modified: `route.store.ts` (WS route events; fallback poll relaxed 10s → 30s),
  `dashboard.component.*` (presence bar, `viewing_truck` on selection),
  `truck-list.component.*` (viewer avatars), `route-card.component.*` (`live` flag on remote change).
- `proxy.conf.json` already forwarded `/ws` with `ws: true` from Phase 1; no change needed.

### Phase 3a: rework after two-tab testing

Two-tab testing exposed two defects in the first presence implementation: headcounts disagreed
between tabs, a tab returning from the background wiped its roster, and ghost handling relied on a
hard 10s timer copied from the server's internal delay.

**Blocking constraint:** `request_roster` cannot be added. `server.js` handles only
`register_dispatcher`, `ping` and `viewing_truck`, and unknown message types fall through its
handler silently — an unsupported request would be sent and never answered. Likewise no session
field can be added to `dispatcher_left`. Both mechanisms were therefore built peer-to-peer on the
one primitive the server does relay to everyone, `viewing_truck` → `dispatcher_viewing`.

- **Presence beacon.** Every client re-broadcasts its current view every 5s. Presence is now proven
  by repeated positive evidence instead of inferred from join/leave bookkeeping. Headcount is
  derived from beacons (`activeCount`), so tabs converge on the same number.
- **Hello / hello-back.** Seeing an unfamiliar dispatcher triggers an immediate beacon, throttled to
  750ms to prevent ping-pong. A newcomer and everyone already present learn about each other within
  one round trip, in any connection order — this is the roster sync the server cannot provide.
- **Session id.** `register_dispatcher.name` is packed as `label#session` and echoed back in
  `dispatcher_joined.name`, giving a real per-page-load discriminator. A changed token means a
  restart, so the peer's session is reset rather than merged with stale state.
- **Ghost handling is no longer timer-based.** `dispatcher_left` downgrades a dispatcher to
  *unconfirmed*; the next beacon restores them. Removal requires silence, not a countdown tuned to
  the server's implementation. (The overrule is counted internally for tests, but not shown in the
  UI — a dispatcher has no use for it.)
- **Reconnect no longer clears the roster** — that was the "information reset". Entries are kept and
  re-verified by the next beacon round.
- **Suspension detection.** A sweep arriving more than 4 intervals late means our own timers were
  frozen (background tab, sleeping machine), so the silence says nothing about the peers. The
  sweeper re-syncs instead of evicting. `visibilitychange`, `focus` and `online` also force a resync.

**Two more bugs caught by tests during this rework:** the ghost counter never incremented (the
beacon cleared the flag before the sweeper could observe it — now counted at the moment it is
overruled), and the first suspension test was itself wrong, advancing timers tick-by-tick rather
than jumping the clock, which is not what a frozen tab does.

Presence spec: 27 tests. Suite total: 95.

### Phase 3b: isSelf bug — two tabs shared one identity

Two-tab testing showed a tab treating the dispatcher who joined after it as itself.

Root cause was not the comparison but the **identity**: `DispatcherIdentityService` persisted the
dispatcher id in `localStorage`, which is shared across every tab of a browser profile. Both tabs
therefore held the *same* id, `isPeer()` correctly filtered it as self, and the server's
`dispatchers` map kept one entry for both connections.

Fix: store the id in `sessionStorage`, which is per tab. A tab is a dispatcher. Reloads still keep
the id, so route attribution (`assignedBy` / `lastModifiedBy`) is unaffected. Added
`dispatcher-identity.service.spec.ts` (4 tests) pinning per-tab storage, reload stability, and the
self/other comparison. Suite total: 99.

### For the next phase

- **Truck alerts are unhandled.** `POST /api/fleet/:truckId/alert` and the `truck_alert` broadcast
  exist and nothing consumes them.
- **`GET /api/telemetry/history/:truckId`** is still unused — the natural data source for a truck
  detail panel with charts.
- Presence names are dispatcher ids; `register_dispatcher` accepts a `name` the UI never collects.
- Reassign still has no `If-Match` (carried over from Phase 2).

## Phase 4: Vehicle Detail Panel

- **Goal:** Click a truck and see its telemetry in depth — speed, fuel, engine temp and mileage as
  live gauges and charts — alongside its assigned route, with a channel to send that truck an alert.
- **Demands:**
  1. Click a truck to see detailed telemetry: speed, fuel, engine temp, mileage
  2. Show speed/fuel/temp as live-updating charts or gauges
  3. Send alerts to specific trucks
  4. Show assigned route detail
- **Prompt:** "We are now in phase 4. Read only PROMPTS.md and server.js first. Vehicle Detail
  Panel: click a truck to see detailed telemetry (speed, fuel, engine temp, mileage); show
  speed/fuel/temp as live-updating charts or gauges; send alerts to specific trucks; show assigned
  route detail. Can you do this, or do you need more?" Followed by: "explain in your own words what
  you think is the main problem you found in server.js and how you plan to approach the solution
  without breaking what works", then approval to proceed with hand-rolled SVG for the graphs.
- **Critical Evaluation:**
  - The AI was stopped before writing any code and made to state the core problem first. This was
    the right order: the problem it found reframed the whole phase (below), and the plan that came
    out of it is not the plan it would have written from the demand list alone.
  - **Rejected a charting library.** Chart.js and ngx-charts were both offered; hand-rolled SVG was
    chosen. The surface is three sparklines and three dials, and keeping it as pure functions means
    the scaling, the gap handling and the held-value styling are unit-testable instead of hidden
    inside a library's canvas. 41 tests now cover geometry and buffering that a library would have
    made untestable.
  - **A wrong assumption was caught before it shipped.** The AI first assumed `GET /api/fleet/:id`
    was a quirk risk. It is the opposite: the endpoint returns the simulator's *internal* state, so
    it never carries the injected 999 km/h or the fuel-0 — those exist only in `sendTelemetrySSE`.
    That makes it clean for `mileage` but *wrong* for live metrics, because reading speed from there
    would show a different number than the truck list two panels away. It is now a mileage-only
    fetch, with the reason recorded on the `TruckDetail` model.
  - **A test caught a wrong test, not wrong code.** The first version of the held-value assertion
    expected solid segments in a 3-point series with one held point in the middle. Every segment
    touches that point, so there are none. The behaviour was right — a transition *into* or *out of*
    a sensor fault was not measured either — and the rule is now pinned by its own test.
  - **`@angular/forms` was pulled in for one text input and removed again.** It cost 38 kB and the
    rest of the app, including the larger create-route form, uses plain event bindings. The alert
    composer now matches.
  - The detail panel is behind `@defer`, so the charts, gauges and alert composer stay out of the
    initial bundle until a truck is actually clicked.

### The main problem: the server has no memory, and Phase 4 asks us to draw the past

Nothing stores telemetry. `sendTelemetrySSE` computes readings on the fly and writes them to the
socket; `simulateTrucks` mutates trucks in place. There is no buffer, no log, no array of samples
anywhere in the process.

So `GET /api/telemetry/history/:truckId` is **not a history endpoint — it is a history-shaped
generator**. It loops `i` from `limit` down to 1 and invents each point from the truck's *current*
values: `speed ± 20` random, `fuel + i*0.02`, location scattered by up to `±0.001 * i` degrees
(±3 km at `i = 60`). Call it twice and you get two different pasts for the same truck. The only
thing it honestly encodes is fuel decreasing toward now.

This is an absence, not a bug, so it cannot be routed around — only designed for:

- **The client owns the history.** A bounded per-truck ring buffer (150 samples) fed by the live
  stream is the only real record that will ever exist.
- **The endpoint is a one-time cosmetic seed** so a freshly opened chart is not blank. It is never
  re-fetched. Re-fetching would rewrite the past *under the dispatcher*, which is worse than an
  empty chart.
- **Seed points are prepend-only and drawn dashed.** They may fill in before the oldest real
  measurement, never displace one, and they are visibly labelled as synthetic with a count
  (`N measured · M backfilled`) rather than blended into the line.

### What Phase 1 already solved, and how not to undo it

The pipeline is the thing worth protecting, and two of its guarantees come for free here — but only
if the samples are keyed correctly.

`TruckTelemetry.lastReadingAt` only ever moves forward (the out-of-order gate in `applyReading`),
and `applyBatch` has already collapsed a 10–30 fix GPS burst into a single fix. **Sampling the chart
on `lastReadingAt` inherits both fixes; sampling on a wall-clock timer would throw both away** —
quirk 5 would replot backdated frames as if they had just happened, and quirk 1 would spike the
chart with 30 points for one truck.

The third guarantee had to be carried forward deliberately rather than inherited. Feeding the chart
from the raw SSE stream would re-import the quirks the pipeline exists to catch: truck_7 would spike
to 999 km/h on the graph while the truck list beside it shows the held value. So the panel consumes
the *sanitized* state — and records both the held value and the fact that it was held, so the chart
can plot the trusted number while marking that span as not-measured. One number for a truck's speed
everywhere on screen.

The remaining risk was the **seam** where backfill meets live: the seed is stamped
`Date.now() - i*2000` at request time while live readings keep arriving during the fetch, and quirk
5 backdates ~10% of readings by 3–8s, so the two sets overlap. `mergeSeed` resolves it in one
direction only — live always wins.

### Known server gaps carried into Phase 4

- **Mileage is frozen.** `simulateTrucks` updates speed, location, fuel, temp and `lastUpdate` —
  never `mileage`. It is set once in `initFleet()` and never incremented for the server's lifetime.
  It is also absent from `GET /api/fleet`, so it needs its own per-truck fetch. Rendered as a
  labelled odometer *snapshot*, not as a live counter, because a live counter would be a lie.
- **Alerts are fire-and-forget.** The handler builds the alert, broadcasts it and returns it. There
  is no collection, no `GET`, no replay. The log is therefore session-local — lost on reload,
  invisible to a tab that connects later — and the UI says so instead of implying durability.
- **`acknowledged` is a dead field.** Hard-coded `false`, with no endpoint that can ever flip it.
  There is deliberately no acknowledge control; it would be decoration.
- **`truck_alert` is not sender-excluded.** Unlike every dispatcher event, `broadcastWS` is called
  with no `excludeWs` (`server.js:379`), so we receive our own alerts. The 201 response and the
  broadcast are the same alert and both go through one idempotent `record()` keyed on `alert.id`.
- **The alert endpoint validates nothing.** `severity` is free text and `X-Dispatcher-Id` is not
  required here (no 401, unlike the route endpoints), so `sentBy` can come back `undefined`. The
  info/warning/critical vocabulary is the client's, and an unattributed alert says
  *"not reported by server"* rather than inventing an actor — the same rule as the Phase 2 409s.
- Reassign still has no `If-Match` (carried over from Phase 2, unchanged).

### Files changed

- New pure modules: `services/sparkline.ts` (scales, path geometry, gauge arcs),
  `services/telemetry-history.ts` (sampling, bounded buffer, seed merge).
- New services: `services/vehicle-detail.store.ts`, `services/alert.service.ts`,
  `services/alert-api.service.ts`.
- New components: `components/vehicle-detail/*`, `components/sparkline/*`,
  `components/gauge/*`, `components/alert-panel/*`.
- New models: `models/alert.model.ts`; `TruckDetail` added to `truck.model.ts`;
  `HistoryPoint`/`HistoryResponse` added to `telemetry.model.ts`;
  `presence.model.ts` now reuses `TruckAlert` instead of redeclaring it inline.
- Modified: `fleet-api.service.ts` (`loadTruck`, `loadHistory` — neither retried, as only
  `/api/fleet` has the 503 quirk), `dashboard.component.*` (selection moved into the store,
  deferred detail column, three-column layout with two breakpoints).
- Selection moved from `DashboardComponent` to `VehicleDetailStore` so the map, roster, panel and
  presence beacon read one value. `setViewing` is announced from the store: the panel's own close
  button is a third way to change selection and would otherwise have left other dispatchers seeing
  us on a truck we had left.

### Build passes. Suite is **140 tests across 9 files**, up from 99: `sparkline.spec.ts` (23) and

`telemetry-history.spec.ts` (18). No existing test was changed.

Still outstanding:

- **No specs for `AlertService` or `VehicleDetailStore`.** The dedupe-on-echo path, the
  seed-once-per-truck rule and the `fleet_reset` clear are all asserted only by reading the code.
  These are the two highest-value specs left and they are exactly the kind of thing that found real
  bugs in Phase 3.
- **The app has never been run.** Everything so far is compile-and-unit-test verified only; no
  gauge, chart, drawer layout or alert round-trip has been seen on screen.
- **Bundle is 3.17 kB over the 500 kB warning budget** (503.17 kB; baseline was 490.06 kB). Not an
  error, and `@defer` already recovered 25 kB of it. `vehicle-detail.component.css` is over the 4 kB
  per-component style budget; `dashboard.component.css` was already over that budget before Phase 4.

### Phase 5 : verifying required test coverage

* **Prompt:** "Ensure the tests in this list exist and run: GPS batch processing logic; out-of-order
  timestamp handling; fuel sensor anomaly detection (distinguish real 0% from glitch); speed sensor
  anomaly (999 km/h holding); optimistic locking / conflict resolution flow; dispatcher presence
  (including ghost handling). Minimum 8 meaningful test cases. Write me which cases you have."
* **What it did:** Mapped the existing suite against the six required areas, then ran it with
  per-category output rather than reporting only the total, so each area's pass/fail is verifiable
  on its own.
* **Result — all six areas exist and pass (140/140 tests, 9 files):**
  1. GPS batch processing — 27 tests (collapses a 30-reading batch to one position, always the
     newest fix regardless of arrival order, never regresses truck position in time).
  2. Out-of-order timestamps — 4 tests.
  3. Fuel sensor anomaly detection — holds the last trusted level instead of showing a false 0%,
     rejects a physically impossible drop, still raises a genuine low-fuel alert after 3 consecutive
     trusted low readings.
  4. Speed sensor anomaly (999 km/h) — 6 tests, including that position and fuel from the same
     reading are still applied even while speed is held.
  5. Optimistic locking / conflict resolution — 10 tests, including that no actor is invented for
     the two 409 response types that name nobody.
  6. Dispatcher presence — 27 tests (7 ghost-specific: beacon-after-leave recovery, no false removal
     when a reconnect beats a delayed leave, duplicate/unknown leave events are no-ops).
* **Note:** This confirms coverage of the assignment's required test categories specifically; it
  does not change the outstanding items already listed above (`AlertService`/`VehicleDetailStore`
  specs, the app never having been run visually, and the bundle size overa
