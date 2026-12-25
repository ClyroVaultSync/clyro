import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClickGuard } from './clickGuard';

let report: (isVisible: boolean) => void;
let guard: ClickGuard;
let module: typeof import('./clickGuard');

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: (entries: object[]) => void) {
        report = (isVisible) => callback([{ isVisible, isIntersecting: true }]);
      }
      observe() {}
      disconnect() {}
    }
  );
  module = await import('./clickGuard');
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const element = (width: number, currentCSSZoom = 1) =>
  ({ getBoundingClientRect: () => ({ width }), currentCSSZoom }) as unknown as Element;
const click = (isTrusted = true) => guard.allows({ isTrusted } as Event);
const wait = (ms: number) => vi.advanceTimersByTime(ms);

beforeEach(() => {
  guard = new module.ClickGuard();
  guard.watch(element(240));
});

describe('ClickGuard', () => {
  it('allows a click once the UI has been in plain sight for a moment', () => {
    expect(click()).toBe(false);
    report(true);
    wait(300);
    expect(click()).toBe(true);
    expect(click(false)).toBe(false);
  });

  it('refuses while covered, and for a moment after', () => {
    report(true);
    wait(300);
    report(false);
    expect(click()).toBe(false);
    report(true);
    wait(200);
    expect(click()).toBe(false);
  });

  it('never allows one of a burst of quick clicks', () => {
    report(true);
    for (let i = 0; i < 30; i++) {
      expect(click()).toBe(false);
      wait(160);
    }
  });

  it('allows the next try of someone who clicked a little too early', () => {
    report(true);
    wait(200);
    expect(click()).toBe(false);
    wait(300);
    expect(click()).toBe(true);
  });

  it('is not held up by clicks a script makes', () => {
    report(true);
    wait(200);
    click(false);
    wait(100);
    expect(click()).toBe(true);
  });

  it('refuses a UI drawn too small to read', () => {
    guard.watch(element(240 * 0.02, 0.02));
    report(true);
    wait(300);
    expect(click()).toBe(false);
  });
});

describe('isReadable', () => {
  it('allows ordinary page zoom and narrow windows, not a dot', () => {
    expect(module.isReadable(240, 1)).toBe(true);
    expect(module.isReadable(192, 0.8)).toBe(true);
    expect(module.isReadable(120, 0.5)).toBe(true);
    expect(module.isReadable(99, 1)).toBe(false);
    expect(module.isReadable(160, 0.4)).toBe(false);
  });
});
