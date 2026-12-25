/**
 * Every message the background worker accepts, split by who may send it
 * (docs/SECURITY.md "Autofill Security"). A content script runs inside a web
 * page's renderer, so it gets only the few messages autofill needs, and never a
 * choice of site: the worker takes that from the sender, not from the message.
 */

/** Clyro's own pages only: the popup, vault.html and the options page. */
export type ExtensionPageMessage =
  | { type: 'CREATE_VAULT'; masterPassword: string }
  | { type: 'UNLOCK_VAULT'; masterPassword: string }
  | { type: 'LOCK_VAULT' }
  | { type: 'CHANGE_MASTER_PASSWORD'; currentPassword: string; newPassword: string }
  | { type: 'GET_VAULT_LOCK_STATUS' }
  | { type: 'GET_VAULT_EXISTS' }
  | { type: 'GET_VAULT_ITEMS' }
  | { type: 'SAVE_VAULT_CHANGE'; change: { upsert?: import('@clyro/shared-types').VaultItem[]; deleteIds?: string[] } }
  | { type: 'GET_SYNC_STATUS' }
  | { type: 'SYNC_NOW' }
  | { type: 'GET_SETUP_STATE' }
  | { type: 'SET_LOCAL_PROVIDER'; baseUrl: string }
  | { type: 'CONNECT_GOOGLE_DRIVE' }
  | { type: 'CONNECT_DROPBOX' }
  | { type: 'CLEAR_PROVIDER' }
  | { type: 'EXPORT_VAULT' }
  | { type: 'IMPORT_VAULT'; fileContents: string; masterPassword: string }
  | { type: 'COPY_TO_CLIPBOARD'; text: string };

/** The content script in a web page's top frame. */
export type ContentScriptMessage =
  /** Logins saved for the sender's site. Answers CredentialSummary[], or fails with VAULT_LOCKED or INSECURE_PAGE. */
  | { type: 'FIND_MATCHING_CREDENTIALS' }
  /** The one login the user picked. Answers FillCredential. */
  | { type: 'GET_CREDENTIAL_FOR_FILL'; id: string }
  /** The username typed on the first page of a sign-in that asks for the password on a later one. */
  | { type: 'NOTE_USERNAME'; username: string }
  /** A login just submitted in this tab. `username` is '' when the page didn't have one. */
  | { type: 'STASH_PENDING_CREDENTIAL'; username: string; password: string }
  /** Whether this tab has a submitted login worth offering to save. Answers PendingCredentialPrompt or null, and doesn't consume it. */
  | { type: 'PEEK_PENDING_CREDENTIAL' }
  /** Saves it. Answers { updated: boolean; synced: boolean }. */
  | { type: 'SAVE_PENDING_CREDENTIAL' }
  | { type: 'DISMISS_PENDING_CREDENTIAL' };

export type BackgroundMessage = ExtensionPageMessage | ContentScriptMessage;

/** What the autofill dropdown shows. No password: that is sent only for the login the user picks. */
export interface CredentialSummary {
  id: string;
  name: string;
  username: string;
}

export interface FillCredential {
  username: string;
  password: string;
}

/** What the save prompt shows. The password stays in the background worker. */
export interface PendingCredentialPrompt {
  site: string;
  username: string;
  /** The login is already saved with a different password, so saving replaces that password. */
  isUpdate: boolean;
}

export type BackgroundResponse =
  | { success: true; data?: unknown }
  | { success: false; error: { code: string; message: string } };
