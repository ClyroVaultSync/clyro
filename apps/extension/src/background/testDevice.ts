import { vi } from 'vitest';
import type { SyncProvider, SyncResult, VaultPayload } from '@clyro/shared-types';

/**
 * Test doubles for the tests that run the real vault code, real encryption included:
 * a storage provider and the devices sharing it, any of which can lose its
 * connection or have its worker stopped between two steps.
 */

/** What a provider holds. Shared by every FakeDevice connected to it. */
export class FakeCloud {
  vault: VaultPayload | null = null;
  /** Runs just before the next write is checked, to let another device get in first. */
  beforeNextUpdate: (() => void) | null = null;
  /** Runs just after the next write lands, like a save that crossed it on Google Drive. */
  afterNextUpdate: (() => void) | null = null;
}

const never = () => new Promise<never>(() => {});

export class FakeDevice {
  readonly local = new Map<string, unknown>();
  readonly session = new Map<string, unknown>();
  /** Everything this device wrote anywhere, in order. */
  effects: string[] = [];
  online = true;
  /** The next write lands, but the answer never arrives, and neither does anything after it until this many reads later. */
  loseAnswerToNextUpdate = false;
  readsFailAfterLostAnswer = 0;
  /** Stops the worker right after this many effects. Nothing it was doing continues. */
  stopAfterEffects = Infinity;

  constructor(readonly cloud: FakeCloud) {}

  private async effect(name: string, apply: () => void): Promise<void> {
    if (this.effects.length >= this.stopAfterEffects) return never();
    apply();
    this.effects.push(name);
    if (this.effects.length >= this.stopAfterEffects) return never();
  }

  private area(name: 'local' | 'session') {
    const values = this[name];
    return {
      get: vi.fn(async (key: string) => (values.has(key) ? { [key]: structuredClone(values.get(key)) } : {})),
      set: vi.fn((items: Record<string, unknown>) =>
        this.effect(`${name}.set ${Object.keys(items).join('+')}`, () => {
          for (const [key, value] of Object.entries(items)) values.set(key, structuredClone(value));
        })
      ),
      remove: vi.fn((keys: string | string[]) =>
        this.effect(`${name}.remove ${[keys].flat().join('+')}`, () => {
          for (const key of [keys].flat()) values.delete(key);
        })
      ),
    };
  }

  /** The chrome.* APIs the background modules use. */
  readonly chrome = {
    storage: { local: this.area('local'), session: this.area('session') },
    alarms: { create: vi.fn().mockResolvedValue(undefined), clear: vi.fn().mockResolvedValue(true) },
    runtime: { sendMessage: vi.fn().mockResolvedValue(undefined) },
  };

  /** This device's connection to the cloud. Behaves like the real providers: the version decides conflicts, the salt never changes. */
  readonly provider: SyncProvider = {
    id: 'google-drive',
    getVault: async () => {
      await this.connection();
      return structuredClone(this.cloud.vault);
    },
    createVault: async (payload) =>
      this.write('cloud.create', () => {
        if (this.cloud.vault) return conflict;
        this.cloud.vault = structuredClone(payload);
        return { success: true };
      }),
    updateVault: async (payload) =>
      this.write('cloud.update', () => {
        this.cloud.beforeNextUpdate?.();
        this.cloud.beforeNextUpdate = null;
        const { vault } = this.cloud;
        if (!vault) return { success: false, error: { code: 'NOT_FOUND', message: 'No vault.' } };
        if (vault.vaultVersion >= payload.vaultVersion) return conflict;
        this.cloud.vault = { ...payload, vaultSalt: vault.vaultSalt };
        this.cloud.afterNextUpdate?.();
        this.cloud.afterNextUpdate = null;
        return { success: true };
      }),
    deleteVault: async () =>
      this.write('cloud.delete', () => {
        this.cloud.vault = null;
        return { success: true };
      }),
    isConnected: async () => this.online,
  };

  private async connection(): Promise<void> {
    const { ProviderUnreachableError } = await import('../providers/errors');
    if (this.readsFailAfterLostAnswer > 0) {
      this.readsFailAfterLostAnswer--;
      throw new ProviderUnreachableError('Could not reach Google Drive.');
    }
    if (!this.online) throw new ProviderUnreachableError('Could not reach Google Drive.');
  }

  private async write(name: string, apply: () => SyncResult): Promise<SyncResult> {
    if (!this.online) return networkError;
    let result: SyncResult = networkError;
    await this.effect(name, () => {
      result = apply();
    });
    if (!this.loseAnswerToNextUpdate) return result;
    this.loseAnswerToNextUpdate = false;
    return networkError;
  }

  /** What the UI would show as waiting to sync. */
  get pendingCount(): number {
    return (this.local.get('pendingChanges') as { count: number } | undefined)?.count ?? 0;
  }
}

const conflict: SyncResult = { success: false, error: { code: 'CONFLICT', message: 'Vault was modified elsewhere.' } };
const networkError: SyncResult = { success: false, error: { code: 'NETWORK_ERROR', message: 'Could not reach Google Drive.' } };
