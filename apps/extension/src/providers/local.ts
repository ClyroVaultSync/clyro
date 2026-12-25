import type { SyncProvider, VaultPayload, VaultUpdatePayload, SyncResult } from '@clyro/shared-types';
import { NETWORK_ERROR, ProviderUnreachableError, fetchOrUnreachable } from './errors';

export interface LocalProviderConfig {
  baseUrl: string;
  pairingToken: string;
}

const CONFIG_KEY = 'localProviderConfig';

export async function setLocalConfig(config: LocalProviderConfig): Promise<void> {
  await chrome.storage.local.set({ [CONFIG_KEY]: config });
}

export async function getLocalConfig(): Promise<LocalProviderConfig | null> {
  const result = await chrome.storage.local.get(CONFIG_KEY);
  return (result[CONFIG_KEY] as LocalProviderConfig) || null;
}

export async function clearLocalConfig(): Promise<void> {
  await chrome.storage.local.remove(CONFIG_KEY);
}

type ApiResponse<T> =
  | { success: true; data: T }
  | { success: false; error: { code: string; message: string; details?: unknown } };

const NO_ANSWER: ApiResponse<never> = {
  success: false,
  error: { code: NETWORK_ERROR, message: 'Could not reach the Local Sync Server.' },
};

/**
 * Any failure to get an answer back — the server off, hung, or erroring, or something
 * else on its port — reads as NETWORK_ERROR, which vaultManager treats as "keep the
 * change queued". A 4xx is the server refusing, even when Fastify itself answers in
 * its own format rather than the API's.
 */
async function request<T>(config: LocalProviderConfig, path: string, init?: RequestInit): Promise<ApiResponse<T>> {
  try {
    const res = await fetchOrUnreachable(
      `${config.baseUrl}/api/v1${path}`,
      {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.pairingToken}`,
          ...(init?.headers || {}),
        },
      },
      'the Local Sync Server'
    );
    if (res.status === 413) {
      const message = 'Your vault is too large for this version of the Local Sync Server. Update the server from the Clyro website.';
      return { success: false, error: { code: 'PAYLOAD_TOO_LARGE', message } };
    }

    const body: unknown = await res.json();
    if (isApiResponse<T>(body)) return body;
    if (res.status < 400) return NO_ANSWER;
    const message = `The Local Sync Server gave an unexpected answer (${res.status}).`;
    return { success: false, error: { code: 'UNEXPECTED_RESPONSE', message } };
  } catch {
    return NO_ANSWER;
  }
}

function isApiResponse<T>(body: unknown): body is ApiResponse<T> {
  const reply = body as Partial<{ success: boolean; error: { code?: unknown } }> | null;
  return reply?.success === true || (reply?.success === false && typeof reply.error?.code === 'string');
}

/** Talks to the real Local Sync Server API in docs/API.md — pairing-token auth, optimistic-concurrency vault storage. */
export class LocalProvider implements SyncProvider {
  id = 'local' as const;

  constructor(private config: LocalProviderConfig) {}

  async getVault(): Promise<VaultPayload | null> {
    const res = await request<VaultPayload>(this.config, '/vault');
    if (res.success) return res.data;
    if (res.error.code === 'NOT_FOUND') return null;
    if (res.error.code === NETWORK_ERROR) throw new ProviderUnreachableError(res.error.message);
    throw new Error(res.error.message);
  }

  async createVault(payload: VaultPayload): Promise<SyncResult> {
    const res = await request(this.config, '/vault', { method: 'POST', body: JSON.stringify(payload) });
    if (res.success) return { success: true };
    return { success: false, error: res.error };
  }

  async updateVault(payload: VaultUpdatePayload): Promise<SyncResult> {
    const res = await request(this.config, '/vault', { method: 'PUT', body: JSON.stringify(payload) });
    if (res.success) return { success: true };
    return { success: false, error: res.error };
  }

  async deleteVault(): Promise<SyncResult> {
    const res = await request(this.config, '/vault', { method: 'DELETE' });
    if (res.success) return { success: true };
    return { success: false, error: res.error };
  }

  async isConnected(): Promise<boolean> {
    const res = await request(this.config, '/vault/metadata');
    return res.success || res.error.code === 'NOT_FOUND';
  }
}
