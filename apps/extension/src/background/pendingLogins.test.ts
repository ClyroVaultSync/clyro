import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { VaultItem } from '@clyro/shared-types';
import {
  decideSave,
  dismissPendingLogin,
  dropExpiredLogins,
  dropTabLogins,
  noteUsername,
  peekPendingLogin,
  savePendingLogin,
  stashLogin,
  PENDING_LOGIN_ALARM,
} from './pendingLogins';
import { readItemsQuickly } from './autofill';
import { applyVaultChange, getVaultItems, isVaultUnlocked } from './vaultManager';
import { getActiveProviderId } from '../providers';
import { mayFillOnPage } from '../services/domains';

vi.mock('./autofill', () => ({ readItemsQuickly: vi.fn() }));
vi.mock('./vaultManager', () => ({ applyVaultChange: vi.fn(), getVaultItems: vi.fn(), isVaultUnlocked: vi.fn() }));
vi.mock('../providers', () => ({ getActiveProviderId: vi.fn() }));

const session = new Map<string, unknown>();
const pause = () => new Promise((resolve) => setImmediate(resolve));

global.chrome = {
  alarms: { create: vi.fn().mockResolvedValue(undefined) },
  storage: {
    session: {
      // Slow on purpose, so messages handled at the same time really do overlap.
      get: vi.fn(async (key: string) => {
        await pause();
        return session.has(key) ? { [key]: structuredClone(session.get(key)) } : {};
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        await pause();
        for (const [key, value] of Object.entries(items)) session.set(key, structuredClone(value));
      }),
    },
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any;

const SITE = 'https://www.example.com';
const TAB = 5;
const START = new Date('2026-01-01T10:00:00Z').getTime();
const MINUTE = 60_000;

function item(overrides: Partial<VaultItem> = {}): VaultItem {
  return {
    id: 'saved',
    name: 'My name for it',
    url: 'https://example.com/login?next=1',
    username: 'me',
    password: 'old-pw',
    notes: 'my notes',
    createdAt: 't0',
    updatedAt: 't0',
    ...overrides,
  };
}

function vaultHolds(...items: VaultItem[]) {
  vi.mocked(readItemsQuickly).mockResolvedValue({ data: items });
  vi.mocked(getVaultItems).mockResolvedValue({ success: true, data: items });
}

function vaultIsLocked() {
  vi.mocked(isVaultUnlocked).mockResolvedValue(false);
  vi.mocked(readItemsQuickly).mockResolvedValue({ error: 'Vault is locked.' });
  vi.mocked(getVaultItems).mockResolvedValue({ success: false, error: 'Vault is locked.' });
}

const savedChange = () => vi.mocked(applyVaultChange).mock.calls[0][0].upsert?.[0];

beforeEach(() => {
  vi.clearAllMocks();
  session.clear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  vi.mocked(isVaultUnlocked).mockResolvedValue(true);
  vi.mocked(getActiveProviderId).mockResolvedValue('google-drive');
  vi.mocked(applyVaultChange).mockResolvedValue({ success: true, synced: true });
  vaultHolds();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('offering a submitted login', () => {
  it('offers a new one, without its password, as often as it is asked', async () => {
    await stashLogin(TAB, SITE, 'me', 'secret-pw');

    const prompt = await peekPendingLogin(TAB);

    expect(prompt).toEqual({ site: 'example.com', username: 'me', isUpdate: false });
    expect(await peekPendingLogin(TAB)).toEqual(prompt);
  });

  it('offers it only in the tab it was submitted in', async () => {
    await stashLogin(TAB, SITE, 'me', 'secret-pw');

    expect(await peekPendingLogin(TAB + 1)).toBeNull();
  });

  it('calls it an update when the login is saved with another password', async () => {
    vaultHolds(item());
    await stashLogin(TAB, SITE, 'me', 'new-pw');

    expect(await peekPendingLogin(TAB)).toMatchObject({ isUpdate: true });
  });

  it('says nothing, and forgets the password, when any saved login already has it', async () => {
    vaultHolds(item({ id: '1', url: 'example.com' }), item({ id: '2', url: 'accounts.example.com', password: 'same-pw' }));
    await stashLogin(TAB, SITE, 'me', 'same-pw');

    expect(await peekPendingLogin(TAB)).toBeNull();
    expect(JSON.stringify([...session])).not.toContain('same-pw');
  });

  it('still offers it while the vault is locked, when there is nothing to compare with', async () => {
    vaultIsLocked();
    await stashLogin(TAB, SITE, 'me', 'pw');

    expect(await peekPendingLogin(TAB)).toEqual({ site: 'example.com', username: 'me', isUpdate: false });
  });

  it('says nothing before a storage provider is set up', async () => {
    vi.mocked(getActiveProviderId).mockResolvedValue(null);
    await stashLogin(TAB, SITE, 'me', 'pw');

    expect(await peekPendingLogin(TAB)).toBeNull();
  });
});

describe('forgetting a submitted login', () => {
  it('after two minutes', async () => {
    await stashLogin(TAB, SITE, 'me', 'secret-pw');
    vi.setSystemTime(START + 2 * MINUTE - 1);
    expect(await peekPendingLogin(TAB)).not.toBeNull();

    vi.setSystemTime(START + 2 * MINUTE);
    expect(await peekPendingLogin(TAB)).toBeNull();
  });

  it('by itself, even if no page ever asks', async () => {
    await stashLogin(TAB, SITE, 'me', 'secret-pw');
    expect(chrome.alarms.create).toHaveBeenCalledWith(PENDING_LOGIN_ALARM, { delayInMinutes: 2 });

    vi.setSystemTime(START + 2 * MINUTE);
    await dropExpiredLogins();

    expect(JSON.stringify([...session])).not.toContain('secret-pw');
  });

  it('when it is dismissed or its tab closes', async () => {
    await stashLogin(TAB, SITE, 'me', 'secret-pw');
    await stashLogin(TAB + 1, SITE, 'me', 'secret-pw');

    await dismissPendingLogin(TAB);
    await dropTabLogins(TAB + 1);

    expect(JSON.stringify([...session])).not.toContain('secret-pw');
  });

  it('does not mix up tabs that submit and close at the same moment', async () => {
    await stashLogin(1, SITE, 'one', 'pw-1');

    await Promise.all([
      stashLogin(2, SITE, 'two', 'pw-2'),
      dropTabLogins(1),
      stashLogin(3, 'https://other.com', 'three', 'pw-3'),
      noteUsername(2, SITE, 'noted'),
    ]);

    expect(await peekPendingLogin(1)).toBeNull();
    expect(await peekPendingLogin(2)).toMatchObject({ username: 'two' });
    expect(await peekPendingLogin(3)).toMatchObject({ site: 'other.com', username: 'three' });
  });
});

describe('a page that submits far too much', () => {
  const LIMIT = 10_000;

  it('is ignored, while anything a person would use is kept', async () => {
    await stashLogin(1, SITE, 'me', 'x'.repeat(LIMIT + 1));
    await stashLogin(2, SITE, 'x'.repeat(LIMIT + 1), 'pw');
    await noteUsername(3, SITE, 'x'.repeat(LIMIT + 1));
    expect(session.get('tabLogins') ?? {}).toEqual({});

    await stashLogin(4, SITE, 'me', 'x'.repeat(LIMIT));
    expect(await peekPendingLogin(4)).not.toBeNull();
  });

  it("can't add up over many tabs either: only the latest are kept", async () => {
    for (let tab = 100; tab > 0; tab--) {
      vi.setSystemTime(Date.now() + 1);
      await stashLogin(tab, SITE, 'x'.repeat(LIMIT), 'x'.repeat(LIMIT));
    }

    expect(JSON.stringify([...session]).length).toBeLessThan(1_000_000);
    expect(await peekPendingLogin(1)).not.toBeNull();
    expect(await peekPendingLogin(100)).toBeNull();
  });
});

describe('a password submitted without a username', () => {
  it('uses the username noted on the previous page of the same site', async () => {
    await noteUsername(TAB, 'https://accounts.example.com', 'noted');
    await stashLogin(TAB, SITE, '', 'pw');

    expect(await peekPendingLogin(TAB)).toMatchObject({ username: 'noted' });
  });

  it("doesn't use one noted on another site, in another tab, or more than five minutes ago", async () => {
    await noteUsername(TAB, 'https://other.com', 'elsewhere');
    await noteUsername(TAB + 1, SITE, 'other-tab');
    await noteUsername(TAB + 2, SITE, 'long-ago');

    await stashLogin(TAB, SITE, '', 'pw');
    expect(await peekPendingLogin(TAB)).toBeNull();

    vi.setSystemTime(START + 5 * MINUTE);
    await stashLogin(TAB + 2, SITE, '', 'pw');
    expect(await peekPendingLogin(TAB + 2)).toBeNull();
  });

  it('belongs to the login filled last, even one that has no username', async () => {
    vaultHolds(item({ username: 'me' }), item({ id: 'nameless', username: '' }));
    await noteUsername(TAB, SITE, 'me');
    await noteUsername(TAB, SITE, '');
    await stashLogin(TAB, SITE, '', 'new-pw');

    await savePendingLogin(TAB);

    expect(savedChange()).toMatchObject({ id: 'nameless', password: 'new-pw' });
  });

  it('belongs to whoever signed in, not to the login that was filled in first', async () => {
    const bob = item({ id: 'b', username: 'bob' });
    vaultHolds(item({ id: 'a', username: 'alice' }), bob);
    await noteUsername(TAB, SITE, 'alice');
    await stashLogin(TAB, SITE, 'bob', bob.password);
    expect(await peekPendingLogin(TAB)).toBeNull();

    await stashLogin(TAB, SITE, '', 'new-pw');
    await savePendingLogin(TAB);

    expect(savedChange()).toMatchObject({ id: 'b', username: 'bob', password: 'new-pw' });
  });

  it('falls back to the only login saved for the site, but never guesses between two', async () => {
    vaultHolds(item({ username: 'only-one' }), item({ id: 'x', url: 'other.com' }));
    await stashLogin(TAB, SITE, '', 'new-pw');
    expect(await peekPendingLogin(TAB)).toMatchObject({ username: 'only-one', isUpdate: true });

    vaultHolds(item({ username: 'one' }), item({ id: '2', username: 'two' }));
    await stashLogin(TAB + 1, SITE, '', 'new-pw');
    expect(await peekPendingLogin(TAB + 1)).toBeNull();
  });
});

describe('savePendingLogin()', () => {
  it('adds a new login under its site', async () => {
    await stashLogin(TAB, SITE, 'me', 'pw');

    expect(await savePendingLogin(TAB)).toEqual({ success: true, data: { updated: false, synced: true } });

    expect(savedChange()).toEqual({
      id: expect.any(String),
      name: 'example.com',
      url: 'example.com',
      username: 'me',
      password: 'pw',
      createdAt: new Date(START).toISOString(),
      updatedAt: new Date(START).toISOString(),
    });
    expect(await peekPendingLogin(TAB)).toBeNull();
  });

  it('names the port, so that the next app on this computer cannot overwrite it', async () => {
    await stashLogin(TAB, 'http://127.0.0.1:3000', 'admin', 'pw-1');
    expect(await peekPendingLogin(TAB)).toMatchObject({ site: '127.0.0.1:3000' });
    await savePendingLogin(TAB);
    const saved = savedChange();
    expect(saved).toMatchObject({ name: '127.0.0.1:3000', url: '127.0.0.1:3000' });

    vaultHolds(saved!);
    vi.mocked(applyVaultChange).mockClear();
    await stashLogin(TAB, 'http://127.0.0.1:8080', 'admin', 'pw-2');
    await savePendingLogin(TAB);
    expect(savedChange()).toMatchObject({ url: '127.0.0.1:8080', password: 'pw-2' });
    expect(savedChange()?.id).not.toBe(saved?.id);
  });

  it('saves a login from a public http page for http, so that it can be filled there again', async () => {
    await stashLogin(TAB, 'http://www.example.com', 'me', 'pw');
    await savePendingLogin(TAB);

    expect(savedChange()).toMatchObject({ name: 'example.com', url: 'http://example.com' });
    expect(mayFillOnPage(savedChange()?.url ?? '', 'http://www.example.com')).toBe(true);
  });

  it('leaves the address alone when updating from an http page, and on a local one', async () => {
    vaultHolds(item());
    await stashLogin(TAB, 'http://example.com', 'me', 'new-pw');
    await savePendingLogin(TAB);
    expect(savedChange()?.url).toBe(item().url);

    vi.mocked(applyVaultChange).mockClear();
    await stashLogin(TAB, 'http://192.168.1.1', 'admin', 'pw');
    await savePendingLogin(TAB);
    expect(savedChange()?.url).toBe('192.168.1.1');
  });

  it("updates only the password, keeping the user's own name, address and notes", async () => {
    vaultHolds(item());
    vi.mocked(applyVaultChange).mockResolvedValue({ success: true, synced: false });
    await stashLogin(TAB, SITE, 'me', 'new-pw');

    expect(await savePendingLogin(TAB)).toEqual({ success: true, data: { updated: true, synced: false } });
    expect(savedChange()).toEqual({ ...item(), password: 'new-pw', updatedAt: new Date(START).toISOString() });
  });

  it('decides again from the vault as it is now, not as it was when the prompt appeared', async () => {
    await stashLogin(TAB, SITE, 'me', 'new-pw');
    expect(await peekPendingLogin(TAB)).toMatchObject({ isUpdate: false });

    vaultHolds(item());
    expect(await savePendingLogin(TAB)).toMatchObject({ data: { updated: true } });
  });

  it.each([
    ['this host', 'https://example.com', { updated: true, kept: 1 }],
    ['another host of the site', 'https://mail.example.com', { updated: false, kept: 2 }],
  ])('offered while locked, then unlocked and saved, with a login saved for %s', async (_where, url, { updated, kept }) => {
    vaultIsLocked();
    await stashLogin(TAB, SITE, 'me', 'new-pw');
    expect(await peekPendingLogin(TAB)).toMatchObject({ isUpdate: false });

    vi.mocked(isVaultUnlocked).mockResolvedValue(true);
    vaultHolds(item({ url }));

    expect(await savePendingLogin(TAB)).toMatchObject({ success: true, data: { updated } });
    expect(new Set(['saved', savedChange()?.id]).size).toBe(kept);
  });

  it('writes nothing when the login turns out to be saved already', async () => {
    await stashLogin(TAB, SITE, 'me', 'old-pw');
    vaultHolds(item());

    expect(await savePendingLogin(TAB)).toEqual({ success: true, data: { updated: false, synced: true } });
    expect(applyVaultChange).not.toHaveBeenCalled();
  });

  it('can be pressed again after unlocking, with its time started over', async () => {
    vaultIsLocked();
    await stashLogin(TAB, SITE, 'me', 'pw');
    vi.setSystemTime(START + MINUTE);
    expect(await savePendingLogin(TAB)).toMatchObject({ success: false, error: { code: 'VAULT_LOCKED' } });

    vi.setSystemTime(START + 2.5 * MINUTE);
    vi.mocked(isVaultUnlocked).mockResolvedValue(true);
    vaultHolds();
    expect(await savePendingLogin(TAB)).toMatchObject({ success: true });
  });

  it('can be pressed again after a failed save', async () => {
    await stashLogin(TAB, SITE, 'me', 'pw');
    vi.mocked(applyVaultChange).mockResolvedValueOnce({ success: false, error: 'Bad token.' });

    expect(await savePendingLogin(TAB)).toEqual({ success: false, error: { code: 'SAVE_FAILED', message: 'Bad token.' } });
    expect(await savePendingLogin(TAB)).toMatchObject({ success: true });
  });

  it('saves once when pressed twice', async () => {
    await stashLogin(TAB, SITE, 'me', 'pw');

    const answers = await Promise.all([savePendingLogin(TAB), savePendingLogin(TAB)]);

    expect(answers[0]).toMatchObject({ success: true });
    expect(answers[1]).toEqual(answers[0]);
    expect(applyVaultChange).toHaveBeenCalledTimes(1);
  });

  it('keeps a second login submitted while the first is being saved', async () => {
    await stashLogin(TAB, SITE, 'me', 'pw');
    vi.mocked(applyVaultChange).mockImplementationOnce(async () => {
      await stashLogin(TAB, 'https://other.com', 'me-too', 'pw-2');
      return { success: true, synced: true };
    });

    await savePendingLogin(TAB);

    expect(await peekPendingLogin(TAB)).toMatchObject({ site: 'other.com', username: 'me-too' });
  });

  it('explains itself when there is nothing left to save', async () => {
    expect(await savePendingLogin(TAB)).toMatchObject({ success: false, error: { code: 'NOTHING_PENDING' } });
  });
});

describe('decideSave()', () => {
  const login = { origin: 'https://www.example.com', username: 'me', password: 'new-pw' };

  it('updates the one login saved for exactly this host, with or without www.', () => {
    const exact = item({ id: 'exact', url: 'example.com/login' });
    const others = [item({ id: 'sub', url: 'shop.example.com' }), item({ id: 'x', username: 'someone else' })];

    expect(decideSave([...others, exact], login)).toEqual({ action: 'update', item: exact });
  });

  it('never overwrites the login of another host of the same site, even if it is the only one', () => {
    const mail = item({ url: 'https://mail.example.com' });

    expect(decideSave([mail], { ...login, origin: 'https://portal.example.com' })).toEqual({ action: 'add' });
    expect(decideSave([mail], login)).toEqual({ action: 'add' });
  });

  it('does nothing when the site already has this password, on whichever host', () => {
    expect(decideSave([item({ url: 'mail.example.com', password: 'new-pw' }), item()], login)).toEqual({ action: 'none' });
  });

  it('adds rather than guesses which of several to overwrite', () => {
    expect(decideSave([item({ id: '1' }), item({ id: '2' })], login)).toEqual({ action: 'add' });
  });

  it('keeps apps on different ports of one computer apart', () => {
    const app = item({ url: 'localhost:3000' });

    expect(decideSave([app], { ...login, origin: 'http://localhost:3000' })).toEqual({ action: 'update', item: app });
    expect(decideSave([app], { ...login, origin: 'http://localhost:8080' })).toEqual({ action: 'add' });
    // Saved by 1.1.0, which left the port out.
    expect(decideSave([item({ url: 'localhost' })], { ...login, origin: 'http://localhost:8080' })).toEqual({ action: 'add' });
  });

  it('never touches another website', () => {
    expect(decideSave([item({ url: 'example.org' }), item({ id: '2', url: '' })], login)).toEqual({ action: 'add' });
  });
});
