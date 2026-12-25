import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { buildSync } from 'esbuild';

const EXTENSION_ORIGIN = 'chrome-extension://cdaicnajdmjjdmghjblobeegdbdniiif';

/** Runs server.ts as its own process, bundled the way scripts/build-windows.mjs bundles it for the installer. */
describe('the server process', () => {
  let dir: string;
  let server: ChildProcess;
  let firstLine: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'clyro-server-'));
    const bundle = join(dir, 'server.cjs');
    buildSync({ entryPoints: [join(__dirname, 'server.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs' });

    server = spawn(process.execPath, [bundle], {
      env: { ...process.env, PORT: '0', DB_PATH: join(dir, 'data', 'clyro.db') },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    [firstLine] = await once(createInterface({ input: server.stdout! }), 'line');
  });

  async function kill() {
    if (server.exitCode !== null || server.signalCode !== null) return;
    server.kill('SIGKILL');
    await once(server, 'exit');
  }

  afterEach(async () => {
    await kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it('prints the line the tray app waits for', () => {
    expect(firstLine).toMatch(/^Server listening at http:\/\/\S+:\d+$/);
  });

  it('leaves the latest vault and the pairing in clyro.db alone when it is killed', async () => {
    const api = `${firstLine.replace('Server listening at ', '')}/api/v1`;

    async function send(method: string, path: string, body: object, token = '') {
      const response = await fetch(api + path, {
        method,
        headers: { origin: EXTENSION_ORIGIN, 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      return (await response.json()).data;
    }

    const { pairingToken } = await send('POST', '/pairing/initiate', {});
    await send('POST', '/vault', { encryptedVault: 'first', vaultVersion: 1, vaultSalt: 'salt' }, pairingToken);
    await send('PUT', '/vault', { encryptedVault: 'latest', vaultVersion: 2 }, pairingToken);

    // How the tray app's Quit stops the server. Someone then backs up clyro.db and nothing else.
    await kill();
    const backup = join(dir, 'backup');
    mkdirSync(backup);
    copyFileSync(join(dir, 'data', 'clyro.db'), join(backup, 'clyro.db'));

    const copy = new DatabaseSync(join(backup, 'clyro.db'));
    try {
      expect(copy.prepare('SELECT encrypted_vault, vault_version, vault_salt FROM vault').all()).toEqual([
        { encrypted_vault: 'latest', vault_version: 2, vault_salt: 'salt' },
      ]);
      expect(copy.prepare('SELECT COUNT(*) AS n FROM pairing_tokens').get()).toEqual({ n: 1 });
    } finally {
      copy.close();
    }
  });
});
