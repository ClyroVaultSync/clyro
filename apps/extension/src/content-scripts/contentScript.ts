import { submitButtonAt } from './domFields';
import {
  closeDropdown,
  followField,
  handleDropdownKey,
  isDropdownOpenFor,
  notePress,
  noteTyping,
  offerLogins,
  offerLoginsOnFocus,
} from './dropdown';
import { whenDisconnected } from './messaging';
import { renderOverlay } from './Overlay';
import { noteSubmission, resumePendingPrompt, stopWatching } from './savePrompt';
import { isClyroUi, startUi } from './uiHost';
import { updateUi } from './uiStore';

/**
 * The content script: Clyro's part of every web page. It listens on the window,
 * ahead of the page's own handlers, and looks at the fields around an event when
 * it happens. So a page costs nothing until the user reaches a login, and forms
 * that a script adds later need no watching for.
 *
 * Only events with isTrusted count, since the page can fake all others.
 */

let stop = new AbortController();
/** Some pages rebuild themselves with document.open(), which removes every listener from the window. */
const rebuilds = new MutationObserver(start);

function listen<K extends keyof WindowEventMap>(type: K, handler: (event: WindowEventMap[K]) => void): void {
  window.addEventListener(
    type,
    (event) => {
      if (event.isTrusted && !isClyroUi(event.target)) handler(event);
    },
    { capture: true, signal: stop.signal }
  );
}

function start(): void {
  // XML and SVG documents have no logins, and nothing to draw on.
  if (!(document.documentElement instanceof HTMLElement)) return;
  stop.abort();
  stop = new AbortController();
  rebuilds.observe(document, { childList: true });
  closeDropdown();
  let focusedBeforePress: Element | null = null;

  listen('focusin', ({ target }) => {
    if (target instanceof HTMLInputElement) offerLoginsOnFocus(target);
  });

  // Chrome's own autofill sends a plain Event instead. The composition of a Chinese
  // or Japanese word, say, starts before there is any input to report.
  listen('input', (event) => {
    if (event instanceof InputEvent) noteTyping(event.target);
  });
  listen('compositionstart', ({ target }) => noteTyping(target));

  listen('focusout', ({ target }) => {
    if (!isDropdownOpenFor(target)) return;
    // Switching to another window, or to Clyro's popup to unlock it, leaves the field the page's active element.
    setTimeout(() => {
      if (isDropdownOpenFor(target) && document.activeElement !== target) closeDropdown();
    });
  });

  // The press, not the click: focusing a field already happens on the press, so a
  // quick answer could open the dropdown in time for that same click to close it.
  listen('pointerdown', ({ target }) => {
    focusedBeforePress = document.activeElement;
    notePress(target);
  });

  listen('click', ({ target }) => {
    if (target instanceof HTMLInputElement && target === focusedBeforePress && !isDropdownOpenFor(target)) {
      void offerLogins(target);
    }
    const button = target instanceof Element ? submitButtonAt(target) : null;
    if (button) noteSubmission(button.form);
  });

  listen('keydown', (event) => {
    if (event.isComposing) return;
    if (handleDropdownKey(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!(event.target instanceof HTMLInputElement)) return;
    if (event.key === 'Enter') noteSubmission(event.target.form, event.target);
    if (event.key === 'ArrowDown' && !event.repeat && !isDropdownOpenFor(event.target)) void offerLogins(event.target);
  });

  listen('submit', ({ target }) => {
    if (target instanceof HTMLFormElement) noteSubmission(target);
  });

  listen('scroll', followField);
  listen('resize', followField);

  // Back from the browser's page cache, with whatever was showing when the user left.
  listen('pageshow', ({ persisted }) => {
    if (!persisted) return;
    closeDropdown();
    void resumePendingPrompt();
  });

  startUi(renderOverlay, followField, stop.signal);
  void resumePendingPrompt();
  if (document.hasFocus() && document.activeElement instanceof HTMLInputElement) void offerLogins(document.activeElement);
}

whenDisconnected(() => {
  stop.abort();
  rebuilds.disconnect();
  stopWatching();
  updateUi({ dropdown: null, savePrompt: null });
});

// A prerendered page may never be opened, so it shouldn't ask or show anything yet.
if ((document as Document & { prerendering?: boolean }).prerendering) {
  document.addEventListener('prerenderingchange', start, { once: true });
} else {
  start();
}
