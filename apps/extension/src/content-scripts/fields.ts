/**
 * Decides what a page's input fields are for: which ones make up a login, which
 * is the password worth saving, and which button submits it. Works on plain
 * descriptions of the fields (see domFields.ts), so it can be tested without a page.
 */

export interface FieldInfo {
  type: 'password' | 'text' | 'email' | 'tel' | 'other';
  /** The words of the autocomplete attribute, e.g. ['username', 'webauthn']. */
  autocomplete: string[];
  /** The field's name, id, placeholder and label, through toWords(). */
  hint: string;
  /** Laid out and visible, though maybe disabled or read-only. */
  rendered: boolean;
  value: string;
}

export interface Login<T extends FieldInfo> {
  username: T | null;
  /** The only field a saved password may go into. A sign-up form has none: its passwords are all new. */
  currentPassword: T | null;
  /** Every password field of the login, in page order. */
  passwords: T[];
}

/** Lowercase words with single spaces, so "newPassword" and "new_password" read the same. */
export function toWords(text: string): string {
  return text
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const SEARCH = /\b(search|query|filter)\b/;
const ONE_TIME_CODE = /\b(otp|totp|mfa|2fa|one time|captcha)\b/;
const CARD_CODE = /\b(cvv|cvc|csc|card)\b/;
const ACCOUNT_NAME = /\b(user|user ?name|user ?id|log ?in|e ?mail|identifier|account)\b/;
const LOGIN = /\b(log ?in|log ?on|sign ?in|sign ?on|sso|auth|authenticate|authentication|authorize|oauth2?)\b/;
const SIGN_UP = /\b(sign ?up|register|registration|join|create)\b/;
const LOGIN_OR_SIGN_UP = new RegExp(`${LOGIN.source}|${SIGN_UP.source}`);
const NOT_AN_ACCOUNT = /\b(news ?letter|subscribe|subscription|coupon|promo|voucher|gift|invite|contact|comment)\b/;

const OLD_PASSWORD = /\b(old|current|existing|previous) ?(pass|pw)/;
const NEW_PASSWORD = /\b(new|create|choose) ?(a |your )?(pass|pw)|\b(password|passwd|pwd|pass) new\b/;
const REPEAT_PASSWORD = /confirm|repeat|\bre ?(type|enter)|\bagain\b/;

/** Autocomplete words for things that are never an account name. */
const OTHER_AUTOFILL =
  /^(name|nickname|.*-name|cc-.*|one-time-code|transaction-.*|organization.*|address-.*|street-address|postal-code|country.*|bday.*|sex|url)$/;

function isPassword(field: FieldInfo): boolean {
  return (
    field.type === 'password' &&
    !field.autocomplete.some((word) => word === 'one-time-code' || word.startsWith('cc-')) &&
    !ONE_TIME_CODE.test(field.hint) &&
    !CARD_CODE.test(field.hint)
  );
}

function isNamedUsername(field: FieldInfo): boolean {
  return field.autocomplete.includes('username') || field.autocomplete.includes('webauthn');
}

function canBeUsername(field: FieldInfo): boolean {
  if (field.type !== 'text' && field.type !== 'email' && field.type !== 'tel') return false;
  if (isNamedUsername(field)) return true;
  return (
    !field.autocomplete.some((word) => OTHER_AUTOFILL.test(word)) &&
    !SEARCH.test(field.hint) &&
    !ONE_TIME_CODE.test(field.hint)
  );
}

function looksLikeAccountName(field: FieldInfo): boolean {
  return (
    field.type === 'email' ||
    field.type === 'tel' ||
    isNamedUsername(field) ||
    field.autocomplete.includes('email') ||
    ACCOUNT_NAME.test(field.hint)
  );
}

/** The best username among the fields that come before a password: a marked one, else the nearest. */
function pickUsername<T extends FieldInfo>(candidates: T[]): T | null {
  const shown = candidates.filter((field) => field.rendered);
  return (
    shown.find(isNamedUsername) ??
    shown.find((field) => field.autocomplete.includes('email')) ??
    shown.filter(looksLikeAccountName).at(-1) ??
    shown.at(-1) ??
    // A password-only step often keeps the username in a hidden field. It can't be
    // filled, but it's the right name to save the password under.
    candidates.find((field) => isNamedUsername(field) || field.type === 'email') ??
    null
  );
}

function pickCurrentPassword<T extends FieldInfo>(passwords: T[]): T | null {
  const isMarkedCurrent = (field: T) =>
    !field.autocomplete.includes('new-password') &&
    (field.autocomplete.includes('current-password') || OLD_PASSWORD.test(field.hint));
  const isMarkedNew = (field: T) => field.autocomplete.includes('new-password') || NEW_PASSWORD.test(field.hint);

  const marked = passwords.find(isMarkedCurrent);
  if (marked) return marked;
  const [first, ...others] = passwords;
  if (!first || isMarkedNew(first)) return null;
  if (others.length === 0) return first;
  if (REPEAT_PASSWORD.test(first.hint)) return null;
  // Old, new, repeat. Two unmarked fields are a sign-up form's password and its repeat instead.
  return others.length >= 2 || others.some(isMarkedNew) ? first : null;
}

/**
 * Finds the logins in one form's fields, given in page order. A text field after
 * a password starts the next login, which keeps a log-in and a sign-up section
 * apart on pages that don't use forms, or that wrap everything in a single one.
 */
export function findLogins<T extends FieldInfo>(fields: T[]): Login<T>[] {
  const logins: Login<T>[] = [];
  let names: T[] = [];
  let passwords: T[] = [];

  const finishLogin = () => {
    if (passwords.length > 0) {
      logins.push({ username: pickUsername(names), currentPassword: pickCurrentPassword(passwords), passwords });
    }
    names = [];
    passwords = [];
  };

  for (const field of fields) {
    if (isPassword(field)) {
      if (field.rendered) passwords.push(field);
    } else if (canBeUsername(field)) {
      if (field.rendered && passwords.length > 0) finishLogin();
      names.push(field);
    }
  }
  finishLogin();
  return logins;
}

/** What surrounds a field that has no password next to it, each through toWords(). */
export interface StepContext {
  /** The form's own names and its button's text, or '' without a form. */
  form: string;
  /** The page's address. */
  page: string;
}

/**
 * Whether a field is the first step of a sign-in that asks for the password
 * later. Strict on purpose, since newsletter and contact boxes look much the same.
 */
export function isUsernameStep(field: FieldInfo, context: StepContext): boolean {
  return isAccountStep(field, context, LOGIN) && !SIGN_UP.test(`${field.hint} ${context.form} ${context.page}`);
}

/** Like isUsernameStep, but sign-ups count too: their username is worth remembering for the password step. */
export function isUsernameWorthNoting(field: FieldInfo, context: StepContext): boolean {
  return isAccountStep(field, context, LOGIN_OR_SIGN_UP);
}

function isAccountStep(field: FieldInfo, context: StepContext, purpose: RegExp): boolean {
  if (!field.rendered || !canBeUsername(field)) return false;
  if (NOT_AN_ACCOUNT.test(`${field.hint} ${context.form}`)) return false;
  if (isNamedUsername(field)) return true;
  return looksLikeAccountName(field) && purpose.test(`${field.hint} ${context.form} ${context.page}`);
}

/** The password a submitted form leaves the account with, or '' when none was typed. */
export function passwordToSave<T extends FieldInfo>(login: Login<T>): string {
  const filled = login.passwords.filter((field) => field.value !== '');
  const marked = filled.find((field) => field.autocomplete.includes('new-password'));
  if (marked) return marked.value;
  if (filled.length <= 1) return filled[0]?.value ?? '';
  // The one typed twice is the new one. Failing that, the first of several is the old one.
  const repeated = filled.find((field, i) => filled.some((other, j) => j > i && other.value === field.value));
  return (repeated ?? filled[1]).value;
}

/** An old password next to a new one: the user is signed in and changing it. */
export function isChangeForm<T extends FieldInfo>(login: Login<T>): boolean {
  return login.currentPassword !== null && login.passwords.length > 1;
}

export interface ButtonInfo {
  /** A real submit button, which outside a form is what every plain <button> claims to be. */
  isSubmitType: boolean;
  inForm: boolean;
  /** The button's text, label, name and id, through toWords(). */
  label: string;
}

const NOT_SUBMIT = /\b(show|hide|reveal|toggle|forgot|forgotten|cancel|close|back|cookies?|search)\b/;
const SUBMIT =
  /\b(log ?in|log ?on|sign ?in|sign ?up|register|join|create|continue|next|submit|save|change|update|reset|confirm|anmelden|einloggen|connexion|connecter|entrar|iniciar|acceder|accedi|inloggen)\b/;

/** Whether pressing a button submits a login. Many pages do that from a script, with no submit event to go by. */
export function isSubmitButton(button: ButtonInfo): boolean {
  if (NOT_SUBMIT.test(button.label)) return false;
  return (button.inForm && button.isSubmitType) || SUBMIT.test(button.label);
}
