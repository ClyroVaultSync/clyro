import { deriveVaultKey, decryptVault } from '@clyro/crypto';
import { getVaultKey, setVaultKey } from '../storage/sessionStorage';
import { getCachedVaultBlob, setCachedVaultBlob } from '../storage/localStorage';
import { getActiveProvider } from '../providers';
import { ProviderUnreachableError } from '../providers/errors';
import { readVault, withPendingChanges } from '../background/vaultManager';
import { clearPendingChanges, getSyncStatus, withSyncLock } from '../background/syncQueue';
import type { SyncProvider, VaultPayload } from '@clyro/shared-types';

/**
 * The .clyro export file shape. Every field is already encrypted or non-secret
 * (docs/ARCHITECTURE.md → "Export / Import") — this is the vault's only
 * recovery path and the only way to move it between storage providers.
 */
export interface VaultExportFile {
  version: 1;
  encryptedVault: string;
  vaultVersion: number;
  vaultSalt: string;
  exportedAt: string;
}

export function buildExportFile(encryptedVault: string, vaultVersion: number, vaultSalt: string): VaultExportFile {
  return { version: 1, encryptedVault, vaultVersion, vaultSalt, exportedAt: new Date().toISOString() };
}

export function parseExportFile(raw: string): VaultExportFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Not a valid Clyro vault export file.');
  }

  const file = parsed as Partial<VaultExportFile>;
  if (
    file?.version !== 1 ||
    typeof file.encryptedVault !== 'string' ||
    typeof file.vaultVersion !== 'number' ||
    typeof file.vaultSalt !== 'string'
  ) {
    throw new Error('Not a valid Clyro vault export file.');
  }

  return file as VaultExportFile;
}

/**
 * Reads the current vault (provider, falling back to cache) and packages it for
 * download — including any changes still waiting to sync, which exist nowhere
 * else yet. Merging those in needs the vault key, so while changes are waiting,
 * exporting needs the vault unlocked.
 */
export async function exportVault(): Promise<{ success: boolean; data?: VaultExportFile; error?: string }> {
  const { pendingCount } = await getSyncStatus();
  const key = await getVaultKey();
  if (pendingCount > 0 && !key) {
    const changes = pendingCount === 1 ? '1 change' : `${pendingCount} changes`;
    return { success: false, error: `Unlock the vault first, so the ${changes} waiting to sync are included in the backup.` };
  }

  const provider = await getActiveProvider();
  let vault: VaultPayload | null = null;

  if (provider) {
    try {
      vault = await readVault(provider);
    } catch {
      // fall through to cache
    }
  }

  if (!vault) {
    vault = await getCachedVaultBlob();
  }

  if (!vault) return { success: false, error: 'No vault to export.' };

  let encryptedVault = vault.encryptedVault;
  if (pendingCount > 0 && key) {
    try {
      encryptedVault = await withPendingChanges(key, vault.encryptedVault);
    } catch {
      return { success: false, error: 'Failed to decrypt vault contents.' };
    }
  }

  return { success: true, data: buildExportFile(encryptedVault, vault.vaultVersion, vault.vaultSalt) };
}

/**
 * Verifies the master password against the export file's own vaultSalt before
 * touching the active provider, then replaces whatever vault the provider
 * currently holds (this is also how a storage-provider switch happens) and
 * unlocks with the now-verified key.
 */
export async function importVault(rawFileContents: string, masterPassword: string): Promise<{ success: boolean; error?: string }> {
  let file: VaultExportFile;
  try {
    file = parseExportFile(rawFileContents);
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Not a valid Clyro vault export file.' };
  }

  const key = await deriveVaultKey(masterPassword, file.vaultSalt);
  try {
    await decryptVault(key, file.encryptedVault);
  } catch {
    return { success: false, error: 'Incorrect master password for this export file.' };
  }

  return withSyncLock(async () => {
    const provider = await getActiveProvider();
    if (!provider) return { success: false, error: 'No storage provider configured.' };

    const imported: VaultPayload = {
      encryptedVault: file.encryptedVault,
      vaultVersion: file.vaultVersion,
      vaultSalt: file.vaultSalt,
    };
    const error = await replaceStoredVault(provider, imported);
    if (error) return { success: false, error };

    // Anything still queued was made against the vault this import just replaced.
    await clearPendingChanges();
    await setCachedVaultBlob(imported.encryptedVault, imported.vaultVersion, imported.vaultSalt);
    await setVaultKey(key);
    return { success: true };
  });
}

const COPY_ON_THIS_DEVICE =
  'This device still has an encrypted copy of it: open Clyro Settings and use "Export Encrypted Vault" now, before doing anything else.';

/**
 * Puts `imported` in place of the vault the provider holds. Returns what went
 * wrong, or null. A provider has no "replace": the old vault is deleted and the
 * new one created, so the old one is kept in the offline cache for the moment
 * the provider holds neither, and put back if the second half fails.
 */
async function replaceStoredVault(provider: SyncProvider, imported: VaultPayload): Promise<string | null> {
  let existing: VaultPayload | null;
  try {
    existing = await readVault(provider);
  } catch (error) {
    // "Can't be read" is not "there isn't one": there may be a vault here the user would lose.
    const reason = error instanceof ProviderUnreachableError ? error.message : 'Could not check your storage for an existing vault.';
    return `${reason} Nothing was changed.`;
  }

  if (existing) {
    await setCachedVaultBlob(existing.encryptedVault, existing.vaultVersion, existing.vaultSalt);
    const deleted = await provider.deleteVault();
    if (!deleted.success) {
      // An unanswered delete can still have worked, so what the storage holds decides.
      const stored = await storedVault(provider);
      const reason = deleted.error.message || 'Failed to replace the existing vault.';
      if (stored === 'unknown') return `${reason} Your previous vault may already have been removed. ${COPY_ON_THIS_DEVICE}`;
      if (stored) return `${reason} Nothing was changed.`;
    }
  }

  const failure = await createVaultIn(provider, imported);
  if (!failure || !existing) return failure;

  return (await createVaultIn(provider, existing))
    ? `${failure} Your previous vault could not be put back either. ${COPY_ON_THIS_DEVICE}`
    : `${failure} Your previous vault was put back, so nothing was changed.`;
}

/** Returns why the vault isn't stored, or null if it is. An unanswered create can still have worked, so that's checked. */
async function createVaultIn(provider: SyncProvider, vault: VaultPayload): Promise<string | null> {
  const created = await provider.createVault(vault);
  if (created.success) return null;

  const stored = await storedVault(provider);
  if (stored !== 'unknown' && stored?.encryptedVault === vault.encryptedVault) return null;
  return created.error.message || 'Failed to import vault.';
}

async function storedVault(provider: SyncProvider): Promise<VaultPayload | null | 'unknown'> {
  try {
    return await readVault(provider);
  } catch {
    return 'unknown';
  }
}
