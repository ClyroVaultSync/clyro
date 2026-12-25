/**
 * Session-only storage (chrome.storage.session): memory-backed, NEVER written to disk, automatically cleared when the browser fully closes. Survives MV3 service worker restarts, unlike a plain in-memory variable, which is why this is used instead of just holding the key in a module-level variable. This is the ONLY place the derived vault encryption key may be held. Per docs/SECURITY.md, this key must be discarded when the vault is locked or the session ends — always call clearVaultKeys() in those cases.
 */

/**
 * Also forgets the previous key, in the same write. Anything still encrypted with
 * that one (the offline write queue) must be re-encrypted before calling this.
 */
export async function setVaultKey(key: Uint8Array): Promise<void> {
  await chrome.storage.session.set({ vaultKey: Array.from(key), previousVaultKey: null });
}

export async function getVaultKey(): Promise<Uint8Array | null> {
  return readKey('vaultKey');
}

/** Everything that can decrypt this user's data, for locking and disconnecting. */
export async function clearVaultKeys(): Promise<void> {
  await chrome.storage.session.remove(['vaultKey', 'previousVaultKey']);
}

/**
 * The key from before the master password was changed on another device. It no
 * longer opens the vault, but it's the only thing that can read the changes this
 * device hadn't sent yet, so it's kept until the next unlock has re-encrypted them.
 */
export async function getPreviousVaultKey(): Promise<Uint8Array | null> {
  return readKey('previousVaultKey');
}

export async function setPreviousVaultKey(key: Uint8Array): Promise<void> {
  await chrome.storage.session.set({ previousVaultKey: Array.from(key) });
}

/** Locks the vault, but keeps its key as the previous one. Saved there first, so stopping half-way can't lose it. */
export async function retireVaultKey(key: Uint8Array): Promise<void> {
  await setPreviousVaultKey(key);
  await chrome.storage.session.remove('vaultKey');
}

async function readKey(name: 'vaultKey' | 'previousVaultKey'): Promise<Uint8Array | null> {
  const stored = (await chrome.storage.session.get(name))[name];
  return Array.isArray(stored) ? new Uint8Array(stored) : null;
}

/** A login submitted in a tab, waiting for the user to say whether to save it. */
export interface PendingLogin {
  id: string;
  /** The page's origin, such as "https://example.com:8443". */
  origin: string;
  username: string;
  password: string;
  storedAt: number;
}

/** The username last typed or filled in a tab, for a password submitted later without one. Empty if a login without a username was filled. */
export interface NotedUsername {
  site: string;
  username: string;
  storedAt: number;
}

export interface TabLogin {
  pending?: PendingLogin;
  noted?: NotedUsername;
}

/** By tab id. Read and written only through background/pendingLogins.ts, which takes turns. */
export type TabLogins = Record<string, TabLogin>;

export async function getTabLogins(): Promise<TabLogins> {
  return ((await chrome.storage.session.get('tabLogins')).tabLogins as TabLogins | undefined) ?? {};
}

export async function setTabLogins(tabLogins: TabLogins): Promise<void> {
  await chrome.storage.session.set({ tabLogins });
}
