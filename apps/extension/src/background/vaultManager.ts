import { deriveVaultKey, decryptVault, encryptVault, generateSalt } from '@clyro/crypto';
import {
  getVaultKey,
  setVaultKey,
  clearVaultKeys,
  getPreviousVaultKey,
  setPreviousVaultKey,
  retireVaultKey,
} from '../storage/sessionStorage';
import { getCachedVaultBlob, setCachedVaultBlob } from '../storage/localStorage';
import { getActiveProvider } from '../providers';
import { NETWORK_ERROR, ProviderUnreachableError, errorName } from '../providers/errors';
import { CHANGE_UNCONFIRMED_MESSAGE, MIN_MASTER_PASSWORD_LENGTH } from '../services/masterPassword';
import {
  peekPendingChanges,
  readPendingChanges,
  writePendingChanges,
  clearPendingChanges,
  getSyncStatus,
  withSyncLock,
  cancelSyncRetry,
  type SyncStatus,
} from './syncQueue';
import type { SyncProvider, SyncResult, VaultItem, VaultData, VaultPayload } from '@clyro/shared-types';

/** Why a vault that used to open with this device's key no longer does. */
const PASSWORD_CHANGED = 'Your master password was changed. Unlock with the new one.';
const VAULT_REPLACED = 'This vault was replaced from a backup on another device. Unlock it again.';
const UNREADABLE = 'Failed to decrypt vault contents.';

/**
 * Tells any other open extension page (e.g. a vault.html tab left open in another
 * window) that the vault just became inaccessible here, so it can drop whatever
 * decrypted items it's holding in memory instead of continuing to display them.
 * Rejects harmlessly when nothing is listening — that's not an error case.
 */
export function broadcastVaultLocked(): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
  chrome.runtime.sendMessage({ type: 'VAULT_LOCKED' }).catch(() => {});
}

/**
 * The vault as the provider holds it right now, or null if it holds none. Throws
 * when it can't be read, and when the answer isn't a vault at all: taking that
 * for one could lock the user out, or end up written over the real thing.
 */
export async function readVault(provider: SyncProvider): Promise<VaultPayload | null> {
  const vault = await provider.getVault();
  if (!vault) return null;
  const { encryptedVault, vaultVersion, vaultSalt } = vault;
  if (!encryptedVault || typeof encryptedVault !== 'string' || typeof vaultVersion !== 'number' || !vaultSalt || typeof vaultSalt !== 'string') {
    throw new Error('Your storage returned something that is not a vault.');
  }
  return { encryptedVault, vaultVersion, vaultSalt };
}

/** Whether this key decrypts this vault — the only way to tell a right master password from a wrong one. */
async function opens(key: Uint8Array, encryptedVault: string): Promise<boolean> {
  try {
    await decryptVault(key, encryptedVault);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a brand-new, empty vault on the active Storage Provider: generates the
 * (non-secret) vaultSalt, derives the key from the chosen master password,
 * encrypts an empty item list, and hands it to the provider. Required once
 * before unlockVault()/getVaultItems()/applyVaultChange() have anything to work
 * with. A CONFLICT means a vault already exists; the caller should route to
 * unlockVault() instead of retrying creation.
 */
export async function createVault(masterPassword: string): Promise<{ success: boolean; error?: string }> {
  return withSyncLock(async () => {
    const provider = await getActiveProvider();
    if (!provider) return { success: false, error: 'No storage provider configured.' };

    const vaultSalt = await generateSalt();
    const key = await deriveVaultKey(masterPassword, vaultSalt);
    const vaultData: VaultData = { items: [] };
    const encryptedVault = await encryptVault(key, JSON.stringify(vaultData));
    const vaultVersion = 1;

    const result = await provider.createVault({ encryptedVault, vaultSalt, vaultVersion });

    if (!result.success) {
      if (result.error.code === 'CONFLICT') {
        return { success: false, error: 'A vault already exists on this storage provider.' };
      }
      return { success: false, error: result.error.message || 'Failed to create vault.' };
    }

    await setCachedVaultBlob(encryptedVault, vaultVersion, vaultSalt);
    await setVaultKey(key);
    return { success: true };
  });
}

/**
 * Attempts to unlock the vault with the given master password.
 * Fetches the vault from the active provider (falling back to the offline
 * cache if unreachable), derives the key from the password + vaultSalt, and
 * attempts to decrypt. A WRONG password is only detected here, via decryption
 * failure — Argon2id itself cannot detect a wrong password.
 *
 * Nothing on this device is replaced until the password has proved right, and
 * the changes still waiting to sync are carried over to the new key before it's
 * put in place: from then on, a queue it can't read is discarded.
 */
export async function unlockVault(masterPassword: string): Promise<{ success: boolean; error?: string }> {
  return withSyncLock(async () => {
    const cached = await getCachedVaultBlob();
    let vault: VaultPayload | null = cached;

    const provider = await getActiveProvider();
    if (provider) {
      try {
        vault = (await readVault(provider)) ?? cached;
      } catch {
        // Provider unreachable — unlock the offline cache.
      }
    }

    if (!vault) {
      return { success: false, error: 'No vault available. Connect to your storage to unlock for the first time.' };
    }

    const key = await deriveVaultKey(masterPassword, vault.vaultSalt);
    if (!(await opens(key, vault.encryptedVault))) {
      return { success: false, error: await explainWrongPassword(key, vault, cached) };
    }

    const replaced = cached !== null && cached.vaultSalt !== vault.vaultSalt;
    const problem = await carryOverPendingChanges(key, replaced);
    if (problem) return { success: false, error: problem };

    if (vault !== cached) await setCachedVaultBlob(vault.encryptedVault, vault.vaultVersion, vault.vaultSalt);
    await setVaultKey(key);
    // Changes saved while offline can only be sent with the key, so unlocking is
    // the first chance to send any left over from before the last lock.
    syncInBackground({ retrySoon: true });
    return { success: true };
  });
}

/**
 * A password that doesn't open the vault, but does open what this device kept from
 * before, is the previous master password. If changes are still waiting under it,
 * its key is remembered so that unlocking with the new password can recover them.
 */
async function explainWrongPassword(key: Uint8Array, vault: VaultPayload, cached: VaultPayload | null): Promise<string> {
  if (cached && cached.vaultSalt !== vault.vaultSalt) {
    return 'Incorrect master password. This vault was replaced from a backup on another device, so it opens with the password that backup was made with.';
  }

  const waiting = await peekPendingChanges(key);
  const opensOldChanges = waiting !== null && waiting.length > 0;
  if (opensOldChanges) await setPreviousVaultKey(key);
  if (opensOldChanges || (cached && (await opens(key, cached.encryptedVault)))) {
    return 'That is your previous master password. It was changed, so enter the new one.';
  }
  return 'Incorrect master password.';
}

/**
 * Makes sure the changes waiting to sync can be read with the key the vault is
 * about to be unlocked with. Returns why that isn't possible, or null once it's done.
 *
 * - Made before the master password was changed: re-encrypted with the new key. The
 *   key they were made with may still be the one in place, if this device hasn't
 *   noticed the change yet.
 * - Made for a vault that has since been replaced (a different salt): discarded,
 *   since they can't belong in the one that took its place.
 * - Made under a password this device no longer knows: refused. They exist nowhere
 *   else, so losing them has to be the user's decision.
 */
async function carryOverPendingChanges(key: Uint8Array, vaultWasReplaced: boolean): Promise<string | null> {
  if (await peekPendingChanges(key)) return null;
  if (vaultWasReplaced) {
    await clearPendingChanges();
    return null;
  }

  const keyInPlace = await getVaultKey();
  for (const oldKey of [keyInPlace, await getPreviousVaultKey()]) {
    const changes = oldKey && (await peekPendingChanges(oldKey));
    if (!changes) continue;
    // No old key may still be in place when the queue moves to the new one: if the worker
    // stopped right after that, the next sync would find a queue it can't read, and discard it.
    if (keyInPlace) await retireVaultKey(oldKey);
    await writePendingChanges(key, changes, null);
    return null;
  }

  const { pendingCount } = await getSyncStatus();
  const waiting = pendingCount === 1 ? '1 change' : `${pendingCount} changes`;
  return (
    `This device has ${waiting} waiting to sync, saved under your previous master password. ` +
    'Enter that one first, then the new one, and nothing is lost. ' +
    'If you no longer know it, disconnecting your storage and connecting it again gives those changes up.'
  );
}

/**
 * Locks the vault by clearing the derived key from session storage.
 */
export async function lockVault(): Promise<void> {
  await clearVaultKeys();
}

/** Whether the vault is locked because its master password was changed somewhere else (see lockOutIfKeyReplaced()). */
export async function wasPasswordChanged(): Promise<boolean> {
  return !(await isVaultUnlocked()) && (await getPreviousVaultKey()) !== null;
}

export async function isVaultUnlocked(): Promise<boolean> {
  const key = await getVaultKey();
  return key !== null;
}

/**
 * Whether a vault has ever been created on the active provider — distinguishes
 * "needs to create one" from "needs to unlock an existing one". SyncProvider
 * has no lightweight metadata call, so this
 * fetches the full vault just to check existence; acceptable given vault size.
 * Falls back to the offline cache if the provider is unreachable.
 */
export async function vaultExists(): Promise<boolean> {
  const provider = await getActiveProvider();
  if (provider) {
    try {
      const vault = await provider.getVault();
      return vault !== null;
    } catch (error) {
      console.warn('vaultExists(): provider unreachable, falling back to cache.', errorName(error));
    }
  }

  const cached = await getCachedVaultBlob();
  return cached !== null;
}

/**
 * The vault's items as this device should show them: the provider's copy (or the
 * offline cache), with any changes still waiting to sync applied on top — so a
 * credential saved offline can be seen, copied, and autofilled straight away.
 */
export async function getVaultItems(): Promise<{ success: boolean; data?: VaultItem[]; error?: string }> {
  const key = await getVaultKey();
  if (!key) return { success: false, error: 'Vault is locked.' };

  const cached = await getCachedVaultBlob();
  let live: VaultPayload | null = null;
  let providerReachable = false;

  const provider = await getActiveProvider();
  if (provider) {
    try {
      live = await readVault(provider);
      providerReachable = true;
    } catch (error) {
      console.warn('getVaultItems(): provider unreachable, falling back to cache.', errorName(error));
    }
  }

  let items: VaultItem[] = [];
  const vault = live ?? cached;
  if (vault) {
    try {
      items = await decryptItems(key, vault.encryptedVault);
    } catch {
      // Only what the provider holds right now can say the key was replaced; a cached copy may just be old.
      const cause = vault === live ? await withSyncLock(() => lockOutIfKeyReplaced(key, vault)) : UNREADABLE;
      return cause === null ? getVaultItems() : { success: false, error: cause };
    }
  }
  if (live) cacheInBackground(key, live, cached);

  // Not readPendingChanges(): outside withSyncLock(), the queue may already belong to a newer key than this one.
  const pending = (await peekPendingChanges(key)) ?? [];
  // The provider just answered, so changes waiting on it can go now. Not awaited:
  // this read shouldn't pay for a write.
  if (pending.length > 0 && providerReachable) syncInBackground();

  return { success: true, data: pending.reduce(applyChange, items) };
}

/**
 * The same items from this device's own copy alone, for callers that can't wait on
 * the network. Null if the vault is locked or that copy can't be used.
 */
export async function getCachedVaultItems(): Promise<VaultItem[] | null> {
  const key = await getVaultKey();
  if (!key) return null;

  // The queue first: a save updates the cache before it empties the queue, so in this order it can't be missed.
  const pending = (await peekPendingChanges(key)) ?? [];
  const cached = await getCachedVaultBlob();
  if (!cached) return null;
  try {
    return pending.reduce(applyChange, await decryptItems(key, cached.encryptedVault));
  } catch {
    return null;
  }
}

/**
 * Keeps a vault that was just read, and opened with `key`, as this device's
 * offline copy — unless a save, an import or a password change replaced that copy
 * (`cachedBefore`) while the read was on its way, since the read is then the older one.
 */
function cacheInBackground(key: Uint8Array, live: VaultPayload, cachedBefore: VaultPayload | null): void {
  withSyncLock(async () => {
    const cached = await getCachedVaultBlob();
    if (live.encryptedVault === cached?.encryptedVault || cached?.encryptedVault !== cachedBefore?.encryptedVault) return;
    if (!(await isCurrentKey(key))) return;
    await setCachedVaultBlob(live.encryptedVault, live.vaultVersion, live.vaultSalt);
  }).catch((error) => console.warn('cacheInBackground(): could not update the offline copy.', errorName(error)));
}

async function isCurrentKey(key: Uint8Array): Promise<boolean> {
  const current = await getVaultKey();
  return current !== null && current.length === key.length && current.every((byte, index) => byte === key[index]);
}

/** Base64 long enough to hold a nonce and an authentication tag, which is what encryptVault() always produces. */
const ENCRYPTED_BLOB = /^[A-Za-z0-9+/]{54,}={0,2}$/;

/**
 * Decides what it means that the vault the provider just returned didn't open with
 * `key`, and locks the vault if that key is no longer the right one. Returns the
 * reason for the user, or null if the key itself has since been replaced or cleared
 * on this device, in which case the read was simply too early. Must run inside
 * withSyncLock(), so it can't mistake this device's own password change for one.
 *
 * - The same vault (its salt never changes) under a new key: the master password
 *   was changed. The old key is kept aside for the changes not sent yet.
 * - A different vault: one was imported over it. Nothing waiting here belongs to
 *   it, so the old key is simply cleared.
 * - Not an encrypted vault at all: a bad answer, which says nothing about the key.
 */
async function lockOutIfKeyReplaced(key: Uint8Array, live: VaultPayload): Promise<string | null> {
  if (!ENCRYPTED_BLOB.test(live.encryptedVault)) return UNREADABLE;
  if (!(await isCurrentKey(key))) return null;
  // It opens after all, so what failed was reading its contents. Locking wouldn't help.
  if (await opens(key, live.encryptedVault)) return UNREADABLE;

  const cached = await getCachedVaultBlob();
  const replaced = cached !== null && cached.vaultSalt !== live.vaultSalt;
  if (replaced) await clearVaultKeys();
  else await retireVaultKey(key);
  broadcastVaultLocked();
  return replaced ? VAULT_REPLACED : PASSWORD_CHANGED;
}

async function decryptItems(key: Uint8Array, encryptedVault: string): Promise<VaultItem[]> {
  const vaultData = JSON.parse(await decryptVault(key, encryptedVault)) as VaultData;
  return vaultData.items || [];
}

/**
 * A single edit to the vault, expressed as intent rather than as a replacement
 * item list. This is what makes retrying a rejected write safe: re-sending a
 * whole array computed from a now-stale read would silently erase whatever
 * another device wrote in the meantime, whereas an intent can be re-applied to
 * freshly fetched state as many times as needed. See docs/ARCHITECTURE.md
 * "Conflict Resolution".
 */
export interface VaultChange {
  upsert?: VaultItem[];
  deleteIds?: string[];
}

/**
 * How many times a write is re-attempted against freshly fetched state before
 * giving up. Conflicts are expected to be rare in single-user, few-device use
 * (docs/PRD.md), so a handful of attempts covers genuine races without letting
 * a persistently contended vault spin.
 */
const MAX_SAVE_ATTEMPTS = 3;

/**
 * Applies a VaultChange to an item list. Pure — no I/O, no crypto — so the
 * merge rules stay directly testable. Deletes run first so that deleting and
 * re-adding the same id in one change ends with the item present.
 */
export function applyChange(items: VaultItem[], change: VaultChange): VaultItem[] {
  let next = items;

  if (change.deleteIds?.length) {
    const doomed = new Set(change.deleteIds);
    next = next.filter((item) => !doomed.has(item.id));
  }

  for (const incoming of change.upsert || []) {
    const index = next.findIndex((item) => item.id === incoming.id);
    next = index === -1 ? [...next, incoming] : next.map((item, i) => (i === index ? incoming : item));
  }

  return next;
}

/**
 * Saves a change. It goes into the offline write queue first (syncQueue.ts), so
 * it's stored before any network call, and then everything queued is sent.
 *
 * - Sent: `synced: true`.
 * - The provider couldn't be reached: still a success, with `synced: false`. The
 *   change stays queued, is already visible through getVaultItems(), and goes out
 *   on a later sync (docs/ARCHITECTURE.md "Offline Synchronization").
 * - Any other failure takes back just this change and reports the error, so the
 *   caller can keep the user's input; changes queued earlier stay queued.
 */
export async function applyVaultChange(change: VaultChange): Promise<{ success: boolean; synced?: boolean; error?: string }> {
  return withSyncLock(async () => {
    // Read in here, not before waiting for the lock: a password change may have been holding it.
    const key = await getVaultKey();
    if (!key) return { success: false, error: 'Vault is locked.' };

    const provider = await getActiveProvider();
    if (!provider) return { success: false, error: 'No storage provider configured.' };

    const queued = [...(await readPendingChanges(key)), change];
    await writePendingChanges(key, queued, null);

    const outcome = await sendChanges(key, provider, queued);
    if (outcome.status === 'failed') {
      await writePendingChanges(key, queued.slice(0, -1), outcome.error);
      return { success: false, error: outcome.error };
    }

    await recordOutcome(key, queued, outcome);
    return { success: true, synced: outcome.status === 'synced' };
  });
}

/**
 * Sends whatever is waiting in the queue — the path for every sync that isn't a
 * save: unlocking, the provider answering a read, the retry alarm, and "Sync
 * now". Both the queue and the vault need the key, so nothing can be sent while
 * the vault is locked; the retry alarm stops instead, and the next unlock picks
 * the queue back up.
 *
 * Repeated failures space the retries out. `retrySoon` starts that over, for a
 * sync the user asked for.
 */
export async function syncPendingChanges({ retrySoon = false } = {}): Promise<SyncStatus> {
  return withSyncLock(async () => {
    const key = await getVaultKey();
    if (!key) {
      cancelSyncRetry();
      return getSyncStatus();
    }

    const provider = await getActiveProvider();
    const changes = await readPendingChanges(key);
    if (provider && changes.length > 0) {
      if (retrySoon) await writePendingChanges(key, changes, null);
      await recordOutcome(key, changes, await sendChanges(key, provider, changes));
    }
    return getSyncStatus();
  });
}

/** For triggers that shouldn't wait on the network. The queue records the outcome either way. */
function syncInBackground(options?: { retrySoon: boolean }): void {
  syncPendingChanges(options).catch((error) =>
    console.warn('syncPendingChanges(): background sync failed.', errorName(error))
  );
}

/**
 * The vault blob with any changes still waiting to sync applied, re-encrypted —
 * so a backup exported while offline isn't missing them.
 */
export async function withPendingChanges(key: Uint8Array, encryptedVault: string): Promise<string> {
  const pending = await peekPendingChanges(key);
  if (!pending) throw new Error('The changes waiting to sync belong to another key.');
  if (pending.length === 0) return encryptedVault;

  const vaultData: VaultData = { items: pending.reduce(applyChange, await decryptItems(key, encryptedVault)) };
  return encryptVault(key, JSON.stringify(vaultData));
}

/** `waiting`: nothing is wrong with the changes, but they can't go yet — the provider can't be reached, or needs a new unlock. */
type SendOutcome = { status: 'synced' } | { status: 'waiting'; error: string } | { status: 'failed'; error: string };

/** Empties the queue once it's sent; otherwise keeps it, with the reason, which also schedules a retry. */
async function recordOutcome(key: Uint8Array, changes: VaultChange[], outcome: SendOutcome): Promise<void> {
  if (outcome.status === 'synced') await clearPendingChanges();
  else await writePendingChanges(key, changes, outcome.error);
}

/**
 * Applies the changes, in order, to the vault as the provider holds it right now
 * and writes the result back as one new version, re-fetching and re-applying on
 * a version conflict rather than surfacing one (docs/API.md "the extension
 * re-fetches and retries").
 *
 * Every attempt starts from a fresh read, never the cache, so another device's
 * concurrent additions always survive — this never writes back an item list
 * assembled from a stale read. It decrypts the stored vault before replacing it,
 * so a vault encrypted under a different master password is refused instead of
 * overwritten. And because the changes are intents, sending the same ones twice
 * (the worker stopping after the write but before the queue was cleared) is
 * harmless.
 */
async function sendChanges(key: Uint8Array, provider: SyncProvider, changes: VaultChange[]): Promise<SendOutcome> {
  for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt++) {
    let current: VaultPayload | null;
    try {
      current = await readVault(provider);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to read the vault.';
      return { status: error instanceof ProviderUnreachableError ? 'waiting' : 'failed', error: message };
    }

    let currentItems: VaultItem[] = [];
    if (current) {
      try {
        currentItems = await decryptItems(key, current.encryptedVault);
      } catch {
        const cause = (await lockOutIfKeyReplaced(key, current)) ?? UNREADABLE;
        // Still encrypted with the old key, which is kept: the next unlock carries these changes over.
        return { status: cause === PASSWORD_CHANGED ? 'waiting' : 'failed', error: cause };
      }
    }

    let encryptedVault: string;
    try {
      const vaultData: VaultData = { items: changes.reduce(applyChange, currentItems) };
      encryptedVault = await encryptVault(key, JSON.stringify(vaultData));
    } catch {
      return { status: 'failed', error: 'Encryption failed.' };
    }

    const vaultVersion = (current?.vaultVersion ?? 0) + 1;
    const result = await provider.updateVault({ encryptedVault, vaultVersion });

    if (result.success) {
      // Every provider stores exactly what it was sent, so the cache can take this
      // without downloading it again.
      if (current) await setCachedVaultBlob(encryptedVault, vaultVersion, current.vaultSalt);
      return { status: 'synced' };
    }

    if (result.error.code === NETWORK_ERROR) return { status: 'waiting', error: result.error.message };
    if (result.error.code !== 'CONFLICT') return { status: 'failed', error: result.error.message || 'Failed to save vault.' };

    console.warn(`sendChanges(): version conflict on attempt ${attempt}, re-fetching and retrying.`);
  }

  return {
    status: 'failed',
    error: 'Sync conflict: the vault kept changing elsewhere while saving. Please refresh and try again.',
  };
}

export type ChangePasswordError = 'INVALID_NEW_PASSWORD' | 'WRONG_PASSWORD' | 'CHANGE_FAILED' | 'CHANGE_UNCONFIRMED';
export type ChangePasswordResult = { success: true } | { success: false; code: ChangePasswordError; error: string };

const NOTHING_CHANGED = 'Nothing was changed.';

/**
 * Re-encrypts the vault under a key derived from a new master password, changes
 * still waiting to sync included, and stores it as one new version.
 *
 * The vaultSalt stays the same. A Local Sync Server ignores a salt sent with an
 * update, so a key derived from a new one would leave a vault nobody could open.
 *
 * The write is the only step that matters: before it nothing has changed, and once
 * it has landed the new password is the right one. What follows on this device only
 * catches up with that, so the worker being stopped at any point is the same as the
 * password having been changed on another device (see lockOutIfKeyReplaced()).
 */
export async function changeMasterPassword(currentPassword: string, newPassword: string): Promise<ChangePasswordResult> {
  if (newPassword.length < MIN_MASTER_PASSWORD_LENGTH) {
    return refuseChange('INVALID_NEW_PASSWORD', `Master password must be at least ${MIN_MASTER_PASSWORD_LENGTH} characters long.`);
  }
  if (newPassword === currentPassword) {
    return refuseChange('INVALID_NEW_PASSWORD', 'The new master password is the same as the current one.');
  }
  return withSyncLock(() => reencryptVault(currentPassword, newPassword));
}

function refuseChange(code: ChangePasswordError, error: string): ChangePasswordResult {
  return { success: false, code, error };
}

interface PasswordKeys {
  current: Uint8Array;
  next: Uint8Array;
}

async function reencryptVault(currentPassword: string, newPassword: string): Promise<ChangePasswordResult> {
  const provider = await getActiveProvider();
  if (!provider) return refuseChange('CHANGE_FAILED', 'No storage provider configured.');

  let keys: PasswordKeys | null = null;
  // Whether the provider ever said it stored the new vault. After that, "nothing was changed" needs proof.
  let acknowledged = false;

  for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt++) {
    // Always the live vault: re-encrypting the cached copy would undo whatever another device saved since.
    let vault: VaultPayload | null;
    try {
      vault = await readVault(provider);
    } catch (error) {
      if (acknowledged) return unconfirmedChange();
      const reason =
        error instanceof ProviderUnreachableError
          ? 'Changing the master password needs a connection to your storage.'
          : errorText(error, 'Failed to read the vault.');
      return refuseChange('CHANGE_FAILED', `${reason} ${NOTHING_CHANGED}`);
    }
    if (!vault) return refuseChange('CHANGE_FAILED', `Your storage has no vault in it. ${NOTHING_CHANGED}`);

    if (keys && (await opens(keys.next, vault.encryptedVault))) {
      // An earlier attempt did land, whatever the provider answered.
      await adoptNewKey(keys.next, vault);
      return { success: true };
    }

    const current: Uint8Array = keys?.current ?? (await deriveVaultKey(currentPassword, vault.vaultSalt));
    if (!(await opens(current, vault.encryptedVault))) {
      if (!keys) return refuseChange('WRONG_PASSWORD', `Your current master password is incorrect. ${NOTHING_CHANGED}`);
      if (acknowledged) return unconfirmedChange();
      return refuseChange('CHANGE_FAILED', 'The vault was replaced on another device at the same time, so its password was not changed from here.');
    }

    const pending = await peekPendingChanges(current);
    if (!pending) {
      return refuseChange(
        'CHANGE_FAILED',
        `Some changes waiting to sync on this device can't be read with this password. ${NOTHING_CHANGED} Lock and unlock the vault, then try again.`
      );
    }

    keys = keys ?? { current, next: await deriveVaultKey(newPassword, vault.vaultSalt) };
    let encryptedVault: string;
    try {
      encryptedVault = await reencrypt(keys, vault.encryptedVault, pending);
    } catch {
      return refuseChange('CHANGE_FAILED', `The vault could not be encrypted with the new password. ${NOTHING_CHANGED}`);
    }

    const changed: VaultPayload = { encryptedVault, vaultVersion: vault.vaultVersion + 1, vaultSalt: vault.vaultSalt };
    const result = await tryUpdate(provider, changed);
    if (!result.success && result.error.code === 'CONFLICT') continue;
    if (!result.success && result.error.code !== NETWORK_ERROR) {
      return refuseChange('CHANGE_FAILED', `${result.error.message || 'Failed to save the vault.'} ${NOTHING_CHANGED}`);
    }
    acknowledged = acknowledged || result.success;

    // Read back even when the provider said yes. Google Drive can't refuse a write that crosses another
    // device's, so that device's save can replace this one a moment later. One extra download on a rare
    // action finds out now, instead of telling the user about a password that opens nothing.
    const opener = await findOpeningKey(provider, keys, result.success ? 1 : CONFIRM_ATTEMPTS);
    if (opener === 'next' || (opener === 'unreachable' && result.success)) {
      await adoptNewKey(keys.next, changed);
      return { success: true };
    }
    if (opener !== 'current') return unconfirmedChange();
    if (!result.success) return refuseChange('CHANGE_FAILED', `Your storage could not be reached. ${NOTHING_CHANGED}`);
    // Another device's save replaced the new vault. The next attempt starts from that save.
  }

  if (acknowledged) return unconfirmedChange();
  return refuseChange('CHANGE_FAILED', `The vault kept changing on another device. ${NOTHING_CHANGED} Please try again.`);
}

/** Everything in the vault is carried over as it is; only the changes waiting to sync are applied to it. */
async function reencrypt(keys: PasswordKeys, encryptedVault: string, pending: VaultChange[]): Promise<string> {
  const vaultData = JSON.parse(await decryptVault(keys.current, encryptedVault)) as VaultData;
  const plaintext = JSON.stringify({ ...vaultData, items: pending.reduce(applyChange, vaultData.items || []) });

  const reencrypted = await encryptVault(keys.next, plaintext);
  // This is about to replace the only copy, so prove it can be read back first.
  if ((await decryptVault(keys.next, reencrypted)) !== plaintext) throw new Error('The re-encrypted vault does not match.');
  return reencrypted;
}

/** An unexpected throw says no more about whether the write landed than a dropped connection does. */
async function tryUpdate(provider: SyncProvider, vault: VaultPayload): Promise<SyncResult> {
  try {
    return await provider.updateVault({ encryptedVault: vault.encryptedVault, vaultVersion: vault.vaultVersion });
  } catch (error) {
    return { success: false, error: { code: NETWORK_ERROR, message: errorText(error, 'Failed to save the vault.') } };
  }
}

const CONFIRM_ATTEMPTS = 2;
const CONFIRM_DELAY_MS = 2000;

/** Which key opens the vault the provider holds now. Asks again after a pause, since a write that seemed lost can still arrive. */
async function findOpeningKey(
  provider: SyncProvider,
  keys: PasswordKeys,
  attempts: number
): Promise<'next' | 'current' | 'neither' | 'unreachable'> {
  let answer: 'current' | 'neither' | 'unreachable' = 'unreachable';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, CONFIRM_DELAY_MS));
    try {
      const vault = await readVault(provider);
      if (vault && (await opens(keys.next, vault.encryptedVault))) return 'next';
      answer = vault && (await opens(keys.current, vault.encryptedVault)) ? 'current' : 'neither';
    } catch {
      // Unreachable this time; an earlier answer still stands.
    }
  }
  return answer;
}

/**
 * Brings this device in line with a password change that has landed. Stopping
 * after any of these steps loses nothing: the vault holds every queued change by
 * now, so a queue left behind can be discarded or sent again.
 *
 * The key comes first because with it in place everything online already works, and
 * the rest puts itself right. It's only replaced, never added: a vault that was
 * locked, or that the user locked while this ran, stays locked.
 */
async function adoptNewKey(key: Uint8Array, vault: VaultPayload): Promise<void> {
  if (await isVaultUnlocked()) await setVaultKey(key);
  await clearPendingChanges();
  await setCachedVaultBlob(vault.encryptedVault, vault.vaultVersion, vault.vaultSalt);
}

/** The key, the queue and the offline copy are left as they were: whichever password turns out to be right can still use them. */
function unconfirmedChange(): ChangePasswordResult {
  return refuseChange('CHANGE_UNCONFIRMED', CHANGE_UNCONFIRMED_MESSAGE);
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
