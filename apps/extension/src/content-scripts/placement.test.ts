import { describe, it, expect } from 'vitest';
import {
  COUNT_HEIGHT,
  fullListHeight,
  moveHighlight,
  placeDropdown,
  ROW_HEIGHT,
  scrollingListHeight,
  scrollToRow,
} from './placement';

const viewport = { width: 1000, height: 800 };
const LONG = fullListHeight(30);

function fieldAt(top: number, left = 100, width = 300) {
  return { top, bottom: top + 40, left, width };
}

describe('placeDropdown', () => {
  it('sits right under the field, as wide as it', () => {
    expect(placeDropdown(fieldAt(100), viewport, LONG)).toEqual({
      top: 144, left: 100, width: 300, height: 320, above: false,
    });
  });

  it('shrinks to the room left on the screen', () => {
    const short = { width: 1000, height: 400 };
    const box = placeDropdown(fieldAt(150), short, LONG);
    expect(box).toMatchObject({ top: 194, height: 198, above: false });
    expect(box.top + box.height).toBeLessThanOrEqual(short.height - 8);
  });

  it('flips above the field near the bottom of the screen, ending right over it', () => {
    const box = placeDropdown(fieldAt(700), viewport, LONG);
    expect(box).toMatchObject({ above: true, height: 320 });
    expect(box.top + box.height).toBe(696);
  });

  it('stays below when a short list fits there', () => {
    expect(placeDropdown(fieldAt(600), viewport, fullListHeight(2)).above).toBe(false);
    expect(placeDropdown(fieldAt(600), viewport, LONG).above).toBe(true);
  });

  it('stays on the screen at both sides', () => {
    expect(placeDropdown(fieldAt(100, -50), viewport, LONG).left).toBe(8);
    const right = placeDropdown(fieldAt(100, 950, 40), viewport, LONG);
    expect(right.left + right.width).toBe(992);
  });

  it('keeps to a readable width, and to a narrow screen', () => {
    expect(placeDropdown(fieldAt(100, 0, 60), viewport, LONG).width).toBe(240);
    expect(placeDropdown(fieldAt(100, 0, 900), viewport, LONG).width).toBe(360);
    expect(placeDropdown(fieldAt(100, 0, 300), { width: 200, height: 800 }, LONG)).toMatchObject({ left: 8, width: 184 });
  });

  it('leaves its field uncovered in a small window', () => {
    const small = { width: 260, height: 200 };
    const box = placeDropdown({ top: 74, bottom: 95, left: 8, width: 160 }, small, LONG);
    expect(box.top).toBeGreaterThanOrEqual(95);
    expect(box.top + box.height).toBeLessThanOrEqual(small.height);
  });

  it('never leaves the screen, even when there is hardly any room', () => {
    const tiny = { width: 400, height: 150 };
    const box = placeDropdown(fieldAt(60), tiny, LONG);
    expect(box.top).toBeGreaterThanOrEqual(8);
    expect(box.top + box.height).toBeLessThanOrEqual(142);
  });
});

describe('scrollingListHeight', () => {
  it('leaves a list that fits alone', () => {
    expect(scrollingListHeight(1, 320)).toBeNull();
    expect(scrollingListHeight(5, 320)).toBeNull();
  });

  it('cuts a long list halfway through a row, within the space there is', () => {
    for (const boxHeight of [320, 280, 200, 150]) {
      const height = scrollingListHeight(30, boxHeight);
      expect(height).not.toBeNull();
      expect(height! % ROW_HEIGHT).toBe(ROW_HEIGHT / 2);
      expect(height! + COUNT_HEIGHT + 2).toBeLessThanOrEqual(boxHeight);
    }
  });
});

describe('scrollToRow', () => {
  it('moves only as far as needed', () => {
    expect(scrollToRow(0, 0, 261)).toBe(0);
    expect(scrollToRow(4, 0, 261)).toBe(5 * ROW_HEIGHT - 261);
    expect(scrollToRow(2, 10, 261)).toBe(10);
    expect(scrollToRow(2, 500, 261)).toBe(2 * ROW_HEIGHT);
  });
});

describe('moveHighlight', () => {
  it('starts at either end and wraps around', () => {
    expect(moveHighlight(-1, 1, 3)).toBe(0);
    expect(moveHighlight(-1, -1, 3)).toBe(2);
    expect(moveHighlight(2, 1, 3)).toBe(0);
    expect(moveHighlight(0, -1, 3)).toBe(2);
  });
});
