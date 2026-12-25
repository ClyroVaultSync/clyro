import crypto from 'node:crypto';
import { db } from '../db';

const LAST_USED_INTERVAL_MS = 60 * 60 * 1000;

function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function createPairingToken(): string {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);

  db.prepare('INSERT INTO pairing_tokens (token_hash, created_at) VALUES (?, ?)').run(
    tokenHash,
    new Date().toISOString()
  );

  return rawToken;
}

/** Hourly is precise enough, and keeps a plain read of the vault from writing to disk every time. */
function recordTokenUse(id: number, lastUsedAt: string | null): void {
  const now = new Date();
  if (lastUsedAt && now.getTime() - Date.parse(lastUsedAt) < LAST_USED_INTERVAL_MS) return;

  try {
    db.prepare('UPDATE pairing_tokens SET last_used_at = ? WHERE id = ?').run(now.toISOString(), id);
  } catch (error) {
    // The token is valid either way, so a full or locked disk mustn't stop the vault from being read.
    console.warn('Could not record when a pairing token was last used:', error);
  }
}

export function verifyPairingToken(rawToken: string): boolean {
  const tokenHash = hashToken(rawToken);
  const row = db
    .prepare('SELECT id, last_used_at FROM pairing_tokens WHERE token_hash = ?')
    .get(tokenHash) as { id: number; last_used_at: string | null } | undefined;

  if (!row) {
    return false;
  }

  recordTokenUse(row.id, row.last_used_at);

  return true;
}
