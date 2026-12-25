import type { CredentialSummary } from '../background/messages';
import type { DropdownBox } from './placement';

export interface DropdownState {
  /** Empty when there's a notice instead. */
  logins: CredentialSummary[];
  notice: { title: string; text: string } | null;
  /** The row picked out with the arrow keys, or -1. */
  highlighted: number;
  box: DropdownBox;
}

export interface SavePromptState {
  site: string;
  username: string;
  isUpdate: boolean;
  saving: boolean;
  error: string | null;
}

export interface UiState {
  dropdown: DropdownState | null;
  savePrompt: SavePromptState | null;
}

/**
 * What Clyro shows on the page right now. It lives outside React, so a change
 * that lands before React has mounted is still there when it does.
 */
let state: UiState = { dropdown: null, savePrompt: null };
const listeners = new Set<() => void>();

export function getUiState(): UiState {
  return state;
}

export function updateUi(change: Partial<UiState>): void {
  state = { ...state, ...change };
  listeners.forEach((listener) => listener());
}

export function subscribeToUi(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
