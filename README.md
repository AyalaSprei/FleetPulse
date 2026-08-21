## Setup instructions

Server — run:

Npm i

Node server.js

Client — cd client - run:

Npm i

Npm start

## Architecture overview — how data flows from SSE/WS through your code to the UI

**Server (SSE / WS / REST)** — The single data source: SSE streams live telemetry, WebSocket carries presence/routes/alerts, REST handles one-off reads and writes.

**Transport services** — Own the connection only, no logic. E.g. TelemetryService manages the SSE connection; FleetSocketService manages the single shared WebSocket.

**Pure pipeline modules** — Stateless functions that sanitize raw data. E.g. telemetry-pipeline.ts accepts, discards, or merges each incoming GPS/sensor reading before it moves on.

**Signal stores** — Hold current state and expose it via Angular Signals. E.g. RouteStore holds the live route list; VehicleDetailStore holds the currently selected truck.

**Components** — Pure view layer, reading from stores. E.g. truck-list.component renders from RouteStore/TelemetryService; vehicle-detail.component renders charts from VehicleDetailStore.

## Key technical decisions and trade-offs

**Ghost detection:** Timer-based detection was rejected after failing on delayed leave events; replaced with a heartbeat-based soft-state model where continued silence, not a timer, confirms a departure.

**Roster sync:** Since the server never replays the existing dispatcher list to a new connection, roster discovery was implemented peer-to-peer (hello/hello-back beacons) instead of requiring a server change.

**Audit log:** A dedicated WebSocket channel for change events was rejected in favor of deriving the audit line from fields already present on the route object, avoiding a real-time channel for a read-only display.

**Conflicts:** The first version applied the incoming change silently with only a toast message and no player name reporting; this change was deemed unsafe enough, and was therefore modified to ask the launcher to explicitly choose between the conflicting versions instead of automatically applying, with the player name now taken from the new data - the only place that holds the information.

## How you handle multi-dispatcher conflicts

- Routes use **optimistic locking**: every write includes an `If-Match` header with the route's version; a stale write is rejected with `409`.
- On conflict, the UI **does not auto-apply the incoming change**. It re-reads the current server state and prompts the dispatcher to explicitly choose between the conflicting versions, rather than silently overwriting.
- A per-route audit line (who created/modified/reassigned it, and when) is shown, derived from fields already on the route object.

## Known issues or limitations

- **Audit history is partial by design** — each field only remembers the most recent actor, so a route can name at most a few editors regardless of how many times it changed.
- **Mileage is a static snapshot, not live** — the server never updates it after truck creation, so it's shown as a labeled snapshot rather than a live counter.
- **Alerts are session-local** — there's no persistence or replay on the server, so alerts are lost on reload and invisible to a dispatcher who connects later.
- **Presence names are dispatcher IDs**, not display names — the server doesn't collect a name field.
- **Map height is coupled to the side panel's content length.**

## What you'd improve with more time

**Search/filter** — the truck and route lists have no search or filter; as the fleet grows past a handful of trucks, a flat list stops being usable.

**General UI polish** — beyond the above, the interface would benefit from a broader visual pass (spacing, hierarchy, responsiveness) rather than the current focused, functionality-first styling.
