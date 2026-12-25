import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildApp } from '../app';
import { db } from '../db';

const ALLOWED_ORIGIN = 'chrome-extension://cdaicnajdmjjdmghjblobeegdbdniiif';

describe('Pairing Routes', () => {
  let app: ReturnType<typeof buildApp>;

  function initiate(headers: Record<string, string> = { origin: ALLOWED_ORIGIN }) {
    return app.inject({ method: 'POST', url: '/api/v1/pairing/initiate', headers });
  }

  beforeEach(async () => {
    db.exec('DELETE FROM pairing_tokens;');
    app = buildApp();
    await app.ready();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('POST /initiate', () => {
    it('issues a pairing token', async () => {
      const response = await initiate();

      expect(response.statusCode).toBe(200);
      const token = response.json().data.pairingToken;
      expect(typeof token).toBe('string');
      expect(token.length).toBeGreaterThan(20);
    });

    it('stores only a hash of the issued token, never the raw token', async () => {
      const response = await initiate();
      const token = response.json().data.pairingToken;

      const rows = db.prepare('SELECT token_hash FROM pairing_tokens').all() as { token_hash: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0].token_hash).not.toBe(token);
    });

    it('each call issues a distinct token', async () => {
      const first = await initiate();
      const second = await initiate();

      expect(first.json().data.pairingToken).not.toBe(second.json().data.pairingToken);
    });

    it('rejects a request with no Origin and issues no token', async () => {
      const response = await initiate({});

      expect(response.statusCode).toBe(401);
      expect(db.prepare('SELECT COUNT(*) AS n FROM pairing_tokens').get()).toEqual({ n: 0 });
    });

    it('rejects a request from another origin and issues no token', async () => {
      const response = await initiate({ origin: 'chrome-extension://someotherextensionid' });

      expect(response.statusCode).toBe(401);
      expect(db.prepare('SELECT COUNT(*) AS n FROM pairing_tokens').get()).toEqual({ n: 0 });
    });

    it('accepts localhost:3000 only when ALLOWED_ORIGINS lists it', async () => {
      expect((await initiate({ origin: 'http://localhost:3000' })).statusCode).toBe(401);

      vi.stubEnv('ALLOWED_ORIGINS', `http://localhost:3000, ${ALLOWED_ORIGIN}`);
      expect((await initiate({ origin: 'http://localhost:3000' })).statusCode).toBe(200);
      expect((await initiate()).statusCode).toBe(200);
    });
  });
});
