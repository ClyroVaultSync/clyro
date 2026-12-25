import type { VaultItem } from '@clyro/shared-types';
import type { BackgroundResponse, CredentialSummary, FillCredential } from './messages';
import { getCachedVaultItems, getVaultItems, isVaultUnlocked } from './vaultManager';
import { getActiveProviderId } from '../providers';
import { errorName } from '../providers/errors';
import { domainMatches, isSameHost, mayFillOnPage } from '../services/domains';

/**
 * Answers for the autofill dropdown. `origin` is always the page the message came
 * from (background/senders.ts), so a page can only ever ask about itself.
 */

const LOCKED: BackgroundResponse = { success: false, error: { code: 'VAULT_LOCKED', message: 'Vault is locked.' } };
const INSECURE: BackgroundResponse = {
  success: false,
  error: { code: 'INSECURE_PAGE', message: "This page isn't secure (http), so Clyro won't fill a saved password into it." },
};

/** The logins saved for the page's website, without their passwords. */
export async function findMatchingCredentials(origin: string): Promise<BackgroundResponse> {
  // A distinct code lets the page say "Clyro is locked" instead of showing nothing.
  // A Clyro that isn't set up yet has nothing to unlock, so it stays silent.
  if (await isLocked()) return LOCKED;
  const result = await readItemsQuickly();
  if (!result.data) {
    // Reading can itself find out that the master password was changed, and lock the vault.
    if (await isLocked()) return LOCKED;
    return { success: false, error: { code: 'FIND_MATCHING_CREDENTIALS_FAILED', message: result.error || 'Failed to read vault items.' } };
  }

  const matches = result.data.filter((item) => domainMatches(item.url, origin));
  const allowed = matches.filter((item) => mayFillOnPage(item.url, origin));
  if (matches.length > 0 && allowed.length === 0) return INSECURE;

  return { success: true, data: sortForPage(allowed, origin).map(toSummary) };
}

/** The one login the user picked. Everything is checked again: the page may have been open since before the vault was locked. */
export async function getCredentialForFill(id: string, origin: string): Promise<BackgroundResponse> {
  if (!(await isVaultUnlocked())) return LOCKED;
  const { data } = await readItemsQuickly();

  const item = data?.find((candidate) => candidate.id === id && domainMatches(candidate.url, origin));
  if (!item) return { success: false, error: { code: 'NOT_FOUND', message: 'That login is no longer saved for this website.' } };
  if (!mayFillOnPage(item.url, origin)) return INSECURE;

  const credential: FillCredential = { username: item.username, password: item.password };
  return { success: true, data: credential };
}

async function isLocked(): Promise<boolean> {
  return !(await isVaultUnlocked()) && (await getActiveProviderId()) !== null;
}

/** Logins saved for exactly this host first, then by name. */
function sortForPage(items: VaultItem[], origin: string): VaultItem[] {
  const rank = (item: VaultItem) => (isSameHost(item.url, origin) ? 0 : 1);
  return [...items].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.username.localeCompare(b.username));
}

function toSummary({ id, name, username }: VaultItem): CredentialSummary {
  return { id, name, username };
}

const REFRESH_INTERVAL_MS = 60_000;
/** In memory only. A restarted worker refreshing once more than needed is harmless. */
let lastRefresh = 0;

/**
 * The vault's items without waiting on the network: from this device's copy, which
 * is then brought up to date behind the answer. A login added on another device
 * can therefore take until the next field the user clicks to appear.
 */
export async function readItemsQuickly(): Promise<{ data?: VaultItem[]; error?: string }> {
  const cached = await getCachedVaultItems();
  if (!cached) return getVaultItems();

  if (Date.now() - lastRefresh >= REFRESH_INTERVAL_MS) {
    lastRefresh = Date.now();
    // Reading the vault from the provider is what updates this device's copy.
    getVaultItems().catch((error) => console.warn('readItemsQuickly(): could not refresh.', errorName(error)));
  }
  return { data: cached };
}
