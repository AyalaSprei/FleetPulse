import { TestBed } from '@angular/core/testing';
import { DispatcherIdentityService } from './dispatcher-identity.service';

describe('DispatcherIdentityService', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    TestBed.configureTestingModule({});
  });

  it('keeps the same id across reloads of the same tab', () => {
    const first = TestBed.inject(DispatcherIdentityService).id;

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({});
    const second = TestBed.inject(DispatcherIdentityService).id;

    expect(second).toBe(first);
  });

  it('stores the id per tab, not per browser profile', () => {
    // localStorage is shared between tabs; using it gave two dispatcher tabs the
    // same id, so each filtered the other out as itself.
    const service = TestBed.inject(DispatcherIdentityService);

    expect(sessionStorage.getItem('fleetpulse.dispatcherId')).toBe(service.id);
    expect(localStorage.getItem('fleetpulse.dispatcherId')).toBeNull();
  });

  it('recognises only its own id as self', () => {
    const service = TestBed.inject(DispatcherIdentityService);

    expect(service.isMe(service.id)).toBe(true);
    expect(service.isMe('dispatcher_someoneelse')).toBe(false);
    expect(service.isMe(null)).toBe(false);
    expect(service.isMe('')).toBe(false);
  });

  it('labels self as "you" and others by their short id', () => {
    const service = TestBed.inject(DispatcherIdentityService);

    expect(service.label(service.id)).toBe('you');
    expect(service.label('dispatcher_abc123')).toBe('abc123');
    expect(service.label(null)).toBe('unknown');
  });
});
