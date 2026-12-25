import type { BackgroundResponse, ExtensionPageMessage } from '../background/messages';

/** Shared by creating a vault and changing its password, so the two can't disagree. */
export const MIN_MASTER_PASSWORD_LENGTH = 8;

/** Why a new master password can't be used, in words for the form, or null if it can. */
export function newPasswordProblem(password: string, confirmation: string): string | null {
  if (password.length < MIN_MASTER_PASSWORD_LENGTH) {
    return `Master password must be at least ${MIN_MASTER_PASSWORD_LENGTH} characters long.`;
  }
  return password === confirmation ? null : 'Passwords do not match.';
}

/** For when nobody can say whether the new password is in place: the storage stopped answering, or Clyro's own worker did. */
export const CHANGE_UNCONFIRMED_MESSAGE =
  "Clyro couldn't confirm with your storage whether the password was changed. Nothing is lost. When you next unlock, try the new password first, then the old one.";

/** Asks the background worker to change the master password. Returns why it wasn't, in words for the form, or null once it is. */
export async function requestPasswordChange(currentPassword: string, newPassword: string): Promise<string | null> {
  const message: ExtensionPageMessage = { type: 'CHANGE_MASTER_PASSWORD', currentPassword, newPassword };
  let answer: BackgroundResponse | undefined;
  try {
    answer = await chrome.runtime.sendMessage(message);
  } catch {
    // The worker was stopped part-way, so Chrome has only a technical message to give.
  }
  // An unexpected error can come after the new vault was stored, so it says no more than silence does.
  if (!answer || (!answer.success && answer.error.code === 'INTERNAL_ERROR')) return CHANGE_UNCONFIRMED_MESSAGE;
  return answer.success ? null : answer.error.message;
}
