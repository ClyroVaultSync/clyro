import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { handleMessage as handleMessageFrom } from './index';
import {
  createVault,
  unlockVault,
  lockVault,
  isVaultUnlocked,
  vaultExists,
  getVaultItems,
  applyVaultChange,
  syncPendingChanges,
  changeMasterPassword,
  wasPasswordChanged,
  broadcastVaultLocked,
} from './vaultManager';
import { getSyncStatus, clearPendingChanges } from './syncQueue';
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
import { exportVault, importVault } from '../services/exportImport';
import { clearVaultKeys } from '../storage/sessionStorage';
import { clearCachedVaultBlob } from '../storage/localStorage';
import { findMatchingCredentials, getCredentialForFill } from './autofill';
import { noteUsername, stashLogin, peekPendingLogin, savePendingLogin, dismissPendingLogin } from './pendingLogins';
import type { BackgroundMessage } from './messages';
import messagesSource from './messages.ts?raw';

vi.mock('./vaultManager', () => ({
  createVault: vi.fn(),
  unlockVault: vi.fn(),
  lockVault: vi.fn(),
  isVaultUnlocked: vi.fn(),
  vaultExists: vi.fn(),
  getVaultItems: vi.fn(),
  applyVaultChange: vi.fn(),
  syncPendingChanges: vi.fn(),
  changeMasterPassword: vi.fn(),
  wasPasswordChanged: vi.fn(),
  broadcastVaultLocked: vi.fn(),
}));

vi.mock('./syncQueue', () => ({
  getSyncStatus: vi.fn(),
  clearPendingChanges: vi.fn(),
  withSyncLock: vi.fn((task: () => Promise<unknown>) => task()),
  SYNC_RETRY_ALARM: 'clyro-sync-retry',
}));

vi.mock('./autofill', () => ({
  findMatchingCredentials: vi.fn(),
  getCredentialForFill: vi.fn().mockResolvedValue({ success: false, error: { code: 'NOT_FOUND', message: '' } }),
}));

vi.mock('./pendingLogins', () => ({
  noteUsername: vi.fn().mockResolvedValue(undefined),
  stashLogin: vi.fn(),
  peekPendingLogin: vi.fn(),
  savePendingLogin: vi.fn(),
  dismissPendingLogin: vi.fn(),
  dropTabLogins: vi.fn(),
  dropExpiredLogins: vi.fn(),
  PENDING_LOGIN_ALARM: 'clyro-pending-login-expiry',
}));

vi.mock('../providers', () => ({
  getActiveProviderId: vi.fn(),
  initiatePairing: vi.fn(),
  clearLocalConfig: vi.fn(),
  getLocalConfig: vi.fn(),
  connectGoogleDrive: vi.fn(),
  clearGoogleDriveConfig: vi.fn(),
  connectDropbox: vi.fn(),
  clearDropboxConfig: vi.fn(),
}));

vi.mock('../services/exportImport', () => ({
  exportVault: vi.fn(),
  importVault: vi.fn(),
}));

vi.mock('../storage/sessionStorage', () => ({
  clearVaultKeys: vi.fn(),
}));

vi.mock('../storage/localStorage', () => ({
  clearCachedVaultBlob: vi.fn(),
}));

vi.mock('./bridge', () => ({}));

global.chrome = {
  runtime: {
    id: 'test-id',
    sendMessage: vi.fn().mockResolvedValue(undefined),
    getURL: vi.fn((path: string) => `chrome-extension://test-id/${path}`),
  },
  tabs: {
    query: vi.fn().mockResolvedValue([]),
    remove: vi.fn().mockResolvedValue(undefined),
  },
// eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any;

type Sender = chrome.runtime.MessageSender;
const tab = { id: 5 } as chrome.tabs.Tab;

const popup: Sender = { id: 'test-id', origin: 'chrome-extension://test-id', url: 'chrome-extension://test-id/index.html' };
const contentScript: Sender = { id: 'test-id', origin: 'https://example.com', url: 'https://example.com/login', tab, frameId: 0 };

const handleMessage = (message: BackgroundMessage) => handleMessageFrom(message, popup);

describe('Background message routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('UNLOCK_VAULT routes correctly on success', async () => {
    (unlockVault as Mock).mockResolvedValue({ success: true });

    const response = await handleMessage({ type: 'UNLOCK_VAULT', masterPassword: 'test' });

    expect(unlockVault).toHaveBeenCalledWith('test');
    expect(response).toEqual({ success: true });
  });

  it('UNLOCK_VAULT routes correctly on failure', async () => {
    (unlockVault as Mock).mockResolvedValue({ success: false, error: 'Bad password' });

    const response = await handleMessage({ type: 'UNLOCK_VAULT', masterPassword: 'test' });

    expect(unlockVault).toHaveBeenCalledWith('test');
    expect(response).toEqual({ success: false, error: { code: 'UNLOCK_FAILED', message: 'Bad password' } });
  });

  it('unknown message type returns an error rather than crashing', async () => {
    const response = await handleMessage({ type: 'UNKNOWN_TYPE' } as unknown as BackgroundMessage);

    expect(response).toEqual({ success: false, error: { code: 'UNKNOWN_MESSAGE', message: 'Unrecognized message type.' } });
  });

  it('CREATE_VAULT routes correctly on success', async () => {
    (createVault as Mock).mockResolvedValue({ success: true });

    const response = await handleMessage({ type: 'CREATE_VAULT', masterPassword: 'test' });

    expect(createVault).toHaveBeenCalledWith('test');
    expect(response).toEqual({ success: true });
  });

  it('CREATE_VAULT routes correctly on failure', async () => {
    (createVault as Mock).mockResolvedValue({ success: false, error: 'A vault already exists on this storage provider.' });

    const response = await handleMessage({ type: 'CREATE_VAULT', masterPassword: 'test' });

    expect(response).toEqual({
      success: false,
      error: { code: 'CREATE_VAULT_FAILED', message: 'A vault already exists on this storage provider.' },
    });
  });

  it('GET_VAULT_EXISTS reflects vaultExists()', async () => {
    (vaultExists as Mock).mockResolvedValue(true);

    const response = await handleMessage({ type: 'GET_VAULT_EXISTS' });

    expect(response).toEqual({ success: true, data: { exists: true } });
  });

  it('GET_VAULT_ITEMS routes correctly on success', async () => {
    (getVaultItems as Mock).mockResolvedValue({ success: true, data: [] });

    const response = await handleMessage({ type: 'GET_VAULT_ITEMS' });

    expect(response).toEqual({ success: true, data: [] });
  });

  it('SAVE_VAULT_CHANGE forwards the change through unchanged', async () => {
    (applyVaultChange as Mock).mockResolvedValue({ success: true, synced: true });
    const change = { upsert: [], deleteIds: ['gone'] };

    const response = await handleMessage({ type: 'SAVE_VAULT_CHANGE', change });

    expect(applyVaultChange).toHaveBeenCalledWith(change);
    expect(response).toEqual({ success: true, data: { synced: true } });
  });

  it('SAVE_VAULT_CHANGE reports a change kept on this device as a success that has not synced', async () => {
    (applyVaultChange as Mock).mockResolvedValue({ success: true, synced: false });

    const response = await handleMessage({ type: 'SAVE_VAULT_CHANGE', change: { deleteIds: ['gone'] } });

    expect(response).toEqual({ success: true, data: { synced: false } });
  });

  it('GET_SYNC_STATUS reports what is waiting, and for which provider', async () => {
    (getSyncStatus as Mock).mockResolvedValue({ pendingCount: 2, lastError: 'Could not reach Google Drive.' });
    (getActiveProviderId as Mock).mockResolvedValue('google-drive');

    const response = await handleMessage({ type: 'GET_SYNC_STATUS' });

    expect(response).toEqual({
      success: true,
      data: { pendingCount: 2, lastError: 'Could not reach Google Drive.', providerId: 'google-drive' },
    });
  });

  it('SYNC_NOW runs a sync and reports the resulting status', async () => {
    (syncPendingChanges as Mock).mockResolvedValue({ pendingCount: 0, lastError: null });
    (getActiveProviderId as Mock).mockResolvedValue('dropbox');

    const response = await handleMessage({ type: 'SYNC_NOW' });

    expect(syncPendingChanges).toHaveBeenCalledWith({ retrySoon: true });
    expect(response).toEqual({ success: true, data: { pendingCount: 0, lastError: null, providerId: 'dropbox' } });
  });

  it('GET_VAULT_LOCK_STATUS says when a changed master password is what locked it', async () => {
    (isVaultUnlocked as Mock).mockResolvedValue(false);
    (wasPasswordChanged as Mock).mockResolvedValue(true);

    expect(await handleMessage({ type: 'GET_VAULT_LOCK_STATUS' })).toEqual({
      success: true,
      data: { unlocked: false, passwordChanged: true },
    });
  });

  it('CHANGE_MASTER_PASSWORD passes both passwords on, and the reason back', async () => {
    const message = { type: 'CHANGE_MASTER_PASSWORD', currentPassword: 'old', newPassword: 'new' } as const;
    (changeMasterPassword as Mock).mockResolvedValueOnce({ success: true });
    expect(await handleMessage(message)).toEqual({ success: true });
    expect(changeMasterPassword).toHaveBeenCalledWith('old', 'new');

    (changeMasterPassword as Mock).mockResolvedValueOnce({ success: false, code: 'WRONG_PASSWORD', error: 'No.' });
    expect(await handleMessage(message)).toEqual({ success: false, error: { code: 'WRONG_PASSWORD', message: 'No.' } });
  });

  it('GET_SETUP_STATE reports no provider when none is configured', async () => {
    (getActiveProviderId as Mock).mockResolvedValue(null);

    const response = await handleMessage({ type: 'GET_SETUP_STATE' });

    expect(response).toEqual({ success: true, data: { providerId: null, baseUrl: null } });
  });

  it('GET_SETUP_STATE includes the base URL for a configured Local provider', async () => {
    (getActiveProviderId as Mock).mockResolvedValue('local');
    (getLocalConfig as Mock).mockResolvedValue({ baseUrl: 'http://localhost:8080', pairingToken: 't' });

    const response = await handleMessage({ type: 'GET_SETUP_STATE' });

    expect(response).toEqual({ success: true, data: { providerId: 'local', baseUrl: 'http://localhost:8080' } });
  });

  it('SET_LOCAL_PROVIDER pairs successfully', async () => {
    (initiatePairing as Mock).mockResolvedValue({ success: true });

    const response = await handleMessage({ type: 'SET_LOCAL_PROVIDER', baseUrl: 'http://localhost:8080' });

    expect(initiatePairing).toHaveBeenCalledWith('http://localhost:8080');
    expect(response).toEqual({ success: true });
  });

  it('SET_LOCAL_PROVIDER surfaces a pairing failure', async () => {
    (initiatePairing as Mock).mockResolvedValue({ success: false, error: 'Could not reach the Local Sync Server.' });

    const response = await handleMessage({ type: 'SET_LOCAL_PROVIDER', baseUrl: 'http://localhost:8080' });

    expect(response).toEqual({
      success: false,
      error: { code: 'PAIRING_FAILED', message: 'Could not reach the Local Sync Server.' },
    });
  });

  it('CONNECT_GOOGLE_DRIVE connects successfully', async () => {
    (connectGoogleDrive as Mock).mockResolvedValue({ success: true });

    const response = await handleMessage({ type: 'CONNECT_GOOGLE_DRIVE' });

    expect(connectGoogleDrive).toHaveBeenCalled();
    expect(response).toEqual({ success: true });
  });

  it('CONNECT_GOOGLE_DRIVE surfaces a connect failure', async () => {
    (connectGoogleDrive as Mock).mockResolvedValue({ success: false, error: 'User cancelled.' });

    const response = await handleMessage({ type: 'CONNECT_GOOGLE_DRIVE' });

    expect(response).toEqual({
      success: false,
      error: { code: 'GOOGLE_DRIVE_CONNECT_FAILED', message: 'User cancelled.' },
    });
  });

  it('CONNECT_DROPBOX connects successfully', async () => {
    (connectDropbox as Mock).mockResolvedValue({ success: true });

    const response = await handleMessage({ type: 'CONNECT_DROPBOX' });

    expect(connectDropbox).toHaveBeenCalled();
    expect(response).toEqual({ success: true });
  });

  it('CONNECT_DROPBOX surfaces a connect failure', async () => {
    (connectDropbox as Mock).mockResolvedValue({ success: false, error: 'User cancelled.' });

    const response = await handleMessage({ type: 'CONNECT_DROPBOX' });

    expect(response).toEqual({
      success: false,
      error: { code: 'DROPBOX_CONNECT_FAILED', message: 'User cancelled.' },
    });
  });

  it('CLEAR_PROVIDER clears all provider configs, vault key, cache, and queued changes, and closes open vault tabs', async () => {
    (chrome.tabs.query as Mock).mockResolvedValueOnce([{ id: 42 }, { id: 43 }]);

    const response = await handleMessage({ type: 'CLEAR_PROVIDER' });

    expect(clearLocalConfig).toHaveBeenCalled();
    expect(clearGoogleDriveConfig).toHaveBeenCalled();
    expect(clearDropboxConfig).toHaveBeenCalled();
    expect(clearVaultKeys).toHaveBeenCalled();
    expect(clearCachedVaultBlob).toHaveBeenCalled();
    expect(clearPendingChanges).toHaveBeenCalled();
    expect(chrome.tabs.query).toHaveBeenCalledWith({ url: expect.stringContaining('vault.html') });
    expect(chrome.tabs.remove).toHaveBeenCalledWith([42, 43]);
    expect(response).toEqual({ success: true });
  });

  it('CLEAR_PROVIDER does not try to close tabs when none are open', async () => {
    await handleMessage({ type: 'CLEAR_PROVIDER' });

    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('LOCK_VAULT locks the vault and broadcasts VAULT_LOCKED to other extension pages', async () => {
    const response = await handleMessage({ type: 'LOCK_VAULT' });

    expect(lockVault).toHaveBeenCalled();
    expect(broadcastVaultLocked).toHaveBeenCalled();
    expect(response).toEqual({ success: true });
  });

  it('EXPORT_VAULT returns the export file on success', async () => {
    const file = { version: 1, encryptedVault: 'e', vaultVersion: 1, vaultSalt: 's', exportedAt: 't' };
    (exportVault as Mock).mockResolvedValue({ success: true, data: file });

    const response = await handleMessage({ type: 'EXPORT_VAULT' });

    expect(response).toEqual({ success: true, data: file });
  });

  it('IMPORT_VAULT forwards the file contents and password', async () => {
    (importVault as Mock).mockResolvedValue({ success: true });

    const response = await handleMessage({ type: 'IMPORT_VAULT', fileContents: '{}', masterPassword: 'pw' });

    expect(importVault).toHaveBeenCalledWith('{}', 'pw');
    expect(response).toEqual({ success: true });
  });
});

describe('who may send what', () => {
  /**
   * Every message type and who may send it. A new type has to be added here on
   * purpose: the first test below fails until it is.
   */
  const SENDER_FOR: Record<BackgroundMessage['type'], 'extension page' | 'content script'> = {
    CREATE_VAULT: 'extension page',
    UNLOCK_VAULT: 'extension page',
    LOCK_VAULT: 'extension page',
    CHANGE_MASTER_PASSWORD: 'extension page',
    GET_VAULT_LOCK_STATUS: 'extension page',
    GET_VAULT_EXISTS: 'extension page',
    GET_VAULT_ITEMS: 'extension page',
    SAVE_VAULT_CHANGE: 'extension page',
    GET_SYNC_STATUS: 'extension page',
    SYNC_NOW: 'extension page',
    GET_SETUP_STATE: 'extension page',
    SET_LOCAL_PROVIDER: 'extension page',
    CONNECT_GOOGLE_DRIVE: 'extension page',
    CONNECT_DROPBOX: 'extension page',
    CLEAR_PROVIDER: 'extension page',
    EXPORT_VAULT: 'extension page',
    IMPORT_VAULT: 'extension page',
    COPY_TO_CLIPBOARD: 'extension page',
    FIND_MATCHING_CREDENTIALS: 'content script',
    GET_CREDENTIAL_FOR_FILL: 'content script',
    NOTE_USERNAME: 'content script',
    STASH_PENDING_CREDENTIAL: 'content script',
    PEEK_PENDING_CREDENTIAL: 'content script',
    SAVE_PENDING_CREDENTIAL: 'content script',
    DISMISS_PENDING_CREDENTIAL: 'content script',
  };

  const forbidden = { success: false, error: { code: 'FORBIDDEN', message: 'This page is not allowed to do that.' } };
  const send = (type: string, sender: Sender) => handleMessageFrom({ type } as unknown as BackgroundMessage, sender);
  const isRefused = async (type: string, sender: Sender) => JSON.stringify(await send(type, sender)) === JSON.stringify(forbidden);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('covers every message type in messages.ts', () => {
    const declared = [...messagesSource.matchAll(/^\s*\| \{ type: '([A-Z_]+)'/gm)].map((match) => match[1]);
    expect(declared.length).toBeGreaterThan(20);
    expect(Object.keys(SENDER_FOR).sort()).toEqual(declared.sort());
  });

  it.each(Object.entries(SENDER_FOR))('%s is for an %s only', async (type, allowed) => {
    expect(await isRefused(type, popup)).toBe(allowed !== 'extension page');
    expect(await isRefused(type, contentScript)).toBe(allowed !== 'content script');
  });

  it('a type nobody classified is refused from a web page', async () => {
    for (const type of ['BRAND_NEW_MESSAGE', 'constructor', 'toString', '__proto__']) {
      expect(await send(type, contentScript)).toEqual(forbidden);
    }
  });

  it.each<[string, Sender]>([
    ['another extension', { ...contentScript, id: 'other-id' }],
    ['a frame inside the page', { ...contentScript, frameId: 3 }],
    ['a sender without a tab', { ...contentScript, tab: undefined }],
    ['a sandboxed or data: page', { ...contentScript, origin: 'null' }],
    ['a page that is not on the web', { ...contentScript, origin: 'file://' }],
    ['a sender without an origin', { ...contentScript, origin: undefined }],
  ])('%s cannot use the autofill messages', async (_who, sender) => {
    expect(await send('FIND_MATCHING_CREDENTIALS', sender)).toEqual(forbidden);
    expect(findMatchingCredentials).not.toHaveBeenCalled();
  });

  it.each<[string, Sender]>([
    ['another extension', { ...popup, id: 'other-id' }],
    ["another extension's page", { ...popup, origin: 'chrome-extension://other-id' }],
    ['a page whose address only starts like this extension', { ...popup, origin: 'chrome-extension://test-id.example.com' }],
    ['a web page claiming no origin', { ...contentScript, origin: undefined }],
  ])('%s cannot use the vault messages', async (_who, sender) => {
    expect(await send('GET_VAULT_ITEMS', sender)).toEqual(forbidden);
    expect(getVaultItems).not.toHaveBeenCalled();
  });

  it('accepts the vault page and the options page, which run in tabs', async () => {
    (getVaultItems as Mock).mockResolvedValue({ success: true, data: [] });

    expect(await send('GET_VAULT_ITEMS', { ...popup, tab, frameId: 0 })).toEqual({ success: true, data: [] });
    expect(await send('GET_VAULT_ITEMS', { ...popup, origin: undefined })).toEqual({ success: true, data: [] });
  });

  it('takes the site and the tab from the sender, whatever the message says', async () => {
    const claims = { domain: 'bank.example', origin: 'https://bank.example', url: 'https://bank.example', tabId: 99 };
    const say = (message: object) => handleMessageFrom({ ...claims, ...message } as unknown as BackgroundMessage, contentScript);

    await say({ type: 'FIND_MATCHING_CREDENTIALS' });
    await say({ type: 'GET_CREDENTIAL_FOR_FILL', id: 'x' });
    await say({ type: 'NOTE_USERNAME', username: 'me' });
    await say({ type: 'STASH_PENDING_CREDENTIAL', username: 'me', password: 'pw' });
    await say({ type: 'PEEK_PENDING_CREDENTIAL' });
    await say({ type: 'SAVE_PENDING_CREDENTIAL' });
    await say({ type: 'DISMISS_PENDING_CREDENTIAL' });

    expect(findMatchingCredentials).toHaveBeenCalledWith('https://example.com');
    expect(getCredentialForFill).toHaveBeenCalledWith('x', 'https://example.com');
    expect(noteUsername).toHaveBeenCalledWith(5, 'https://example.com', 'me');
    expect(stashLogin).toHaveBeenCalledWith(5, 'https://example.com', 'me', 'pw');
    expect(peekPendingLogin).toHaveBeenCalledWith(5);
    expect(savePendingLogin).toHaveBeenCalledWith(5);
    expect(dismissPendingLogin).toHaveBeenCalledWith(5);
  });

  it('notes whose login was filled, for a password change that follows without a username', async () => {
    const filled = { success: true, data: { username: 'filled-user', password: 'pw' } } as const;
    vi.mocked(getCredentialForFill).mockResolvedValueOnce(filled);

    expect(await handleMessageFrom({ type: 'GET_CREDENTIAL_FOR_FILL', id: 'x' }, contentScript)).toEqual(filled);

    expect(noteUsername).toHaveBeenCalledWith(5, 'https://example.com', 'filled-user');
  });

  it('fills even if that could not be noted, and notes nothing when it does not fill', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filled = { success: true, data: { username: 'filled-user', password: 'pw' } } as const;
    vi.mocked(getCredentialForFill).mockResolvedValueOnce(filled);
    vi.mocked(noteUsername).mockRejectedValueOnce(new Error('quota'));
    expect(await handleMessageFrom({ type: 'GET_CREDENTIAL_FOR_FILL', id: 'x' }, contentScript)).toEqual(filled);

    vi.mocked(noteUsername).mockClear();
    await handleMessageFrom({ type: 'GET_CREDENTIAL_FOR_FILL', id: 'x' }, contentScript);
    await handleMessageFrom({ type: 'NOTE_USERNAME', username: '' }, contentScript);
    expect(noteUsername).not.toHaveBeenCalled();
  });

  it('keeps anything but text out of a login that may end up in the vault', async () => {
    await handleMessageFrom({ type: 'STASH_PENDING_CREDENTIAL', username: {}, password: ['x'] } as unknown as BackgroundMessage, contentScript);

    expect(stashLogin).toHaveBeenCalledWith(5, 'https://example.com', '', '');
  });

  it('never logs what an unexpected error says, since it can quote a secret', async () => {
    (getVaultItems as Mock).mockRejectedValue(new SyntaxError('Unexpected token h, "hunter2" is not valid JSON'));

    expect(await send('GET_VAULT_ITEMS', popup)).toMatchObject({ success: false, error: { code: 'INTERNAL_ERROR' } });

    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('hunter2');
  });
});
