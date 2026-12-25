import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Keeps every saved change in clyro.db itself. The WAL mode used up to 1.0.0 left recent changes in a
 * separate clyro.db-wal file until a checkpoint, and the tray app stops the server by killing it, so a
 * small vault could stay there for good and a copy of clyro.db alone would hold nothing. Leaving WAL
 * mode also moves whatever an old -wal file still holds into clyro.db and deletes that file.
 */
function useSingleFileJournal(database: DatabaseSync, path: string): void {
  let failure: unknown;
  try {
    database.exec('PRAGMA journal_mode = TRUNCATE');
  } catch (error) {
    failure = error;
  }

  // SQLite can also decline the switch without an error, so ask which mode is really in use.
  const { journal_mode: mode } = database.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
  if (mode === 'truncate' || path === ':memory:') return;

  // Leaving WAL needs the file to itself. The database works either way, so carry on: exiting would
  // only make the tray app restart the server and then give up. The next start tries again.
  console.warn(`Could not leave ${mode} mode, probably because another program has ${path} open. Until the next ` +
    'start, recent changes may be in the -wal file next to it.', failure ?? '');
}

export function openDatabase(path: string): DatabaseSync {
  // The installed app points DB_PATH into %LOCALAPPDATA%\Clyro, which won't exist on first launch.
  mkdirSync(dirname(path), { recursive: true });

  const database = new DatabaseSync(path);
  // Wait for another program that briefly holds the file, such as a backup tool, instead of failing at once.
  database.exec('PRAGMA busy_timeout = 5000');
  useSingleFileJournal(database, path);
  // A saved vault must survive a power cut, not just the server being killed.
  database.exec('PRAGMA synchronous = FULL');

  database.exec(`
    CREATE TABLE IF NOT EXISTS vault (
      id INTEGER PRIMARY KEY,
      encrypted_vault TEXT NOT NULL,
      vault_version INTEGER NOT NULL,
      vault_salt TEXT NOT NULL,
      last_modified TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pairing_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );
  `);

  return database;
}

export const db = openDatabase(process.env.DB_PATH || './clyro.db');
