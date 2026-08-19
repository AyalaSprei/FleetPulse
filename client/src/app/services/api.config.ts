import { InjectionToken } from '@angular/core';

/**
 * Empty means "same origin", which is what `proxy.conf.json` gives us: the dev
 * server forwards /api and /ws to the FleetPulse server on port 3000.
 *
 * Going through the proxy is not just convenience. `Retry-After` is not a
 * CORS-safelisted response header, so on a cross-origin call the browser would
 * hide it from JS and the 503 retry logic could not honour the server's delay.
 * Set this to 'http://localhost:3000' only if you bypass the proxy and accept
 * falling back to client-side backoff.
 */
export const DEFAULT_API_BASE_URL = '';

/**
 * Injected rather than imported so tests and future environments can point the
 * client at a different server without touching the services.
 */
export const API_BASE_URL = new InjectionToken<string>('API_BASE_URL', {
  providedIn: 'root',
  factory: () => DEFAULT_API_BASE_URL,
});
