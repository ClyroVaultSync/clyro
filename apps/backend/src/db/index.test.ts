import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './index';

const INSERT_VAULT = `INSERT INTO vault (id, encrypted_vault, vault_version, vault_salt, last_modified, created_at, updated_at)
  VALUES (1, 'saved-by-1.0.0', 7, 'salt', 'then', 'then', 'then')`;

describe('openDatabase', () => {
  let dir: string;
  let connections: DatabaseSync[];

  /** Windows can't delete a file that is still open, so every connection is tracked and closed first. */
  function track(database: DatabaseSync): DatabaseSync {
    connections.push(database);
    return database;
  }

  function journalMode(database: DatabaseSync) {
    return (database.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
  }

  function readVault(database: DatabaseSync) {
    return database.prepare('SELECT encrypted_vault, vault_version FROM vault').get();
  }

  /** A database as 1.0.0 leaves it: in WAL mode, with the vault only in the -wal file while it's open. */
  function openLikeVersion100(path: string): DatabaseSync {
    openDatabase(path).close();
    const old = track(new DatabaseSync(path));
    old.exec('PRAGMA journal_mode = WAL');
    old.exec(INSERT_VAULT);
    return old;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clyro-db-'));
    connections = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const database of connections) if (database.isOpen) database.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates the folder and a database that writes to clyro.db itself, synced on every save', () => {
    const database = track(openDatabase(join(dir, 'new', 'folder', 'clyro.db')));

    expect(journalMode(database)).toBe('truncate');
    expect(database.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 }); // FULL
  });

  it('moves a vault left in an old -wal file into clyro.db', () => {
    const oldPath = join(dir, 'old.db');
    openLikeVersion100(oldPath);

    // Copying the files while they're open is what a killed 1.0.0 server leaves on disk.
    const path = join(dir, 'clyro.db');
    copyFileSync(oldPath, path);
    const withoutWal = join(dir, 'without-wal.db');
    copyFileSync(oldPath, withoutWal);
    copyFileSync(`${oldPath}-wal`, `${path}-wal`);
    expect(readVault(track(new DatabaseSync(withoutWal)))).toBeUndefined(); // the vault really is only in the -wal

    const database = track(openDatabase(path));

    expect(journalMode(database)).toBe('truncate');
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(`${path}-shm`)).toBe(false);

    mkdirSync(join(dir, 'backup'));
    const copyPath = join(dir, 'backup', 'clyro.db');
    copyFileSync(path, copyPath);
    expect(readVault(track(new DatabaseSync(copyPath)))).toEqual({ encrypted_vault: 'saved-by-1.0.0', vault_version: 7 });
  });

  it('still works while another program keeps an old database open, and converts it at the next start', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(dir, 'clyro.db');
    const other = openLikeVersion100(path);

    const database = track(openDatabase(path));

    expect(journalMode(database)).toBe('wal');
    expect(warn).toHaveBeenCalledOnce();
    expect(readVault(database)).toEqual({ encrypted_vault: 'saved-by-1.0.0', vault_version: 7 });
    database.exec("UPDATE vault SET encrypted_vault = 'newer', vault_version = 8");
    expect(readVault(database)).toEqual({ encrypted_vault: 'newer', vault_version: 8 });

    other.close();
    database.close();
    const reopened = track(openDatabase(path));
    expect(journalMode(reopened)).toBe('truncate');
    expect(readVault(reopened)).toEqual({ encrypted_vault: 'newer', vault_version: 8 });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('leaves the file usable by a second connection', () => {
    const path = join(dir, 'clyro.db');
    track(openDatabase(path)).exec(INSERT_VAULT);

    expect(readVault(track(openDatabase(path)))).toEqual({ encrypted_vault: 'saved-by-1.0.0', vault_version: 7 });
  });
});
