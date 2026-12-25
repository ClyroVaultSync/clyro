import type { BackgroundMessage, ContentScriptMessage } from './messages';

/**
 * Who sent a message, decided from what Chrome says about the sender and never
 * from the message itself (docs/SECURITY.md "Autofill Security"). A content
 * script shares its process with the web page, so a page that takes over that
 * process can send anything a content script could.
 */

export interface ContentScriptSender {
  tabId: number;
  /** The page's origin, such as "https://example.com". The only source for which site a request is about. */
  origin: string;
}

/**
 * The only messages a web page's content script may send. Typed so that every
 * ContentScriptMessage has to be listed; anything not listed here, including a
 * message type added later, is for Clyro's own pages only.
 */
const CONTENT_SCRIPT_MESSAGES: Record<ContentScriptMessage['type'], true> = {
  FIND_MATCHING_CREDENTIALS: true,
  GET_CREDENTIAL_FOR_FILL: true,
  NOTE_USERNAME: true,
  STASH_PENDING_CREDENTIAL: true,
  PEEK_PENDING_CREDENTIAL: true,
  SAVE_PENDING_CREDENTIAL: true,
  DISMISS_PENDING_CREDENTIAL: true,
};

export function isContentScriptMessage(message: BackgroundMessage): message is ContentScriptMessage {
  return Object.prototype.hasOwnProperty.call(CONTENT_SCRIPT_MESSAGES, message?.type);
}

/** The popup, vault.html or the options page. The last two run in tabs, so having a tab says nothing. */
export function isExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  const root = chrome.runtime.getURL('');
  return sender.origin === undefined ? Boolean(sender.url?.startsWith(root)) : `${sender.origin}/` === root;
}

/** The content script in a tab's top frame, on an ordinary web page. Null for any other sender. */
export function contentScriptSender(sender: chrome.runtime.MessageSender): ContentScriptSender | null {
  const { origin } = sender;
  const tabId = sender.tab?.id;
  if (sender.id !== chrome.runtime.id || tabId === undefined || sender.frameId !== 0) return null;
  if (!origin || !/^https?:\/\/[^/]+$/.test(origin)) return null;
  return { tabId, origin };
}
