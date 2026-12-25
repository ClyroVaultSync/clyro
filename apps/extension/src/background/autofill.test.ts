import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { VaultItem } from '@clyro/shared-types';
import { getCachedVaultItems, getVaultItems, isVaultUnlocked } from './vaultManager';
import { getActiveProviderId } from '../providers';

vi.mock('./vaultManager', () => ({ getCachedVaultItems: vi.fn(), getVaultItems: vi.fn(), isVaultUnlocked: vi.fn() }));
vi.mock('../providers', () => ({ getActiveProviderId: vi.fn() }));

/** Fresh for each test, since the module remembers when it last refreshed. */
let autofill: typeof import('./autofill');

function item(id: string, url: string, overrides: Partial<VaultItem> = {}): VaultItem {
  return { id, name: id, url, username: `${id}-user`, password: `${id}-secret`, createdAt: '', updatedAt: '', ...overrides };
}

function vaultHolds(...items: VaultItem[]) {
  vi.mocked(getCachedVaultItems).mockResolvedValue(items);
  vi.mocked(getVaultItems).mockResolvedValue({ success: true, data: items });
}

const HTTPS = 'https://example.com';

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  autofill = await import('./autofill');
  vi.mocked(isVaultUnlocked).mockResolvedValue(true);
  vi.mocked(getActiveProviderId).mockResolvedValue('google-drive');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('findMatchingCredentials()', () => {
  it("lists the logins saved for the page's site, and nothing else about them", async () => {
    vaultHolds(item('mine', 'https://www.example.com/login', { notes: 'private' }), item('other', 'other.com'));

    expect(await autofill.findMatchingCredentials(HTTPS)).toEqual({
      success: true,
      data: [{ id: 'mine', name: 'mine', username: 'mine-user' }],
    });
  });

  it('offers a login saved for a site on its sign-in subdomain', async () => {
    vaultHolds(item('steel', 'steelseries.com'));

    expect(await autofill.findMatchingCredentials('https://accounts.steelseries.com')).toMatchObject({ data: [{ id: 'steel' }] });
  });

  it('puts logins for exactly this host first, then sorts by name', async () => {
    vaultHolds(
      item('b', 'example.com', { name: 'Beta' }),
      item('a', 'example.com', { name: 'alpha' }),
      item('z', 'login.example.com', { name: 'Zeta' }),
      item('y', 'https://login.example.com/x', { name: 'Yota' })
    );

    const answer = await autofill.findMatchingCredentials('https://login.example.com');

    expect((answer as unknown as { data: { id: string }[] }).data.map(({ id }) => id)).toEqual(['y', 'z', 'a', 'b']);
  });

  it('says when the vault is locked', async () => {
    vi.mocked(isVaultUnlocked).mockResolvedValue(false);

    expect(await autofill.findMatchingCredentials(HTTPS)).toMatchObject({ success: false, error: { code: 'VAULT_LOCKED' } });
    expect(getCachedVaultItems).not.toHaveBeenCalled();
  });

  it('stays silent before a storage provider is set up', async () => {
    vi.mocked(isVaultUnlocked).mockResolvedValue(false);
    vi.mocked(getActiveProviderId).mockResolvedValue(null);
    vi.mocked(getCachedVaultItems).mockResolvedValue(null);
    vi.mocked(getVaultItems).mockResolvedValue({ success: false, error: 'Vault is locked.' });

    expect(await autofill.findMatchingCredentials(HTTPS)).toMatchObject({ error: { code: 'FIND_MATCHING_CREDENTIALS_FAILED' } });
  });

  it('says locked when reading is what found out the master password had changed', async () => {
    vi.mocked(isVaultUnlocked).mockResolvedValueOnce(true).mockResolvedValue(false);
    vi.mocked(getCachedVaultItems).mockResolvedValue(null);
    vi.mocked(getVaultItems).mockResolvedValue({ success: false, error: 'Your master password was changed.' });

    expect(await autofill.findMatchingCredentials(HTTPS)).toMatchObject({ error: { code: 'VAULT_LOCKED' } });
  });

  it('answers from this device while the storage provider is still thinking', async () => {
    vi.mocked(getCachedVaultItems).mockResolvedValue([item('mine', 'example.com')]);
    vi.mocked(getVaultItems).mockReturnValue(new Promise(() => {}));

    expect(await autofill.findMatchingCredentials(HTTPS)).toMatchObject({ data: [{ id: 'mine' }] });
  });

  it('refreshes this device at most once a minute, and not at all by failing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T10:00:00Z'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(getCachedVaultItems).mockResolvedValue([]);
    vi.mocked(getVaultItems).mockRejectedValue(new Error('offline'));

    await autofill.findMatchingCredentials(HTTPS);
    await autofill.findMatchingCredentials(HTTPS);
    expect(getVaultItems).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-01-01T10:01:00Z'));
    await autofill.findMatchingCredentials(HTTPS);
    expect(getVaultItems).toHaveBeenCalledTimes(2);
  });

  it('asks the storage provider when there is no usable copy here', async () => {
    vaultHolds(item('mine', 'example.com'));
    vi.mocked(getCachedVaultItems).mockResolvedValue(null);

    expect(await autofill.findMatchingCredentials(HTTPS)).toMatchObject({ data: [{ id: 'mine' }] });
  });
});

describe('getCredentialForFill()', () => {
  it('gives the username and password of the login that was picked, and nothing more', async () => {
    vaultHolds(item('mine', 'example.com', { notes: 'private' }));

    expect(await autofill.getCredentialForFill('mine', HTTPS)).toEqual({
      success: true,
      data: { username: 'mine-user', password: 'mine-secret' },
    });
  });

  it("refuses another site's login, as it would one that doesn't exist", async () => {
    vaultHolds(item('bank', 'bank.example'));

    const other = await autofill.getCredentialForFill('bank', HTTPS);
    expect(other).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    expect(await autofill.getCredentialForFill('nothing', HTTPS)).toEqual(other);
  });

  it('refuses once the vault has been locked', async () => {
    vaultHolds(item('mine', 'example.com'));
    vi.mocked(isVaultUnlocked).mockResolvedValue(false);

    expect(await autofill.getCredentialForFill('mine', HTTPS)).toMatchObject({ success: false, error: { code: 'VAULT_LOCKED' } });
  });
});

describe('insecure pages', () => {
  const HTTP = 'http://example.com';

  it('neither lists nor fills a login, but says there is one', async () => {
    vaultHolds(item('mine', 'https://example.com'));

    expect(await autofill.findMatchingCredentials(HTTP)).toMatchObject({ success: false, error: { code: 'INSECURE_PAGE' } });
    expect(await autofill.getCredentialForFill('mine', HTTP)).toMatchObject({ success: false, error: { code: 'INSECURE_PAGE' } });
  });

  it('stays quiet where nothing is saved', async () => {
    vaultHolds(item('other', 'other.com'));

    expect(await autofill.findMatchingCredentials(HTTP)).toEqual({ success: true, data: [] });
  });

  it('offers only the logins saved for http on purpose', async () => {
    vaultHolds(item('safe', 'example.com'), item('chosen', 'http://example.com/login'));

    expect(await autofill.findMatchingCredentials(HTTP)).toMatchObject({ success: true, data: [{ id: 'chosen' }] });
    expect(await autofill.getCredentialForFill('chosen', HTTP)).toMatchObject({ success: true });
    expect(await autofill.getCredentialForFill('safe', HTTP)).toMatchObject({ success: false });
  });

  it('does not count a router or this computer', async () => {
    vaultHolds(item('router', '192.168.1.1'), item('dev', 'localhost'));

    expect(await autofill.findMatchingCredentials('http://192.168.1.1')).toMatchObject({ data: [{ id: 'router' }] });
    expect(await autofill.findMatchingCredentials('http://localhost:3000')).toMatchObject({ data: [{ id: 'dev' }] });
  });
});
