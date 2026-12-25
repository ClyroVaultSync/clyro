import type { BackgroundResponse, ContentScriptMessage } from '../background/messages';

let onDisconnected = () => {};

/** Runs once Clyro has been updated or removed, when this tab's copy can no longer reach the background worker. */
export function whenDisconnected(handler: () => void): void {
  onDisconnected = handler;
}

/** Never throws: a message that can't be delivered comes back as a failure like any other. */
export async function send(message: ContentScriptMessage): Promise<BackgroundResponse> {
  try {
    const response: BackgroundResponse | undefined = await chrome.runtime.sendMessage(message);
    if (response) return response;
  } catch {
    // An updated or removed extension leaves chrome.runtime without an id.
    if (!chrome.runtime?.id) onDisconnected();
  }
  return { success: false, error: { code: 'UNREACHABLE', message: 'Clyro did not respond. Try again.' } };
}
