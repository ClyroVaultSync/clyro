import type { PendingCredentialPrompt } from '../background/messages';
import { savePromptGuard } from './clickGuard';
import { loginsIn, loginsOnPage, usernameStepValue, type PageLogin } from './domFields';
import { isChangeForm, passwordToSave } from './fields';
import { send } from './messaging';
import { raiseUi } from './uiHost';
import { getUiState, updateUi, type SavePromptState } from './uiStore';

/**
 * Offers to save a login the user just submitted. Submitting usually replaces
 * the page straight away, so the login goes to the background worker first, and
 * whichever page is there afterwards asks about it. Asking doesn't use it up:
 * a redirect that replaces that page too loses nothing.
 */

const CHECK_MS = 250;
/** How long the login form has to be gone. Some pages swap it for a spinner before showing it again. */
const GONE_MS = 750;
/** How long after submitting a page is watched for the form to go. After that, the next page asks. */
const WATCH_MS = 15_000;
/** A click, the Enter key and the submit event all report the same submission. */
const SAME_SUBMISSION_MS = 1000;

let watchTimer: number | undefined;
let lastSubmission: { field: HTMLInputElement; at: number } | null = null;

/**
 * Call before the page's own handlers run: some of them empty or scramble the
 * password. For the same reason only the first report of a submission counts.
 * `field` is the one Enter was pressed in.
 */
export function noteSubmission(form: HTMLFormElement | null, field?: HTMLInputElement): void {
  const logins = loginsIn(form);
  const login = field
    ? logins.find(({ username, passwords }) => [username, ...passwords].some((known) => known?.input === field))
    : logins.findLast(passwordToSave);
  const password = login ? passwordToSave(login) : '';
  if (!login || !password) {
    const username = usernameStepValue(form);
    if (username) void send({ type: 'NOTE_USERNAME', username });
    return;
  }

  const firstField = login.passwords[0].input;
  const now = performance.now();
  if (lastSubmission?.field === firstField && now - lastSubmission.at < SAME_SUBMISSION_MS) return;
  lastSubmission = { field: firstField, at: now };

  hidePrompt();
  void send({ type: 'STASH_PENDING_CREDENTIAL', username: login.username?.value.trim() ?? '', password });
  offerOnceSignedIn();
}

/** On a new page: asks about a login submitted on the page before it. */
export async function resumePendingPrompt(): Promise<void> {
  hidePrompt();
  if (await peekPending()) offerOnceSignedIn();
}

async function peekPending(): Promise<PendingCredentialPrompt | null> {
  const response = await send({ type: 'PEEK_PENDING_CREDENTIAL' });
  return response.success ? ((response.data as PendingCredentialPrompt | null | undefined) ?? null) : null;
}

/**
 * A login form still here, or here again, most likely means the login failed.
 * A change-password form often just stays, but empties once it has worked.
 */
function isUnfinished(login: PageLogin): boolean {
  return isChangeForm(login) ? login.passwords.some(({ input }) => input.value !== '') : true;
}

function offerOnceSignedIn(): void {
  stopWatching();
  const startedAt = performance.now();
  let goneSince: number | null = null;
  let asked = false;

  const timer = window.setInterval(async () => {
    const now = performance.now();
    if (now - startedAt > WATCH_MS) {
      stopWatching();
      return;
    }
    if (loginsOnPage().some(isUnfinished)) {
      goneSince = null;
      asked = false;
      if (!getUiState().savePrompt?.saving) hidePrompt();
      return;
    }
    goneSince ??= now;
    if (asked || now - goneSince < GONE_MS) return;
    asked = true;
    const pending = await peekPending();
    // Another submission, or the user's answer, may have come in the meantime.
    if (pending && asked && watchTimer === timer) updateUi({ savePrompt: { ...pending, saving: false, error: null } });
  }, CHECK_MS);
  watchTimer = timer;
}

export function stopWatching(): void {
  clearInterval(watchTimer);
  watchTimer = undefined;
}

function hidePrompt(): void {
  if (getUiState().savePrompt) updateUi({ savePrompt: null });
}

function closePrompt(): void {
  stopWatching();
  hidePrompt();
}

function changePrompt(change: Partial<SavePromptState>): void {
  const { savePrompt } = getUiState();
  if (savePrompt) updateUi({ savePrompt: { ...savePrompt, ...change } });
}

/** Whether the user could see what they clicked. If something covered the prompt, it goes back on top for the next try. */
function isDeliberate(event: Event): boolean {
  if (!savePromptGuard.isInPlainSight) raiseUi();
  return savePromptGuard.allows(event);
}

export async function savePending(event: Event): Promise<void> {
  if (!isDeliberate(event)) return;
  changePrompt({ saving: true, error: null });
  const response = await send({ type: 'SAVE_PENDING_CREDENTIAL' });
  // Stays open on failure, for example while the vault is locked, so the user can fix that and try again.
  if (response.success) closePrompt();
  else changePrompt({ saving: false, error: response.error.message });
}

export function dismissPrompt(event: Event): void {
  if (!isDeliberate(event)) return;
  closePrompt();
  void send({ type: 'DISMISS_PENDING_CREDENTIAL' });
}
