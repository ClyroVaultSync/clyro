import { getUiState, subscribeToUi } from './uiStore';
import { UI_CSS } from './overlayStyles';

/**
 * The element on the page that holds Clyro's UI. It is only there while there is
 * something to show. Its shadow root is closed, so the page can't read the login
 * names inside it, and it is a popover, which draws it above everything else
 * whatever the page's z-index and transforms.
 */

/** Things a click outside would close, or that make the rest of the page inert while open. */
const DIALOGS = 'dialog, [popover], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

/** Events the page has no business seeing: its dialogs would take them for a click or key press elsewhere. */
const PRIVATE_EVENTS = [
  'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu',
  'touchstart', 'touchmove', 'touchend', 'keydown', 'keyup', 'keypress', 'focusin', 'focusout',
];

const UPKEEP_MS = 250;

let host: HTMLElement | null = null;
let shadow: ShadowRoot | null = null;
/** The field the UI was last opened for. */
let field: HTMLElement | null = null;

function createHost(render: (container: HTMLElement) => void): void {
  host = document.createElement('div');
  host.id = 'clyro-autofill-host';
  shadow = host.attachShadow({ mode: 'closed' });
  // A page's content security policy may refuse a <style> element, but not this.
  const styles = new CSSStyleSheet();
  styles.replaceSync(UI_CSS);
  shadow.adoptedStyleSheets = [styles];

  for (const type of PRIVATE_EVENTS) shadow.addEventListener(type, (event) => event.stopPropagation());
  // Keeps the focus, and with it the dropdown, on the page's field while Clyro's UI is clicked.
  shadow.addEventListener('mousedown', (event) => event.preventDefault());

  const container = document.createElement('div');
  shadow.append(container);
  render(container);
}

/** The UI has to be inside its field's dialog to be usable at all, and to not count as a click outside it. */
export function uiParentFor(element: Element): Element {
  return element.closest(DIALOGS) ?? document.documentElement;
}

function currentParent(): Element {
  if (field && getUiState().dropdown) return uiParentFor(field);
  return Array.from(document.querySelectorAll('dialog:modal')).at(-1) ?? document.documentElement;
}

/** Puts the host back wherever it should be, also after the page has removed or hidden it. */
function placeHost(): void {
  if (!host) return;
  const parent = currentParent();
  if (host.parentNode !== parent) parent.append(host);
  if (host.popover !== 'manual') host.popover = 'manual';
  try {
    if (!host.matches(':popover-open')) host.showPopover();
  } catch {
    // Not possible right now, for example because the page cancelled it. The host's z-index has to do.
  }
}

export function anchorUi(toField: HTMLElement): void {
  field = toField;
}

/** Back on top of anything the page has opened since. */
export function raiseUi(): void {
  if (host?.matches(':popover-open')) host.hidePopover();
  placeHost();
}

export function isClyroUi(target: EventTarget | null): boolean {
  return host !== null && target === host;
}

/**
 * Some pages cancel every wheel event to lock scrolling or drive their own.
 * Clyro's list has to scroll regardless, so no page listener after this one
 * sees the event, and one that came first and cancelled it is made up for. So is
 * a pointer on the count under the list, where the browser would scroll the page.
 */
function handleWheel(event: WheelEvent): void {
  if (!event.isTrusted || !isClyroUi(event.target)) return;
  event.stopImmediatePropagation();
  const pointedAt = shadow?.elementFromPoint(event.clientX, event.clientY);
  const list = pointedAt?.closest('.clyro-dropdown')?.querySelector('.clyro-list');
  if (!list || event.ctrlKey) return;
  if (list.contains(pointedAt ?? null) && !event.defaultPrevented) return;
  event.preventDefault();
  const step = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40 : 1;
  list.scrollBy({ top: event.deltaY * step });
}

function handleTouchMove(event: TouchEvent): void {
  if (isClyroUi(event.target)) event.stopImmediatePropagation();
}

/**
 * Shows and removes the host as there is and isn't something to show. `upkeep`
 * also runs every moment while something is showing.
 */
export function startUi(render: (container: HTMLElement) => void, upkeep: () => void, signal: AbortSignal): void {
  let timer: number | undefined;

  const refresh = () => {
    const { dropdown, savePrompt } = getUiState();
    if (!dropdown && !savePrompt) {
      clearInterval(timer);
      timer = undefined;
      window.removeEventListener('wheel', handleWheel, true);
      window.removeEventListener('touchmove', handleTouchMove, true);
      host?.remove();
      return;
    }
    if (!host) createHost(render);
    placeHost();
    if (timer !== undefined) return;
    timer = window.setInterval(() => {
      upkeep();
      placeHost();
    }, UPKEEP_MS);
    window.addEventListener('wheel', handleWheel, { capture: true, passive: false });
    window.addEventListener('touchmove', handleTouchMove, { capture: true, passive: false });
  };

  const unsubscribe = subscribeToUi(refresh);
  signal.addEventListener('abort', () => {
    unsubscribe();
    clearInterval(timer);
    host?.remove();
    // Its own listeners may be gone as well, so a new start gets a new one.
    host = null;
    shadow = null;
  });
}
