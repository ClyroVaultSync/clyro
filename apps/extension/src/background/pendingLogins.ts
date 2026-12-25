import type { VaultItem } from '@clyro/shared-types';
import type { BackgroundResponse, PendingCredentialPrompt } from './messages';
import { createLock } from './lock';
import { readItemsQuickly } from './autofill';
import { applyVaultChange, getVaultItems, isVaultUnlocked } from './vaultManager';
import { getActiveProviderId } from '../providers';
import { domainMatches, extractDomain, isInsecurePage, isSameHost, siteName } from '../services/domains';
import { getTabLogins, setTabLogins, type PendingLogin, type TabLogin, type TabLogins } from '../storage/sessionStorage';

/**
 * Logins submitted on web pages, waiting for the user to answer "Save password?".
 *
 * A real form submit starts leaving the page at once, long before the worker could
 * say whether the login is worth saving. So the content script hands it over the
 * moment it's submitted, and whichever page loads next in the same tab asks about
 * it. It's kept by tab, so two sign-ins at once can't mix, in memory-backed
 * chrome.storage.session, and only for as long as the question makes sense.
 */

const PENDING_TTL_MS = 2 * 60_000;
const NOTED_USERNAME_TTL_MS = 5 * 60_000;

/**
 * chrome.storage.session holds 10 MB, shared with the vault key. A page decides what
 * it submits, so without limits it could fill that up and stop the vault unlocking.
 */
const MAX_FIELD_LENGTH = 10_000;
const MAX_TABS = 20;

/** Fires once a pending login has expired, so its password doesn't stay behind if no page ever asks. */
export const PENDING_LOGIN_ALARM = 'clyro-pending-login-expiry';

/** Messages from different tabs arrive together, and they all share one stored record. */
const withTabLoginsLock = createLock();

/** Reads the record without what has expired, lets `edit` change it, and stores what the most recent tabs hold. */
function editTabLogins<T>(edit: (tabs: TabLogins) => T): Promise<T> {
  return withTabLoginsLock(async () => {
    const tabs = withoutExpired(await getTabLogins());
    const result = edit(tabs);
    await setTabLogins(mostRecent(tabs));
    return result;
  });
}

function withoutExpired(tabs: TabLogins): TabLogins {
  const now = Date.now();
  const kept: TabLogins = {};
  for (const [tabId, { pending, noted }] of Object.entries(tabs)) {
    const current = {
      ...(pending && now - pending.storedAt < PENDING_TTL_MS && { pending }),
      ...(noted && now - noted.storedAt < NOTED_USERNAME_TTL_MS && { noted }),
    };
    if (current.pending || current.noted) kept[tabId] = current;
  }
  return kept;
}

function mostRecent(tabs: TabLogins): TabLogins {
  const lastUsed = ({ pending, noted }: TabLogin) => Math.max(pending?.storedAt ?? 0, noted?.storedAt ?? 0);
  return Object.fromEntries(
    Object.entries(tabs)
      .sort(([, a], [, b]) => lastUsed(b) - lastUsed(a))
      .slice(0, MAX_TABS)
  );
}

function scheduleExpiry(): void {
  if (typeof chrome === 'undefined' || !chrome.alarms) return;
  chrome.alarms.create(PENDING_LOGIN_ALARM, { delayInMinutes: PENDING_TTL_MS / 60_000 }).catch(() => {});
}

export async function dropExpiredLogins(): Promise<void> {
  await editTabLogins(() => {});
}

export async function dropTabLogins(tabId: number): Promise<void> {
  await editTabLogins((tabs) => {
    delete tabs[tabId];
  });
}

/** Remembers who is signing in, for a password submitted later in this tab without a username. */
export async function noteUsername(tabId: number, origin: string, username: string): Promise<void> {
  if (username.length > MAX_FIELD_LENGTH) return;
  await editTabLogins((tabs) => {
    tabs[tabId] = { ...tabs[tabId], noted: { site: extractDomain(origin), username, storedAt: Date.now() } };
  });
}

/** Keeps a submitted login. One whose username can't be worked out is dropped, since there'd be nothing to tell it apart by. */
export async function stashLogin(tabId: number, origin: string, typedUsername: string, password: string): Promise<void> {
  if (!password || password.length > MAX_FIELD_LENGTH || typedUsername.length > MAX_FIELD_LENGTH) return;
  const username = typedUsername || (await guessUsername(tabId, origin));
  if (username === null) return;

  const pending: PendingLogin = { id: crypto.randomUUID(), origin, username, password, storedAt: Date.now() };
  // Whoever signs in is who a later password change is for, not whoever was filled in before.
  const noted = { site: extractDomain(origin), username, storedAt: pending.storedAt };
  await editTabLogins((tabs) => {
    tabs[tabId] = { noted, pending };
  });
  scheduleExpiry();
}

/** For a password submitted on its own: the last username typed, filled or signed in with in this tab, or of the only login saved for this site. */
async function guessUsername(tabId: number, origin: string): Promise<string | null> {
  const noted = await editTabLogins((tabs) => tabs[tabId]?.noted);
  if (noted && domainMatches(noted.site, origin)) return noted.username;

  const { data } = await readItemsQuickly();
  const saved = (data ?? []).filter((item) => domainMatches(item.url, origin));
  return saved.length === 1 ? saved[0].username : null;
}

/** What the page may show in its save prompt, or null if there's nothing worth asking. The password never leaves the worker. */
export async function peekPendingLogin(tabId: number): Promise<PendingCredentialPrompt | null> {
  if (!(await getActiveProviderId())) return null;
  const login = await getPending(tabId);
  if (!login) return null;

  const prompt = { site: siteName(login.origin), username: login.username };
  const { data } = await readItemsQuickly();
  // While the vault is locked there's nothing to compare with. Offer it anyway: the user can unlock and then press Save.
  if (!data) return { ...prompt, isUpdate: false };

  const decision = decideSave(data, login);
  if (decision.action === 'none') {
    await dropPending(tabId, login);
    return null;
  }
  return { ...prompt, isUpdate: decision.action === 'update' };
}

/** Saves already under way, so pressing Save twice gets one answer instead of two entries. */
const saving = new Map<number, Promise<BackgroundResponse>>();

export function savePendingLogin(tabId: number): Promise<BackgroundResponse> {
  const underWay = saving.get(tabId);
  if (underWay) return underWay;

  const save = saveNow(tabId).finally(() => saving.delete(tabId));
  saving.set(tabId, save);
  return save;
}

async function saveNow(tabId: number): Promise<BackgroundResponse> {
  const login = await renewPending(tabId);
  if (!login) return failure('NOTHING_PENDING', 'This login is no longer waiting to be saved. Sign in again to save it.');

  // Decided again from the live vault: it may have changed since the prompt appeared, or been locked then.
  const existing = await getVaultItems();
  if (!existing.success || !existing.data) {
    await renewPending(tabId);
    const code = (await isVaultUnlocked()) ? 'SAVE_FAILED' : 'VAULT_LOCKED';
    return failure(code, existing.error || 'Failed to read vault items.');
  }

  const decision = decideSave(existing.data, login);
  if (decision.action === 'none') {
    await dropPending(tabId, login);
    return { success: true, data: { updated: false, synced: true } };
  }

  // This stays a read-then-decide, so two devices saving the same login at the same moment can still
  // produce a duplicate entry — never a lost one, since the upsert is applied to whatever the vault
  // holds at write time.
  const saved = await applyVaultChange({ upsert: [itemToSave(decision, login)] });
  if (!saved.success) {
    await renewPending(tabId);
    return failure('SAVE_FAILED', saved.error || 'Failed to save credential.');
  }
  await dropPending(tabId, login);
  return { success: true, data: { updated: decision.action === 'update', synced: Boolean(saved.synced) } };
}

export async function dismissPendingLogin(tabId: number): Promise<void> {
  await editTabLogins((tabs) => {
    delete tabs[tabId]?.pending;
  });
}

type SaveDecision = { action: 'none' } | { action: 'add' } | { action: 'update'; item: VaultItem };

/**
 * What saving this login would do, for the prompt and for the save alike (docs/PRD.md
 * duplicate detection). Nothing, if the website already has it. An update, only if
 * exactly one login with this username is saved for this very host and port:
 * mail.example.com and portal.example.com can be separate accounts. Anything less clear is added,
 * because a duplicate can be tidied up and an overwritten password can't be brought back.
 */
export function decideSave(items: VaultItem[], login: Pick<PendingLogin, 'origin' | 'username' | 'password'>): SaveDecision {
  const candidates = items.filter((item) => domainMatches(item.url, login.origin) && item.username === login.username);
  if (candidates.some((item) => item.password === login.password)) return { action: 'none' };

  const sameHost = candidates.filter((item) => isSameHost(item.url, login.origin));
  return sameHost.length === 1 ? { action: 'update', item: sameHost[0] } : { action: 'add' };
}

/** An update touches the password and nothing else the user may have edited: the name, the address, the notes. */
function itemToSave(decision: Exclude<SaveDecision, { action: 'none' }>, { origin, username, password }: PendingLogin): VaultItem {
  const now = new Date().toISOString();
  if (decision.action === 'update') return { ...decision.item, password, updatedAt: now };

  const site = siteName(origin);
  // Pressing Save on an http page is choosing to use the login there, which mayFillOnPage() looks for in the address.
  const url = isInsecurePage(origin) ? `http://${site}` : site;
  return { id: crypto.randomUUID(), name: site, url, username, password, createdAt: now, updatedAt: now };
}

/** The login waiting in this tab, if it hasn't expired. */
function getPending(tabId: number): Promise<PendingLogin | undefined> {
  return editTabLogins((tabs) => tabs[tabId]?.pending);
}

/** Only this login: the tab may have submitted another one while this one was being saved. */
async function dropPending(tabId: number, login: PendingLogin): Promise<void> {
  await editTabLogins((tabs) => {
    if (tabs[tabId]?.pending?.id === login.id) delete tabs[tabId].pending;
  });
}

/** The same, with its time started over, so there's time to unlock the vault and press Save again. */
async function renewPending(tabId: number): Promise<PendingLogin | undefined> {
  const login = await editTabLogins((tabs) => {
    const pending = tabs[tabId]?.pending;
    if (pending) pending.storedAt = Date.now();
    return pending;
  });
  if (login) scheduleExpiry();
  return login;
}

function failure(code: string, message: string): BackgroundResponse {
  return { success: false, error: { code, message } };
}
