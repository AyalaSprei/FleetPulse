import { Injectable } from '@angular/core';

const STORAGE_KEY = 'fleetpulse.dispatcherId';

/**
 * sessionStorage, NOT localStorage — this is per browser *tab*.
 *
 * localStorage is shared across every tab of a profile, so two dispatcher tabs
 * would receive the same id, each would filter the other out as itself, and the
 * server's `dispatchers` map would hold one entry for both. A tab is a
 * dispatcher; sessionStorage still survives a reload, so route attribution
 * (`assignedBy` / `lastModifiedBy`) stays stable.
 */
const storage = (): Storage => sessionStorage;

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

  /**
   * `dispatcher_a1b2c3d4` → `a1b2c3d4`. Viewer-independent: it reads the same to
   * everyone, so this is the form that may be put on the wire.
   */
  short(actor: string | null | undefined): string {
    if (!actor) return 'unknown';
    return actor.replace(/^dispatcher_/, '');
  }

  /**
   * Short form, except that *you* are called "you".
   *
   * Display only — the answer depends on who is asking. Sending this to another
   * client makes them render our perspective as if it were theirs; every peer
   * would show up as "you". Use `short()` for anything that leaves this tab.
   */
  label(actor: string | null | undefined): string {
    if (!actor) return 'unknown';
    return this.isMe(actor) ? 'you' : this.short(actor);
  }

  private restoreOrCreate(): string {
    try {
      const stored = storage().getItem(STORAGE_KEY);
      if (stored) return stored;

      const created = `dispatcher_${crypto.randomUUID().slice(0, 8)}`;
      storage().setItem(STORAGE_KEY, created);
      return created;
    } catch {
      // Private mode / storage disabled — fall back to a session-only identity.
      return `dispatcher_${Math.floor(Math.random() * 1e8).toString(16)}`;
    }
  }
}
