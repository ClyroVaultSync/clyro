/** Where the dropdown goes and how much of a long list it shows. Sizes are in CSS pixels. */

/** Fixed by overlayStyles.ts, so the dropdown can be placed before it is drawn. */
export const ROW_HEIGHT = 58;
export const COUNT_HEIGHT = 29;
export const NOTICE_HEIGHT = 80;

const FIELD_GAP = 4;
const EDGE_GAP = 8;
const BORDERS = 2;
const MIN_WIDTH = 240;
const MAX_WIDTH = 360;
/** One row and the count under it. */
const MIN_HEIGHT = ROW_HEIGHT + COUNT_HEIGHT + BORDERS;
const MAX_HEIGHT = 320;

export interface FieldRect {
  top: number;
  bottom: number;
  left: number;
  width: number;
}

export interface Viewport {
  width: number;
  height: number;
}

/** The space the dropdown may use. It sits against the edge nearest its field. */
export interface DropdownBox {
  top: number;
  left: number;
  width: number;
  height: number;
  above: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

/** Below the field, or above it when the content doesn't fit below and there's more room above. */
export function placeDropdown(field: FieldRect, viewport: Viewport, contentHeight: number): DropdownBox {
  const roomBelow = viewport.height - field.bottom - FIELD_GAP - EDGE_GAP;
  const roomAbove = field.top - FIELD_GAP - EDGE_GAP;
  const above = roomBelow < Math.min(contentHeight, MAX_HEIGHT) && roomAbove > roomBelow;

  const height = clamp(above ? roomAbove : roomBelow, MIN_HEIGHT, MAX_HEIGHT);
  const width = Math.min(clamp(field.width, MIN_WIDTH, MAX_WIDTH), viewport.width - 2 * EDGE_GAP);
  const top = above ? field.top - FIELD_GAP - height : field.bottom + FIELD_GAP;
  return {
    top: Math.round(clamp(top, EDGE_GAP, Math.max(EDGE_GAP, viewport.height - EDGE_GAP - height))),
    left: Math.round(clamp(field.left, EDGE_GAP, Math.max(EDGE_GAP, viewport.width - EDGE_GAP - width))),
    width,
    height,
    above,
  };
}

/** The height a list of logins would take in full, borders included. */
export function fullListHeight(count: number): number {
  return count * ROW_HEIGHT + BORDERS;
}

/**
 * How tall the scrolling part of a list is, or null when every row fits. A long
 * list ends halfway through a row, so it's plain that there is more below.
 */
export function scrollingListHeight(count: number, boxHeight: number): number | null {
  if (fullListHeight(count) <= boxHeight) return null;
  const available = boxHeight - BORDERS - COUNT_HEIGHT;
  const wholeRows = Math.max(1, Math.floor(available / ROW_HEIGHT - 0.5));
  return Math.min((wholeRows + 0.5) * ROW_HEIGHT, available);
}

/** The scroll position that brings a row fully into view, moving no further than needed. */
export function scrollToRow(index: number, scrollTop: number, visibleHeight: number): number {
  const rowTop = index * ROW_HEIGHT;
  if (rowTop < scrollTop) return rowTop;
  return Math.max(scrollTop, rowTop + ROW_HEIGHT - visibleHeight);
}

/** The highlighted row after an arrow key, wrapping around at both ends. -1 means none is. */
export function moveHighlight(index: number, step: 1 | -1, count: number): number {
  if (index === -1) return step === 1 ? 0 : count - 1;
  return (index + step + count) % count;
}
