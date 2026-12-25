import type { CredentialSummary, FillCredential } from '../background/messages';
import { dropdownGuard } from './clickGuard';
import { fillField, isFillable, loginOfField, type PageLogin } from './domFields';
import { send } from './messaging';
import { fullListHeight, moveHighlight, NOTICE_HEIGHT, placeDropdown, type DropdownBox } from './placement';
import { anchorUi, raiseUi, uiParentFor } from './uiHost';
import { getUiState, updateUi, type DropdownState } from './uiStore';

/** The list of saved logins under a login field: when it opens, where it sits, and what picking one does. */

type Content = Pick<DropdownState, 'logins' | 'notice'>;

const NOTICES: Record<string, DropdownState['notice']> = {
  VAULT_LOCKED: { title: 'Clyro is locked', text: 'Click the Clyro icon in your toolbar to unlock.' },
  INSECURE_PAGE: { title: "This page isn't secure", text: "Clyro doesn't fill passwords on http:// pages." },
};

/** The field the dropdown belongs to, and the login found around it, which is what gets filled. */
let anchor: { field: HTMLInputElement; login: PageLogin } | null = null;

/** Counts lookups, so an answer that no longer matters can be told from the latest one. */
let latestLookup = 0;
/** The field the user is typing in by hand. The list stays out of the way there until they ask for it. */
let typedIn: EventTarget | null = null;

export function isDropdownOpenFor(target: EventTarget | null): boolean {
  return anchor !== null && anchor.field === target;
}

/** For a field that got the focus, which some pages also move away and back while the user types. */
export function offerLoginsOnFocus(field: HTMLInputElement): void {
  if (field !== typedIn) void offerLogins(field);
}

export async function offerLogins(field: HTMLInputElement): Promise<void> {
  typedIn = null;
  const login = isFillable(field) ? loginOfField(field) : null;
  if (!login) return;

  const lookup = ++latestLookup;
  const response = await send({ type: 'FIND_MATCHING_CREDENTIALS' });
  // The user may have moved on to another field, or started typing, while the background worker was answering.
  if (document.activeElement !== field || lookup !== latestLookup) return;

  const logins = response.success ? ((response.data as CredentialSummary[] | undefined) ?? []) : [];
  const notice = response.success ? null : (NOTICES[response.error.code] ?? null);
  if (logins.length > 0 || notice) openDropdown(field, login, { logins, notice });
  else if (isDropdownOpenFor(field)) closeDropdown();
}

function openDropdown(field: HTMLInputElement, login: PageLogin, content: Content): void {
  anchor = { field, login };
  anchorUi(field);
  updateUi({ dropdown: { ...content, highlighted: -1, box: placeAt(field, content) } });
  dropdownGuard.restart();
}

export function closeDropdown(): void {
  if (!anchor) return;
  anchor = null;
  updateUi({ dropdown: null });
}

/** Someone typing doesn't want the list, which may well cover the page's next field or its button. */
export function noteTyping(target: EventTarget | null): void {
  typedIn = target;
  latestLookup++;
  if (isDropdownOpenFor(target)) closeDropdown();
}

/** Pressing the field again asks for the list, and pressing anything else is done with it. */
export function notePress(target: EventTarget | null): void {
  if (target === typedIn) typedIn = null;
  if (!isDropdownOpenFor(target)) closeDropdown();
}

function placeAt(field: HTMLInputElement, { logins, notice }: Content): DropdownState['box'] {
  // Page zoom set in CSS scales Clyro's UI too, so measure in the units it is drawn in.
  const zoom = uiParentFor(field).currentCSSZoom ?? 1;
  const { top, bottom, left, width } = field.getBoundingClientRect();
  // Unlike innerWidth, this leaves the page's scrollbars out.
  const visible = window.visualViewport;
  const scale = (visible?.scale ?? 1) / zoom;
  return placeDropdown(
    { top: top / zoom, bottom: bottom / zoom, left: left / zoom, width: width / zoom },
    { width: (visible?.width ?? innerWidth) * scale, height: (visible?.height ?? innerHeight) * scale },
    notice ? NOTICE_HEIGHT : fullListHeight(logins.length)
  );
}

/** Keeps the dropdown on its field as the page scrolls or changes, and closes it once the field is gone. */
export function followField(): void {
  const { dropdown } = getUiState();
  if (!anchor || !dropdown) return;

  const { top, bottom } = anchor.field.getBoundingClientRect();
  if (!isFillable(anchor.field) || bottom < 0 || top > innerHeight) {
    closeDropdown();
    return;
  }
  const box = placeAt(anchor.field, dropdown);
  if ((Object.keys(box) as (keyof DropdownBox)[]).every((side) => box[side] === dropdown.box[side])) return;
  updateUi({ dropdown: { ...dropdown, box } });
  dropdownGuard.restart();
}

/** Returns whether the key was the dropdown's, so the page shouldn't get it. */
export function handleDropdownKey(event: KeyboardEvent): boolean {
  const { dropdown } = getUiState();
  if (!dropdown || !isDropdownOpenFor(event.target)) return false;

  const { logins, highlighted } = dropdown;
  switch (event.key) {
    case 'ArrowDown':
    case 'ArrowUp': {
      if (logins.length === 0) return false;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      updateUi({ dropdown: { ...dropdown, highlighted: moveHighlight(highlighted, step, logins.length) } });
      return true;
    }
    case 'Enter':
      // Until the user has picked a row out, Enter belongs to the page's form.
      if (highlighted === -1) return false;
      void pickLogin(logins[highlighted], event);
      return true;
    case 'Escape':
      closeDropdown();
      return true;
    case 'Tab':
      closeDropdown();
      return false;
    default:
      return false;
  }
}

export async function pickLogin({ id, username }: CredentialSummary, event: Event): Promise<void> {
  if (!anchor) return;
  if (!dropdownGuard.allows(event)) {
    // Back on top of whatever covers it, so the user's next try counts.
    if (!dropdownGuard.isInPlainSight) raiseUi();
    return;
  }

  const { field, login } = anchor;
  closeDropdown();
  if (!login.currentPassword) {
    fillLogin(login, { username, password: '' });
    return;
  }
  // Only now, and only this one login's password.
  const response = await send({ type: 'GET_CREDENTIAL_FOR_FILL', id });
  if (response.success) fillLogin(login, response.data as FillCredential);
  // Most likely locked since the list opened, which asking again will say.
  else void offerLogins(field);
}

/** The page may have changed since the dropdown opened, so each field is checked again. */
function fillLogin({ username, currentPassword }: PageLogin, credential: FillCredential): void {
  if (username && credential.username && isFillable(username.input)) fillField(username.input, credential.username);
  if (currentPassword && credential.password && isFillable(currentPassword.input)) {
    fillField(currentPassword.input, credential.password);
  }
}
