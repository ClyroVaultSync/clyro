import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildApp } from '../app';
import { createPairingToken } from '../services/pairingTokens';
import { db } from '../db';

const ALLOWED_ORIGIN = 'chrome-extension://cdaicnajdmjjdmghjblobeegdbdniiif';
const MIB = 1024 * 1024;

describe('Vault Routes', () => {
  let app: ReturnType<typeof buildApp>;
  let token: string;

  const vaultPayload = {
    encryptedVault: 'encrypted-data',
    vaultSalt: 'test-salt',
    vaultVersion: 1,
  };

  function authHeaders() {
    return { origin: ALLOWED_ORIGIN, authorization: `Bearer ${token}` };
  }

  function createVault(overrides: Partial<typeof vaultPayload> = {}) {
    return app.inject({
      method: 'POST',
      url: '/api/v1/vault',
      headers: authHeaders(),
      payload: { ...vaultPayload, ...overrides },
    });
  }

  function updateVault(payload: Partial<typeof vaultPayload>) {
    return app.inject({ method: 'PUT', url: '/api/v1/vault', headers: authHeaders(), payload });
  }

  function readVault() {
    return app.inject({ method: 'GET', url: '/api/v1/vault', headers: authHeaders() });
  }

  beforeEach(async () => {
    db.exec('DELETE FROM vault; DELETE FROM pairing_tokens;');
    token = createPairingToken();
    app = buildApp();
    await app.ready();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('authentication', () => {
    it('rejects a request with no pairing token', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/vault',
        headers: { origin: ALLOWED_ORIGIN },
      });

      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('UNAUTHORIZED');
    });

    it('rejects a request with an invalid pairing token', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/vault',
        headers: { origin: ALLOWED_ORIGIN, authorization: 'Bearer not-a-real-token' },
      });

      expect(response.statusCode).toBe(401);
    });

    it('rejects a request from a disallowed origin', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/vault',
        headers: { origin: 'https://evil.example', authorization: `Bearer ${token}` },
      });

      expect(response.statusCode).toBe(401);
    });

    it('accepts a request with a valid token and no Origin header', async () => {
      // Chrome omits Origin on plain GET fetches from an extension service
      // worker to a host_permissions-covered target, even though it sends it
      // reliably on POST/PUT/DELETE — a missing origin must not be rejected.
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/vault',
        headers: { authorization: `Bearer ${token}` },
      });

      expect(response.statusCode).toBe(404); // no vault created yet in this test, but auth passed
    });

    it('accepts localhost:3000 only when ALLOWED_ORIGINS lists it', async () => {
      const headers = { ...authHeaders(), origin: 'http://localhost:3000' };
      const request = () => app.inject({ method: 'GET', url: '/api/v1/vault/metadata', headers });

      expect((await request()).statusCode).toBe(401);

      vi.stubEnv('ALLOWED_ORIGINS', 'http://localhost:3000');
      expect((await request()).statusCode).toBe(404); // no vault yet, but auth passed
    });
  });

  describe('last_used_at', () => {
    function lastUsedAt() {
      return (db.prepare('SELECT last_used_at FROM pairing_tokens').get() as { last_used_at: string | null }).last_used_at;
    }

    it('is written on first use, then at most once an hour', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime('2026-01-01T10:00:00.000Z');
      expect(lastUsedAt()).toBeNull();

      await readVault();
      expect(lastUsedAt()).toBe('2026-01-01T10:00:00.000Z');

      vi.setSystemTime('2026-01-01T10:59:59.000Z');
      await readVault();
      expect(lastUsedAt()).toBe('2026-01-01T10:00:00.000Z');

      vi.setSystemTime('2026-01-01T11:00:00.000Z');
      await readVault();
      expect(lastUsedAt()).toBe('2026-01-01T11:00:00.000Z');
    });

    it('does not fail the request when it cannot be written', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await createVault();
      db.exec(`
        UPDATE pairing_tokens SET last_used_at = NULL;
        CREATE TRIGGER disk_full BEFORE UPDATE ON pairing_tokens BEGIN SELECT RAISE(ABORT, 'disk full'); END;
      `);

      try {
        const response = await readVault();

        expect(response.statusCode).toBe(200);
        expect(response.json().data.encryptedVault).toBe('encrypted-data');
        expect(warn).toHaveBeenCalledOnce();
        expect(lastUsedAt()).toBeNull();
      } finally {
        db.exec('DROP TRIGGER disk_full');
      }
    });
  });

  describe('large vaults', () => {
    it('stores a 2 MiB vault through POST and PUT', async () => {
      const created = 'a'.repeat(2 * MIB);
      const updated = 'b'.repeat(2 * MIB);

      expect((await createVault({ encryptedVault: created })).statusCode).toBe(201);
      expect((await readVault()).json().data.encryptedVault === created).toBe(true);

      expect((await updateVault({ encryptedVault: updated, vaultVersion: 2 })).statusCode).toBe(200);
      expect((await readVault()).json().data.encryptedVault === updated).toBe(true);
    });

    it('answers 413 in the API error shape above 16 MiB and keeps the stored vault', async () => {
      await createVault();
      const tooLarge = 'a'.repeat(16 * MIB);

      for (const response of [await createVault({ encryptedVault: tooLarge }), await updateVault({ encryptedVault: tooLarge, vaultVersion: 2 })]) {
        expect(response.statusCode).toBe(413);
        expect(response.json()).toEqual({ success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: expect.any(String) } });
      }
      expect((await readVault()).json().data.encryptedVault).toBe('encrypted-data');
    });

    it('lets the caller finish sending a too large vault, so a real connection gets the 413 and not a reset', async () => {
      const response = await createVault({ encryptedVault: 'a'.repeat(16 * MIB) });

      expect(response.statusCode).toBe(413);
      expect(response.headers.connection).not.toBe('close');
    });

    it('answers 401, not 413, to an oversized request without a pairing token', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/vault',
        headers: { origin: ALLOWED_ORIGIN },
        payload: { ...vaultPayload, encryptedVault: 'a'.repeat(16 * MIB) },
      });

      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('UNAUTHORIZED');
    });
  });

  describe('errors raised by Fastify itself', () => {
    it('answers malformed JSON with 400 in the API error shape', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/v1/vault',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        payload: '{"encryptedVault": oops',
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ success: false, error: { code: 'BAD_REQUEST', message: expect.any(String) } });
      expect(response.body).not.toContain('oops');
    });

    it('answers an unknown address with a code the extension cannot mistake for "no vault yet"', async () => {
      const response = await app.inject({ method: 'GET', url: '/somewhere/api/v1/vault', headers: authHeaders() });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ success: false, error: { code: 'ROUTE_NOT_FOUND', message: expect.any(String) } });
    });
  });

  describe('GET /', () => {
    it('should return vault successfully', async () => {
      await createVault();

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/vault',
        headers: authHeaders(),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data.vaultVersion).toBe(1);
      expect(response.json().data.vaultSalt).toBe('test-salt');
    });

    it('should return 404 if no vault exists', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/vault',
        headers: authHeaders(),
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('NOT_FOUND');
    });
  });

  describe('GET /metadata', () => {
    it('should return metadata successfully', async () => {
      await createVault();

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/vault/metadata',
        headers: authHeaders(),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data.vaultVersion).toBe(1);
    });

    it('should return 404 if no vault exists', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/vault/metadata',
        headers: authHeaders(),
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe('POST /', () => {
    it('should create a vault successfully', async () => {
      const response = await createVault();

      expect(response.statusCode).toBe(201);
      expect(response.json().data.vaultVersion).toBe(1);
    });

    it('should return 422 if vaultSalt is missing', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/vault',
        headers: authHeaders(),
        payload: { encryptedVault: 'encrypted-data', vaultVersion: 1 },
      });

      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 409 if vault already exists', async () => {
      await createVault();
      const response = await createVault();

      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('CONFLICT');
    });
  });

  describe('PUT /', () => {
    it('should update vault successfully', async () => {
      await createVault();

      const response = await app.inject({
        method: 'PUT',
        url: '/api/v1/vault',
        headers: authHeaders(),
        payload: { encryptedVault: 'new-encrypted-data', vaultVersion: 2 },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data.vaultVersion).toBe(2);
      expect(response.json().data.encryptedVault).toBe('new-encrypted-data');
    });

    it.each([
      ['equal', 5],
      ['lower', 4],
    ])('should return 409 and change nothing if the vault version is %s', async (_label, vaultVersion) => {
      await createVault({ vaultVersion: 5 });
      const before = (await readVault()).json().data;

      const response = await updateVault({ encryptedVault: 'new-encrypted-data', vaultVersion });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        success: false,
        error: {
          code: 'CONFLICT',
          message: 'Version conflict: your vault version is out of date.',
          details: { serverVersion: 5, lastModified: before.lastModified },
        },
      });
      expect((await readVault()).json().data).toEqual(before);
    });

    it('stores the submitted version when it is higher and never changes the salt', async () => {
      await createVault({ vaultVersion: 5 });

      const response = await updateVault({ encryptedVault: 'new-encrypted-data', vaultVersion: 9, vaultSalt: 'another-salt' });

      expect(response.statusCode).toBe(200);
      expect((await readVault()).json().data).toMatchObject({
        encryptedVault: 'new-encrypted-data',
        vaultVersion: 9,
        vaultSalt: 'test-salt',
      });
    });

    it('should return 404 if no vault exists', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/v1/vault',
        headers: authHeaders(),
        payload: { encryptedVault: 'new-encrypted-data', vaultVersion: 2 },
      });

      expect(response.statusCode).toBe(404);
    });

    it('should return 422 for invalid body', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/v1/vault',
        headers: authHeaders(),
        payload: { vaultVersion: 'not-a-number', encryptedVault: 'test' },
      });

      expect(response.statusCode).toBe(422);
    });
  });

  describe('DELETE /', () => {
    it('should delete vault successfully', async () => {
      await createVault();

      const response = await app.inject({
        method: 'DELETE',
        url: '/api/v1/vault',
        headers: authHeaders(),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
    });

    it('should return 404 if no vault exists', async () => {
      const response = await app.inject({
        method: 'DELETE',
        url: '/api/v1/vault',
        headers: authHeaders(),
      });

      expect(response.statusCode).toBe(404);
    });
  });
});
