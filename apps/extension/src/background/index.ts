import type { BackgroundMessage, BackgroundResponse, ContentScriptMessage, ExtensionPageMessage, FillCredential } from './messages';
import { contentScriptSender, isContentScriptMessage, isExtensionPage, type ContentScriptSender } from './senders';
import {
  createVault,
  unlockVault,
  lockVault,
  isVaultUnlocked,
  wasPasswordChanged,
  broadcastVaultLocked,
  vaultExists,
  getVaultItems,
  applyVaultChange,
  syncPendingChanges,
  changeMasterPassword,
} from './vaultManager';
import { getSyncStatus, clearPendingChanges, withSyncLock, SYNC_RETRY_ALARM } from './syncQueue';
import { findMatchingCredentials, getCredentialForFill } from './autofill';
import {
  noteUsername,
  stashLogin,
  peekPendingLogin,
  savePendingLogin,
  dismissPendingLogin,
  dropTabLogins,
  dropExpiredLogins,
  PENDING_LOGIN_ALARM,
} from './pendingLogins';
import {
  getActiveProviderId,
  initiatePairing,
  clearLocalConfig,
  getLocalConfig,
  connectGoogleDrive,
  clearGoogleDriveConfig,
  connectDropbox,
  clearDropboxConfig,
} from '../providers';
import { errorName } from '../providers/errors';
import { exportVault, importVault } from '../services/exportImport';
import { copyToClipboard } from './clipboard';
import { clearVaultKeys } from '../storage/sessionStorage';
import { clearCachedVaultBlob } from '../storage/localStorage';
import './bridge';

// Note: Ensure manifest.json "background.service_worker" points to the compiled output of this file.

/**
 * Force-closes any open vault.html tab when the storage provider changes — that
 * tab's whole context (which provider, which decrypted vault) is now stale, and
 * closing it outright is simpler and more reliable than asking it to update itself:
 * it works even if that tab is still running an older build of the extension's
 * JS than the one that just ran this code (confirmed happening in practice —
 * reloading the extension does not refresh the JS already running in a tab that
 * was open before the reload).
 */
async function closeOpenVaultTabs(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.query) return;
  const tabs = await chrome.tabs.query({ url: `${chrome.runtime.getURL('vault.html')}*` });
  const tabIds = tabs.map((tab) => tab.id).filter((id): id is number => id !== undefined);
  if (tabIds.length > 0) await chrome.tabs.remove(tabIds);
}

/**
 * By default a content script, which runs in the web page's own process, can read
 * chrome.storage.local: the provider tokens and the encrypted vault. Called on every
 * start, and best-effort, since the worker has to run either way.
 */
async function restrictStorageAccess(): Promise<void> {
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch (error) {
    console.warn('Could not restrict storage access.', errorName(error));
  }
}

if (typeof chrome !== 'undefined' && chrome.storage) void restrictStorageAccess();

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message: BackgroundMessage, sender, sendResponse) => {
    handleMessage(message, sender).then(sendResponse);
    return true; // keep the message channel open for the async response
  });
}

// Registered at the top level so the alarms can wake a stopped service worker.
if (typeof chrome !== 'undefined' && chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === SYNC_RETRY_ALARM) {
      syncPendingChanges().catch((error) => console.warn('Retry alarm: sync failed.', errorName(error)));
    }
    if (alarm.name === PENDING_LOGIN_ALARM) {
      dropExpiredLogins().catch((error) => console.warn('Could not drop expired logins.', errorName(error)));
    }
  });
}

if (typeof chrome !== 'undefined' && chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    dropTabLogins(tabId).catch((error) => console.warn("Could not drop a closed tab's login.", errorName(error)));
  });
}

/** Who sent a message decides what it may ask for: see senders.ts. */
export async function handleMessage(message: BackgroundMessage, sender: chrome.runtime.MessageSender): Promise<BackgroundResponse> {
  try {
    if (isContentScriptMessage(message)) {
      const page = contentScriptSender(sender);
      return page ? await handleContentScriptMessage(message, page) : FORBIDDEN;
    }
    return isExtensionPage(sender) ? await handleExtensionPageMessage(message) : FORBIDDEN;
  } catch (error) {
    console.error('Background worker error handling message:', message?.type, errorName(error));
    return { success: false, error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' } };
  }
}

const FORBIDDEN: BackgroundResponse = {
  success: false,
  error: { code: 'FORBIDDEN', message: 'This page is not allowed to do that.' },
};

/** Something else in the page's process can send anything here, and a saved login ends up in the vault. */
function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

async function handleContentScriptMessage(message: ContentScriptMessage, { tabId, origin }: ContentScriptSender): Promise<BackgroundResponse> {
  switch (message.type) {
    case 'FIND_MATCHING_CREDENTIALS':
      return findMatchingCredentials(origin);
    case 'GET_CREDENTIAL_FOR_FILL': {
      const answer = await getCredentialForFill(message.id, origin);
      if (answer.success) {
        // A change-password page often shows no username, and this says whose password it's about to change.
        const { username } = answer.data as FillCredential;
        await noteUsername(tabId, origin, username).catch((error) => console.warn('Could not note a username.', errorName(error)));
      }
      return answer;
    }
    case 'NOTE_USERNAME': {
      const username = asText(message.username);
      if (username) await noteUsername(tabId, origin, username);
      return { success: true };
    }
    case 'STASH_PENDING_CREDENTIAL':
      await stashLogin(tabId, origin, asText(message.username), asText(message.password));
      return { success: true };
    case 'PEEK_PENDING_CREDENTIAL':
      return { success: true, data: await peekPendingLogin(tabId) };
    case 'SAVE_PENDING_CREDENTIAL':
      return savePendingLogin(tabId);
    case 'DISMISS_PENDING_CREDENTIAL':
      await dismissPendingLogin(tabId);
      return { success: true };
  }
}

async function handleExtensionPageMessage(message: ExtensionPageMessage): Promise<BackgroundResponse> {
  switch (message.type) {
    case 'CREATE_VAULT': {
      const result = await createVault(message.masterPassword);
      if (result.success) return { success: true };
      return { success: false, error: { code: 'CREATE_VAULT_FAILED', message: result.error || 'Failed to create vault.' } };
    }
    case 'UNLOCK_VAULT': {
      const result = await unlockVault(message.masterPassword);
      if (result.success) return { success: true };
      return { success: false, error: { code: 'UNLOCK_FAILED', message: result.error || 'Failed to unlock vault.' } };
    }
    case 'LOCK_VAULT': {
      await lockVault();
      broadcastVaultLocked();
      return { success: true };
    }
    case 'CHANGE_MASTER_PASSWORD': {
      const result = await changeMasterPassword(message.currentPassword, message.newPassword);
      if (result.success) return { success: true };
      return { success: false, error: { code: result.code, message: result.error } };
    }
    case 'GET_VAULT_LOCK_STATUS': {
      return { success: true, data: { unlocked: await isVaultUnlocked(), passwordChanged: await wasPasswordChanged() } };
    }
    case 'GET_VAULT_EXISTS': {
      const exists = await vaultExists();
      return { success: true, data: { exists } };
    }
    case 'GET_VAULT_ITEMS': {
      const result = await getVaultItems();
      if (result.success) return { success: true, data: result.data };
      return { success: false, error: { code: 'GET_ITEMS_FAILED', message: result.error || 'Failed to get vault items.' } };
    }
    case 'SAVE_VAULT_CHANGE': {
      const result = await applyVaultChange(message.change);
      if (result.success) return { success: true, data: { synced: Boolean(result.synced) } };
      return { success: false, error: { code: 'SAVE_ITEMS_FAILED', message: result.error || 'Failed to save vault items.' } };
    }
    case 'GET_SYNC_STATUS': {
      const status = await getSyncStatus();
      return { success: true, data: { ...status, providerId: await getActiveProviderId() } };
    }
    case 'SYNC_NOW': {
      const status = await syncPendingChanges({ retrySoon: true });
      return { success: true, data: { ...status, providerId: await getActiveProviderId() } };
    }
    case 'GET_SETUP_STATE': {
      const providerId = await getActiveProviderId();
      const config = providerId === 'local' ? await getLocalConfig() : null;
      return { success: true, data: { providerId, baseUrl: config?.baseUrl ?? null } };
    }
    case 'SET_LOCAL_PROVIDER': {
      const result = await initiatePairing(message.baseUrl);
      if (result.success) return { success: true };
      return { success: false, error: { code: 'PAIRING_FAILED', message: result.error || 'Failed to pair with the Local Sync Server.' } };
    }
    case 'CONNECT_GOOGLE_DRIVE': {
      const result = await connectGoogleDrive();
      if (result.success) return { success: true };
      return { success: false, error: { code: 'GOOGLE_DRIVE_CONNECT_FAILED', message: result.error || 'Failed to connect to Google Drive.' } };
    }
    case 'CONNECT_DROPBOX': {
      const result = await connectDropbox();
      if (result.success) return { success: true };
      return { success: false, error: { code: 'DROPBOX_CONNECT_FAILED', message: result.error || 'Failed to connect to Dropbox.' } };
    }
    case 'CLEAR_PROVIDER': {
      // The keys go at once. The rest waits for any sync under way, which could otherwise
      // write the old vault's data back after it was cleared.
      await clearVaultKeys();
      await withSyncLock(async () => {
        await clearVaultKeys();
        await clearLocalConfig();
        await clearGoogleDriveConfig();
        await clearDropboxConfig();
        await clearCachedVaultBlob();
        // Changes still waiting belong to the vault being disconnected from; the
        // confirm dialog before this warned how many would be lost.
        await clearPendingChanges();
      });
      await closeOpenVaultTabs();
      return { success: true };
    }
    case 'EXPORT_VAULT': {
      const result = await exportVault();
      if (result.success) return { success: true, data: result.data };
      return { success: false, error: { code: 'EXPORT_FAILED', message: result.error || 'Failed to export vault.' } };
    }
    case 'IMPORT_VAULT': {
      const result = await importVault(message.fileContents, message.masterPassword);
      if (result.success) return { success: true };
      return { success: false, error: { code: 'IMPORT_FAILED', message: result.error || 'Failed to import vault.' } };
    }
    case 'COPY_TO_CLIPBOARD': {
      const result = await copyToClipboard(message.text);
      if (result.success) return { success: true };
      return { success: false, error: { code: 'CLIPBOARD_WRITE_FAILED', message: 'Failed to copy to clipboard.' } };
    }
    default:
      return { success: false, error: { code: 'UNKNOWN_MESSAGE', message: 'Unrecognized message type.' } };
  }
}
