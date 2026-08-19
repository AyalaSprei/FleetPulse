import { Injectable } from '@angular/core';

const STORAGE_KEY = 'fleetpulse.dispatcherId';

/**
 * This browser's dispatcher identity. Every write endpoint requires an
 * `X-Dispatcher-Id` header (401 without it), and the server echoes it back as
 * `assignedBy` / `lastModifiedBy`, which is how the audit line on a route card
 * knows who did what.
 *
 * Persisted so a reload keeps the same identity — otherwise your own earlier
 * edits would show up as a different dispatcher.
 */
@Injectable({ providedIn: 'root' })
export class DispatcherIdentityService {
  readonly id: string = this.restoreOrCreate();

  /** True when the given actor is this browser — used to say "you" in the UI. */
  isMe(actor: string | null | undefined): boolean {
    return !!actor && actor === this.id;
  }

  /** `dispatcher_a1b2c3d4` → `a1b2c3d4` for compact display. */
  label(actor: string | null | undefined): string {
    if (!actor) return 'unknown';
    return this.isMe(actor) ? 'you' : actor.replace(/^dispatcher_/, '');
  }

  private restoreOrCreate(): string {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) return stored;

      const created = `dispatcher_${crypto.randomUUID().slice(0, 8)}`;
      localStorage.setItem(STORAGE_KEY, created);
      return created;
    } catch {
      // Private mode / storage disabled — fall back to a session-only identity.
      return `dispatcher_${Math.floor(Math.random() * 1e8).toString(16)}`;
    }
  }
}
