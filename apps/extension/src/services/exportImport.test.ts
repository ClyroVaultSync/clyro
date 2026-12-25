import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { SyncResult, VaultPayload } from '@clyro/shared-types';
import { FakeCloud, FakeDevice } from '../background/testDevice';

let device: FakeDevice;

vi.mock('../providers', () => ({ getActiveProvider: async () => device.provider }));
vi.mock('@clyro/crypto', () => ({
  // Good enough to tell passwords, salts and contents apart: "encrypting" writes down the key.
  deriveVaultKey: vi.fn(async (password: string, salt: string) => new TextEncoder().encode(`${password}@${salt}`)),
  encryptVault: vi.fn(async (key: Uint8Array, text: string) => JSON.stringify([...key, text])),
  decryptVault: vi.fn(async (key: Uint8Array, blob: string) => {
    const [text, ...sealedWith] = (JSON.parse(blob) as unknown[]).reverse();
    if (String(sealedWith.reverse()) !== String([...key])) throw new Error('wrong key');
    return text;
  }),
  generateSalt: vi.fn(),
}));

import { encryptVault, deriveVaultKey } from '@clyro/crypto';
import { exportVault, importVault } from './exportImport';
import { applyVaultChange, unlockVault, lockVault } from '../background/vaultManager';

const failure = (code: string, message: string): SyncResult => ({ success: false, error: { code, message } });

async function vault(password: string, salt: string, id: string, vaultVersion = 4): Promise<VaultPayload> {
  const items = JSON.stringify({ items: [{ id }] });
  return { encryptedVault: await encryptVault(await deriveVaultKey(password, salt), items), vaultVersion, vaultSalt: salt };
}

let cloud: FakeCloud;
let backup: VaultPayload;
let previous: VaultPayload;
let file: string;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  cloud = new FakeCloud();
  device = new FakeDevice(cloud);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  global.chrome = device.chrome as any;

  previous = await vault('current-pw', 'salt-1', 'previous');
  backup = await vault('backup-pw', 'salt-2', 'from-backup', 2);
  file = JSON.stringify({ version: 1, ...backup, exportedAt: 't' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('exportVault()', () => {
  it('includes changes that have not synced, and asks for an unlock when it cannot', async () => {
    cloud.vault = previous;
    await unlockVault('current-pw');
    device.online = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await applyVaultChange({ upsert: [{ id: 'queued' } as any] });

    const exported = (await exportVault()).data?.encryptedVault ?? '';
    expect(exported).toContain('queued');

    await lockVault();
    expect((await exportVault()).error).toContain('Unlock the vault first');
  });
});

describe('importVault()', () => {
  it('restores into empty storage and unlocks', async () => {
    expect(await importVault(file, 'backup-pw')).toEqual({ success: true });

    expect(cloud.vault).toEqual(backup);
    expect(device.local.get('cachedVault')).toEqual(backup);
    expect(device.session.get('vaultKey')).toBeTruthy();
  });

  it('replaces the existing vault, along with changes queued for it', async () => {
    cloud.vault = previous;
    await unlockVault('current-pw');
    device.online = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await applyVaultChange({ upsert: [{ id: 'queued' } as any] });
    device.online = true;
    expect(device.pendingCount).toBe(1);

    expect(await importVault(file, 'backup-pw')).toEqual({ success: true });

    expect(cloud.vault).toEqual(backup);
    expect(device.pendingCount).toBe(0);
  });

  it('touches nothing when the password or the file is wrong', async () => {
    cloud.vault = previous;

    expect(await importVault(file, 'nope')).toEqual({ success: false, error: 'Incorrect master password for this export file.' });
    expect(await importVault('{}', 'backup-pw')).toEqual({ success: false, error: 'Not a valid Clyro vault export file.' });
    expect(device.effects).toEqual([]);
  });

  it('stops when it cannot tell whether there is a vault already', async () => {
    cloud.vault = previous;
    device.online = false;

    expect(await importVault(file, 'backup-pw')).toEqual({
      success: false,
      error: 'Could not reach Google Drive. Nothing was changed.',
    });
    expect(device.effects).toEqual([]);
  });

  it('stops when the storage answers with an error, which does not mean it is empty', async () => {
    vi.spyOn(device.provider, 'getVault').mockRejectedValue(new Error('Drive API error (403).'));

    expect(await importVault(file, 'backup-pw')).toMatchObject({ success: false, error: expect.stringContaining('Nothing was changed.') });
    expect(device.effects).toEqual([]);
  });

  it('puts the previous vault back when the backup cannot be stored', async () => {
    cloud.vault = previous;
    vi.spyOn(device.provider, 'createVault').mockResolvedValueOnce(failure('PAYLOAD_TOO_LARGE', 'Too large.'));

    expect(await importVault(file, 'backup-pw')).toEqual({
      success: false,
      error: 'Too large. Your previous vault was put back, so nothing was changed.',
    });
    expect(cloud.vault).toEqual(previous);
  });

  it('keeps the offline copy, and says how to use it, when even that fails', async () => {
    cloud.vault = previous;
    vi.spyOn(device.provider, 'createVault').mockResolvedValue(failure('DRIVE_ERROR', 'Drive API error (403).'));

    const result = await importVault(file, 'backup-pw');

    expect(result.error).toContain('could not be put back');
    expect(result.error).toContain('Export Encrypted Vault');
    // Which is a promise that has to hold: the storage is empty, and the export finds the copy.
    expect(cloud.vault).toBeNull();
    expect((await exportVault()).data).toMatchObject(previous);
  });

  it('leaves the existing vault alone when it cannot be deleted', async () => {
    cloud.vault = previous;
    vi.spyOn(device.provider, 'deleteVault').mockResolvedValue(failure('DRIVE_ERROR', 'Drive API error (403).'));

    expect(await importVault(file, 'backup-pw')).toEqual({ success: false, error: 'Drive API error (403). Nothing was changed.' });
    expect(cloud.vault).toEqual(previous);
  });

  it('does not claim to know what an unanswered delete did', async () => {
    cloud.vault = previous;
    vi.spyOn(device.provider, 'deleteVault').mockImplementation(async () => {
      device.online = false;
      return failure('NETWORK_ERROR', 'Could not reach Google Drive.');
    });

    const result = await importVault(file, 'backup-pw');

    expect(result.error).toContain('may already have been removed');
    expect(device.local.get('cachedVault')).toEqual(previous);
  });

  it('goes by what the storage holds when an answer is lost', async () => {
    cloud.vault = previous;
    const { deleteVault, createVault } = device.provider;
    vi.spyOn(device.provider, 'deleteVault').mockImplementation(async () => {
      await deleteVault();
      return failure('NETWORK_ERROR', 'x');
    });
    vi.spyOn(device.provider, 'createVault').mockImplementation(async (payload) => {
      await createVault(payload);
      return failure('NETWORK_ERROR', 'x');
    });

    expect(await importVault(file, 'backup-pw')).toEqual({ success: true });
    expect(cloud.vault).toEqual(backup);
  });

  // Last, because it loads the modules again and the tests above keep using the first copy.
  it('always leaves a copy of the previous vault somewhere, wherever the worker is stopped', async () => {
    for (let step = 0; step <= 2; step++) {
      cloud.vault = previous;
      device = new FakeDevice(cloud);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      global.chrome = device.chrome as any;
      device.stopAfterEffects = step;
      vi.resetModules();
      void (await import('./exportImport')).importVault(file, 'backup-pw');
      await vi.waitFor(() => expect(device.effects).toHaveLength(step));

      expect(cloud.vault ?? device.local.get('cachedVault')).toEqual(previous);
    }
  });
});
