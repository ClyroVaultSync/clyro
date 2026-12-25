import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { VaultItem } from '@clyro/shared-types';
import { deriveVaultKey, encryptVault, decryptVault } from '@clyro/crypto';
import { FakeCloud, FakeDevice } from './testDevice';

/**
 * Changing the master password, end to end: the real vault code and the real
 * encryption, against an in-memory provider. Argon2id is slow on purpose, so each
 * password is derived for real once and then remembered.
 */

let device: FakeDevice;

vi.mock('../providers', () => ({ getActiveProvider: async () => device.provider }));

vi.mock('@clyro/crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('@clyro/crypto')>();
  // On globalThis, because restarting a worker below loads every module again.
  const derived = ((globalThis as { derivedKeys?: Map<string, Promise<Uint8Array>> }).derivedKeys ??= new Map());
  return {
    ...real,
    deriveVaultKey: (password: string, salt: string) => {
      const id = `${password}|${salt}`;
      if (!derived.has(id)) derived.set(id, real.deriveVaultKey(password, salt));
      return derived.get(id);
    },
  };
});

const SALT = 'MDEyMzQ1Njc4OWFiY2RlZg==';
const OTHER_SALT = 'ZmVkY2JhOTg3NjU0MzIxMA==';
const OLD = 'the old password';
const NEW = 'the new password';

function item(id: string, overrides: Partial<VaultItem> = {}): VaultItem {
  return {
    id,
    name: `Name ${id}`,
    url: `https://${id}.com`,
    username: `${id}@example.com`,
    password: `pw-${id}-ünï`,
    notes: `notes for ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

const ORIGINAL = [item('a'), item('b'), item('c')];
const QUEUED = item('saved-offline');

/** Starts this device's background worker, as Chrome does after stopping it: fresh modules, same storage. */
async function startWorker(on: FakeDevice) {
  device = on;
  on.stopAfterEffects = Infinity;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  global.chrome = on.chrome as any;
  vi.resetModules();
  const worker = await import('./vaultManager');
  const { importVault, exportVault } = await import('../services/exportImport');
  return { ...worker, importVault, exportVault };
}
type Worker = Awaited<ReturnType<typeof startWorker>>;

/** Lets work the worker started on its own finish, before the test looks at the result or moves to another device. */
async function settle(worker: Worker): Promise<void> {
  for (let i = 0; i < 3; i++) await worker.syncPendingChanges();
}

async function encryptedWith(password: string, items: VaultItem[], salt = SALT): Promise<string> {
  return encryptVault(await deriveVaultKey(password, salt), JSON.stringify({ items }));
}

async function readCloud(cloud: FakeCloud, password: string): Promise<VaultItem[] | null> {
  if (!cloud.vault) return null;
  try {
    return JSON.parse(await decryptVault(await deriveVaultKey(password, cloud.vault.vaultSalt), cloud.vault.encryptedVault)).items;
  } catch {
    return null;
  }
}

async function newCloud(): Promise<FakeCloud> {
  const cloud = new FakeCloud();
  cloud.vault = { encryptedVault: await encryptedWith(OLD, ORIGINAL), vaultVersion: 7, vaultSalt: SALT };
  return cloud;
}

/** A device that unlocked the vault with the old password, optionally with a change it couldn't send. */
async function unlockedDevice(cloud: FakeCloud, { queued = false } = {}): Promise<{ device: FakeDevice; worker: Worker }> {
  const created = new FakeDevice(cloud);
  const worker = await startWorker(created);
  expect(await worker.unlockVault(OLD)).toEqual({ success: true });
  await settle(worker);
  if (queued) {
    created.online = false;
    expect(await worker.applyVaultChange({ upsert: [QUEUED] })).toEqual({ success: true, synced: false });
    created.online = true;
  }
  created.effects = [];
  return { device: created, worker };
}

const byId = (items: VaultItem[] | null | undefined) => [...(items ?? [])].sort((a, b) => a.id.localeCompare(b.id));

describe('changing the master password', () => {
  beforeAll(async () => {
    await Promise.all([deriveVaultKey(OLD, SALT), deriveVaultKey(NEW, SALT), deriveVaultKey(OLD, OTHER_SALT)]);
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The pause before asking a second time whether a write landed.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void) => queueMicrotask(run)) as unknown as typeof setTimeout);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('re-encrypts everything, queued changes included, under the same salt', async () => {
    const cloud = await newCloud();
    const { device, worker } = await unlockedDevice(cloud, { queued: true });

    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({ success: true });

    expect(await readCloud(cloud, NEW)).toEqual([...ORIGINAL, QUEUED]);
    expect(await readCloud(cloud, OLD)).toBeNull();
    expect(cloud.vault).toMatchObject({ vaultSalt: SALT, vaultVersion: 8 });
    expect(device.local.get('cachedVault')).toEqual(cloud.vault);
    expect(device.pendingCount).toBe(0);

    // Still unlocked, now with the new key, online and offline alike.
    device.online = false;
    expect((await worker.getVaultItems()).data).toEqual([...ORIGINAL, QUEUED]);
  });

  it('refuses the old password afterwards and accepts the new one', async () => {
    const cloud = await newCloud();
    const { worker } = await unlockedDevice(cloud);
    await worker.changeMasterPassword(OLD, NEW);
    await worker.lockVault();

    expect(await worker.unlockVault(OLD)).toEqual({ success: false, error: 'Incorrect master password.' });
    expect(await worker.isVaultUnlocked()).toBe(false);
    expect(await worker.unlockVault(NEW)).toEqual({ success: true });
    expect((await worker.getVaultItems()).data).toEqual(ORIGINAL);
  });

  it('leaves a locked vault locked', async () => {
    const cloud = await newCloud();
    const { device, worker } = await unlockedDevice(cloud, { queued: true });
    await worker.lockVault();

    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({ success: true });

    expect(await worker.isVaultUnlocked()).toBe(false);
    expect(device.session.get('vaultKey')).toBeUndefined();
    expect(await readCloud(cloud, NEW)).toEqual([...ORIGINAL, QUEUED]);
    expect(await worker.unlockVault(NEW)).toEqual({ success: true });
  });

  it('stays locked if the user locks the vault while it is being changed', async () => {
    const cloud = await newCloud();
    const { worker } = await unlockedDevice(cloud);
    cloud.beforeNextUpdate = () => void worker.lockVault();

    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({ success: true });

    expect(await worker.isVaultUnlocked()).toBe(false);
  });

  it('refuses a wrong current password without writing anything', async () => {
    const cloud = await newCloud();
    const before = cloud.vault;
    const { device, worker } = await unlockedDevice(cloud, { queued: true });

    const result = await worker.changeMasterPassword(NEW, 'something else');

    expect(result).toMatchObject({ success: false, code: 'WRONG_PASSWORD' });
    expect(cloud.vault).toEqual(before);
    expect(device.effects).toEqual([]);
    expect(device.pendingCount).toBe(1);
  });

  it.each([
    ['too short', OLD, 'short12'],
    ['the same as the current one', OLD, OLD],
  ])('refuses a new password that is %s', async (_why, current, next) => {
    const { device, worker } = await unlockedDevice(await newCloud());

    expect(await worker.changeMasterPassword(current, next)).toMatchObject({ success: false, code: 'INVALID_NEW_PASSWORD' });
    expect(device.effects).toEqual([]);
  });

  it('starts again from the newer vault when another device saves first', async () => {
    const cloud = await newCloud();
    const { worker } = await unlockedDevice(cloud, { queued: true });
    const fromElsewhere = await encryptedWith(OLD, [...ORIGINAL, item('elsewhere')]);
    cloud.beforeNextUpdate = () => (cloud.vault = { encryptedVault: fromElsewhere, vaultVersion: 8, vaultSalt: SALT });

    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({ success: true });

    expect(await readCloud(cloud, NEW)).toEqual([...ORIGINAL, item('elsewhere'), QUEUED]);
    expect(cloud.vault?.vaultVersion).toBe(9);
  });

  it("notices another device's save landing on top of the change, and changes that one too", async () => {
    // Google Drive can't refuse the crossing write, so both devices are told they succeeded.
    const cloud = await newCloud();
    const { worker } = await unlockedDevice(cloud, { queued: true });
    const fromElsewhere = await encryptedWith(OLD, [...ORIGINAL, item('elsewhere')]);
    cloud.afterNextUpdate = () => (cloud.vault = { encryptedVault: fromElsewhere, vaultVersion: 8, vaultSalt: SALT });

    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({ success: true });

    expect(await readCloud(cloud, NEW)).toEqual([...ORIGINAL, item('elsewhere'), QUEUED]);
  });

  it('is not confused by a provider that answers with the old vault right after storing the new one', async () => {
    const cloud = await newCloud();
    const { device, worker } = await unlockedDevice(cloud, { queued: true });
    const before = structuredClone(cloud.vault);
    const { getVault } = device.provider;
    let reads = 0;
    vi.spyOn(device.provider, 'getVault').mockImplementation(async () => (++reads === 2 ? before : getVault()));

    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({ success: true });

    expect(cloud.vault?.vaultVersion).toBe(8);
    expect(await readCloud(cloud, NEW)).toEqual([...ORIGINAL, QUEUED]);
    expect((await worker.getVaultItems()).data).toEqual([...ORIGINAL, QUEUED]);
  });

  it('takes the word of a provider that stored the vault and then could not be asked again', async () => {
    const cloud = await newCloud();
    const { device, worker } = await unlockedDevice(cloud, { queued: true });
    cloud.afterNextUpdate = () => (device.online = false);

    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({ success: true });

    expect((await worker.getVaultItems()).data).toEqual([...ORIGINAL, QUEUED]);
  });

  it('gives up without changing anything when the vault keeps moving', async () => {
    const cloud = await newCloud();
    const { device, worker } = await unlockedDevice(cloud, { queued: true });
    const update = vi.spyOn(device.provider, 'updateVault').mockResolvedValue({ success: false, error: { code: 'CONFLICT', message: 'x' } });

    const result = await worker.changeMasterPassword(OLD, NEW);

    expect(update).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ success: false, code: 'CHANGE_FAILED', error: expect.stringContaining('Nothing was changed.') });
    expect(await readCloud(cloud, OLD)).toEqual(ORIGINAL);
    expect(device.effects).toEqual([]);
  });

  it('stops if the vault is replaced or changed by another device part-way', async () => {
    const cloud = await newCloud();
    const { worker } = await unlockedDevice(cloud);
    const replacement = { encryptedVault: await encryptedWith(OLD, [item('z')], OTHER_SALT), vaultVersion: 8, vaultSalt: OTHER_SALT };
    cloud.beforeNextUpdate = () => (cloud.vault = replacement);

    expect(await worker.changeMasterPassword(OLD, NEW)).toMatchObject({ success: false, code: 'CHANGE_FAILED' });
    expect(cloud.vault).toEqual(replacement);
  });

  it('needs a connection, and never uses the cached copy instead', async () => {
    const cloud = await newCloud();
    const { device, worker } = await unlockedDevice(cloud, { queued: true });
    device.online = false;

    const result = await worker.changeMasterPassword(OLD, NEW);

    expect(result).toEqual({
      success: false,
      code: 'CHANGE_FAILED',
      error: 'Changing the master password needs a connection to your storage. Nothing was changed.',
    });
    expect(device.effects).toEqual([]);
  });

  it('reports a refused write as nothing changed, and keeps the queue', async () => {
    const cloud = await newCloud();
    const { device, worker } = await unlockedDevice(cloud, { queued: true });
    vi.spyOn(device.provider, 'updateVault').mockResolvedValue({ success: false, error: { code: 'DRIVE_ERROR', message: 'Drive API error (403).' } });

    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({
      success: false,
      code: 'CHANGE_FAILED',
      error: 'Drive API error (403). Nothing was changed.',
    });
    expect(device.effects).toEqual([]);
    expect(device.pendingCount).toBe(1);
  });

  it('succeeds when the write landed but its answer was lost', async () => {
    const cloud = await newCloud();
    const { device, worker } = await unlockedDevice(cloud, { queued: true });
    device.loseAnswerToNextUpdate = true;

    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({ success: true });

    expect((await worker.getVaultItems()).data).toEqual([...ORIGINAL, QUEUED]);
    expect(device.pendingCount).toBe(0);
  });

  it('says nothing was changed when the write never arrived', async () => {
    const cloud = await newCloud();
    const { device, worker } = await unlockedDevice(cloud, { queued: true });
    vi.spyOn(device.provider, 'updateVault').mockResolvedValue({ success: false, error: { code: 'NETWORK_ERROR', message: 'x' } });

    const result = await worker.changeMasterPassword(OLD, NEW);

    expect(result).toMatchObject({ code: 'CHANGE_FAILED', error: 'Your storage could not be reached. Nothing was changed.' });
    expect((await worker.getVaultItems()).data).toEqual([...ORIGINAL, QUEUED]);
  });

  it('admits it when it cannot find out, touches nothing here, and recovers either way', async () => {
    const cloud = await newCloud();
    const { device, worker } = await unlockedDevice(cloud, { queued: true });
    device.loseAnswerToNextUpdate = true;
    // Answers the read before the write, then goes silent.
    const { getVault } = device.provider;
    let reads = 0;
    vi.spyOn(device.provider, 'getVault').mockImplementation(async () => {
      if (++reads === 2) device.online = false;
      return getVault();
    });

    expect(await worker.changeMasterPassword(OLD, NEW)).toMatchObject({ success: false, code: 'CHANGE_UNCONFIRMED' });
    expect(device.effects).toEqual(['cloud.update']);
    expect(device.pendingCount).toBe(1);

    // Back online: it did land, so the vault asks for the new password, and nothing is lost.
    device.online = true;
    await expectEverythingRecovered(device, worker, cloud);
  });
});

/**
 * What the user would do from here: look at the vault, and when it's locked, try the
 * passwords in the order the messages say. Ends with nothing missing, whatever happened before.
 */
async function expectEverythingRecovered(on: FakeDevice, worker: Worker, cloud: FakeCloud): Promise<void> {
  let items = await worker.getVaultItems();
  if (!items.success) {
    expect(await worker.isVaultUnlocked()).toBe(false);
    let unlock = await worker.unlockVault(NEW);
    if (!unlock.success) {
      const old = await worker.unlockVault(OLD);
      if (!old.success) {
        expect(unlock.error).toContain('Enter that one first');
        expect(old.error).toContain('previous master password');
        unlock = await worker.unlockVault(NEW);
        expect(unlock).toEqual({ success: true });
      }
    }
    items = await worker.getVaultItems();
  }
  await settle(worker);

  expect(byId(items.data)).toEqual(byId([...ORIGINAL, QUEUED]));
  expect(on.pendingCount).toBe(0);
  const stored = (await readCloud(cloud, NEW)) ?? (await readCloud(cloud, OLD));
  expect(byId(stored)).toEqual(byId([...ORIGINAL, QUEUED]));
  expect(cloud.vault?.vaultSalt).toBe(SALT);
}

describe('the worker being stopped while the master password is changed', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const STEPS = {
    unlocked: ['cloud.update', 'session.set vaultKey+previousVaultKey', 'local.remove pendingChanges', 'local.set cachedVault'],
    locked: ['cloud.update', 'local.remove pendingChanges', 'local.set cachedVault'],
  };

  for (const state of ['unlocked', 'locked'] as const) {
    it(`writes in the expected order (${state})`, async () => {
      const { device, worker } = await unlockedDevice(await newCloud(), { queued: true });
      if (state === 'locked') await worker.lockVault();
      device.effects = [];

      await worker.changeMasterPassword(OLD, NEW);

      expect(device.effects).toEqual(STEPS[state]);
    });

    for (let step = 0; step <= STEPS[state].length; step++) {
      const where = step === 0 ? 'before the write' : `after "${STEPS[state][step - 1]}"`;
      it(`loses nothing when stopped ${where} (${state})`, async () => {
        const cloud = await newCloud();
        const { device, worker } = await unlockedDevice(cloud, { queued: true });
        if (state === 'locked') await worker.lockVault();
        device.effects = [];

        device.stopAfterEffects = step;
        void worker.changeMasterPassword(OLD, NEW);
        await vi.waitFor(async () => {
          expect(device.effects).toHaveLength(step);
          // Give a worker that should have stopped the chance to prove otherwise.
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(device.effects).toEqual(STEPS[state].slice(0, step));
        });

        await expectEverythingRecovered(device, await startWorker(device), cloud);
      });
    }
  }
});

describe('a master password changed on another device', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function changeElsewhere(cloud: FakeCloud): Promise<void> {
    const { worker } = await unlockedDevice(cloud);
    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({ success: true });
    await settle(worker);
  }

  it('locks this device, says why, and brings its unsent changes along to the new password', async () => {
    const cloud = await newCloud();
    const { device: second } = await unlockedDevice(cloud, { queued: true });
    await changeElsewhere(cloud);
    const worker = await startWorker(second);

    expect(await worker.getVaultItems()).toEqual({ success: false, error: 'Your master password was changed. Unlock with the new one.' });
    expect(await worker.isVaultUnlocked()).toBe(false);
    expect(await worker.wasPasswordChanged()).toBe(true);
    expect(second.chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'VAULT_LOCKED' });
    expect(second.pendingCount).toBe(1);

    expect((await worker.unlockVault(OLD)).error).toContain('previous master password');
    expect(second.pendingCount).toBe(1);

    expect(await worker.unlockVault(NEW)).toEqual({ success: true });
    await settle(worker);
    expect(await worker.wasPasswordChanged()).toBe(false);
    expect(second.session.get('previousVaultKey')).toBeNull();
    expect(second.pendingCount).toBe(0);
    expect(await readCloud(cloud, NEW)).toEqual([...ORIGINAL, QUEUED]);
  });

  it('keeps a change being saved at the moment it is discovered', async () => {
    const cloud = await newCloud();
    const { device: second } = await unlockedDevice(cloud);
    await changeElsewhere(cloud);
    const worker = await startWorker(second);

    expect(await worker.applyVaultChange({ upsert: [QUEUED] })).toEqual({ success: true, synced: false });
    expect(await worker.isVaultUnlocked()).toBe(false);

    await worker.unlockVault(NEW);
    await settle(worker);
    expect(await readCloud(cloud, NEW)).toEqual([...ORIGINAL, QUEUED]);
  });

  it('is found out by a background sync too', async () => {
    const cloud = await newCloud();
    const { device: second } = await unlockedDevice(cloud, { queued: true });
    await changeElsewhere(cloud);
    const worker = await startWorker(second);

    expect((await worker.syncPendingChanges()).pendingCount).toBe(1);
    expect(await worker.wasPasswordChanged()).toBe(true);
  });

  it('asks for the previous password once when that key is gone, instead of dropping the changes', async () => {
    const cloud = await newCloud();
    const { device: second } = await unlockedDevice(cloud, { queued: true });
    await changeElsewhere(cloud);
    // Locked, or the browser restarted, before this device noticed anything.
    second.session.clear();
    const worker = await startWorker(second);

    const refused = await worker.unlockVault(NEW);
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('1 change waiting to sync');
    expect(await worker.isVaultUnlocked()).toBe(false);
    expect(second.pendingCount).toBe(1);

    expect((await worker.unlockVault(OLD)).error).toContain('previous master password');
    expect(await worker.unlockVault(NEW)).toEqual({ success: true });
    await settle(worker);
    expect(await readCloud(cloud, NEW)).toEqual([...ORIGINAL, QUEUED]);
  });

  it('unlocks straight away with the new password when nothing was waiting', async () => {
    const cloud = await newCloud();
    const { device: second } = await unlockedDevice(cloud);
    await changeElsewhere(cloud);
    second.session.clear();
    const worker = await startWorker(second);

    expect(await worker.unlockVault(NEW)).toEqual({ success: true });
    expect((await worker.getVaultItems()).data).toEqual(ORIGINAL);
  });

  it('still opens the offline copy with the old password until this device is online again', async () => {
    const cloud = await newCloud();
    const { device: second } = await unlockedDevice(cloud, { queued: true });
    await changeElsewhere(cloud);
    second.session.clear();
    second.online = false;
    const worker = await startWorker(second);

    expect(await worker.unlockVault(NEW)).toMatchObject({ success: false });
    expect(await worker.unlockVault(OLD)).toEqual({ success: true });
    expect((await worker.getVaultItems()).data).toEqual([...ORIGINAL, QUEUED]);
    await settle(worker);

    second.online = true;
    await expectEverythingRecovered(second, worker, cloud);
  });

  it('survives the worker being stopped at any point of finding out', async () => {
    for (let step = 0; step <= 2; step++) {
      const cloud = await newCloud();
      const { device: second } = await unlockedDevice(cloud, { queued: true });
      await changeElsewhere(cloud);
      const worker = await startWorker(second);

      second.effects = [];
      second.stopAfterEffects = step;
      void worker.getVaultItems();
      await vi.waitFor(() => expect(second.effects).toHaveLength(step));

      await expectEverythingRecovered(second, await startWorker(second), cloud);
    }
  });

  it('survives the worker being stopped at any point of the unlock that follows', async () => {
    // Three writes to unlock, then four to send the changes that were waiting.
    for (let step = 0; step <= 7; step++) {
      const cloud = await newCloud();
      const { device: second } = await unlockedDevice(cloud, { queued: true });
      await changeElsewhere(cloud);
      const worker = await startWorker(second);
      await worker.getVaultItems();

      second.effects = [];
      second.stopAfterEffects = step;
      void worker.unlockVault(NEW);
      await vi.waitFor(() => expect(second.effects).toHaveLength(step));

      await expectEverythingRecovered(second, await startWorker(second), cloud);
    }
  });

  // Not noticed yet: the old key is still in place, so a sync that finds the queue under the new one would discard it.
  it.each([
    ['straight away', false],
    ['after trying the old password', true],
  ])('survives being stopped while unlocking %s, with the old key still in place', async (_when, triedOldFirst) => {
    // Up to two writes to retire the old key, three to unlock, then four to send the changes that were waiting.
    for (let step = 0; step <= 9; step++) {
      const cloud = await newCloud();
      const { device: second } = await unlockedDevice(cloud, { queued: true });
      await changeElsewhere(cloud);
      const worker = await startWorker(second);
      if (triedOldFirst) expect((await worker.unlockVault(OLD)).error).toContain('previous master password');
      expect(second.session.get('vaultKey')).toBeTruthy();

      second.effects = [];
      second.stopAfterEffects = step;
      void worker.unlockVault(NEW);
      await vi.waitFor(() => expect(second.effects).toHaveLength(step));

      // The retry alarm is what gets there first.
      const restarted = await startWorker(second);
      await restarted.syncPendingChanges();
      await expectEverythingRecovered(second, restarted, cloud);
    }
  });

  it('a refused unlock leaves an open vault open', async () => {
    const cloud = await newCloud();
    const { device: second } = await unlockedDevice(cloud, { queued: true });
    await changeElsewhere(cloud);
    const worker = await startWorker(second);
    // A queue neither key can read.
    second.local.set('pendingChanges', { encryptedChanges: await encryptedWith(OLD, [], OTHER_SALT), count: 1, lastError: null });

    expect((await worker.unlockVault(NEW)).error).toContain('1 change waiting to sync');

    expect(await worker.isVaultUnlocked()).toBe(true);
    expect(second.pendingCount).toBe(1);
  });

  it('does not take a bad answer from the provider for a changed password', async () => {
    const cloud = await newCloud();
    const { device: second, worker } = await unlockedDevice(cloud, { queued: true });

    for (const answer of [{}, { error: 'nope' }, { encryptedVault: 'not base64!', vaultVersion: 9, vaultSalt: SALT }]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cloud.vault = answer as any;
      await worker.getVaultItems();
      await worker.syncPendingChanges();
      expect(await worker.isVaultUnlocked()).toBe(true);
      expect(second.pendingCount).toBe(1);
    }
  });

  it("does not mistake this device's own change for one, however the reads interleave", async () => {
    const cloud = await newCloud();
    const { worker } = await unlockedDevice(cloud, { queued: true });
    let duringTheChange: Promise<unknown> = Promise.resolve();
    cloud.afterNextUpdate = () => (duringTheChange = worker.getVaultItems());

    expect(await worker.changeMasterPassword(OLD, NEW)).toEqual({ success: true });

    expect(await duringTheChange).toEqual({ success: true, data: [...ORIGINAL, QUEUED] });
    expect(await worker.isVaultUnlocked()).toBe(true);
    expect(await worker.wasPasswordChanged()).toBe(false);
  });

  it('a save made while the password is changing uses the new key', async () => {
    const cloud = await newCloud();
    const { worker } = await unlockedDevice(cloud);

    const [changed, saved] = await Promise.all([worker.changeMasterPassword(OLD, NEW), worker.applyVaultChange({ upsert: [QUEUED] })]);

    expect(changed).toEqual({ success: true });
    expect(saved).toEqual({ success: true, synced: true });
    expect(await readCloud(cloud, NEW)).toEqual([...ORIGINAL, QUEUED]);
  });

  it('locking forgets the previous key as well', async () => {
    const cloud = await newCloud();
    const { device: second } = await unlockedDevice(cloud);
    await changeElsewhere(cloud);
    const worker = await startWorker(second);
    await worker.getVaultItems();
    expect(await worker.wasPasswordChanged()).toBe(true);

    await worker.lockVault();

    expect(second.session.size).toBe(0);
    expect(await worker.wasPasswordChanged()).toBe(false);
  });
});

describe('a vault replaced by a restored backup on another device', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function replaceElsewhere(cloud: FakeCloud): Promise<void> {
    const other = await startWorker(new FakeDevice(cloud));
    const backup = {
      version: 1,
      encryptedVault: await encryptedWith(OLD, [item('z')], OTHER_SALT),
      vaultVersion: 3,
      vaultSalt: OTHER_SALT,
      exportedAt: 't',
    };
    expect(await other.importVault(JSON.stringify(backup), OLD)).toEqual({ success: true });
    await settle(other);
  }

  it('locks this device without calling it a password change, and never merges its queue into the new vault', async () => {
    const cloud = await newCloud();
    const { device: second } = await unlockedDevice(cloud, { queued: true });
    await replaceElsewhere(cloud);
    const worker = await startWorker(second);

    expect((await worker.getVaultItems()).error).toContain('replaced from a backup');
    expect(await worker.isVaultUnlocked()).toBe(false);
    expect(await worker.wasPasswordChanged()).toBe(false);

    expect(await worker.unlockVault(OLD)).toEqual({ success: true });
    await settle(worker);
    expect((await worker.getVaultItems()).data).toEqual([item('z')]);
    expect(await readCloud(cloud, OLD)).toEqual([item('z')]);
    expect(second.pendingCount).toBe(0);
  });

  it('a wrong password says the vault was replaced, and keeps the queue and the offline copy', async () => {
    const cloud = await newCloud();
    const { device: second } = await unlockedDevice(cloud, { queued: true });
    const cachedBefore = second.local.get('cachedVault');
    await replaceElsewhere(cloud);
    const worker = await startWorker(second);
    await worker.lockVault();

    expect((await worker.unlockVault('some other password')).error).toContain('replaced from a backup');
    expect(second.pendingCount).toBe(1);
    expect(second.local.get('cachedVault')).toEqual(cachedBefore);
  }, 30_000);
});
