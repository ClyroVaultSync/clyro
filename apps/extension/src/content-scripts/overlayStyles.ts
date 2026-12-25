import { COUNT_HEIGHT, ROW_HEIGHT } from './placement';

/**
 * Clyro's locked design tokens (see vault/VaultList.css), hardcoded because a
 * content script's shadow root can't share the extension pages' stylesheets:
 * raised #1a1210, accent #8b5cf6, heading #f5f3f1, body #a39c97. Flat, no gradients.
 *
 * The page can style the host element from outside, for example to make the
 * dropdown see-through over a button of its own. Important rules in here win
 * over anything the page can write, so the host resets everything that way.
 *
 * The fonts are generic families only: a page can define its own "Segoe UI" and
 * learn from which letters it loads what the login names are.
 */
export const UI_CSS = `
  :host {
    all: initial !important;
    direction: ltr !important;
    position: fixed !important;
    inset: 0 auto auto 0 !important;
    display: block !important;
    width: 0 !important;
    height: 0 !important;
    z-index: 2147483647 !important;
    pointer-events: none !important;
  }

  :host::before, :host::after {
    content: none !important;
  }

  .clyro-dropdown, .clyro-prompt {
    box-sizing: border-box;
    pointer-events: auto;
    user-select: none;
    background: #1a1210;
    border: 1px solid #8b5cf6;
    color: #f5f3f1;
    font-family: system-ui, sans-serif;
    font-size: 14px;
    line-height: 18px;
  }

  [data-text]::before {
    content: attr(data-text);
  }

  .clyro-dropdown-box {
    position: fixed;
    display: flex;
    flex-direction: column;
    pointer-events: none;
  }

  .clyro-dropdown-box.clyro-above {
    justify-content: flex-end;
  }

  .clyro-dropdown {
    border-radius: 8px;
    box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.5);
    overflow: hidden;
  }

  .clyro-list {
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .clyro-list::-webkit-scrollbar {
    width: 10px;
  }

  .clyro-list::-webkit-scrollbar-thumb {
    background: #8b5cf6;
    border: 3px solid #1a1210;
    border-radius: 5px;
  }

  .clyro-item, .clyro-notice {
    padding: 0 16px;
    cursor: default;
  }

  .clyro-item {
    box-sizing: border-box;
    height: ${ROW_HEIGHT}px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 2px;
    cursor: pointer;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    transition: background-color 0.15s ease;
  }

  .clyro-item:last-child {
    border-bottom: none;
  }

  .clyro-item:hover, .clyro-item[aria-selected='true'] {
    background-color: rgba(139, 92, 246, 0.12);
  }

  .clyro-notice {
    padding: 12px 16px;
  }

  .clyro-name, .clyro-username {
    unicode-bidi: isolate;
  }

  .clyro-item .clyro-name, .clyro-item .clyro-username, .clyro-prompt-login {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .clyro-name {
    font-weight: 600;
  }

  .clyro-username {
    font-size: 12px;
    line-height: 16px;
    color: #a39c97;
  }

  .clyro-count {
    box-sizing: border-box;
    height: ${COUNT_HEIGHT}px;
    padding: 6px 16px;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
    font-size: 12px;
    line-height: 16px;
    color: #a39c97;
  }

  .clyro-announcement {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .clyro-prompt {
    position: fixed;
    top: 20px;
    right: 20px;
    width: 320px;
    max-width: calc(100vw - 40px);
    max-height: calc(100vh - 40px);
    overflow-y: auto;
    padding: 16px;
    border-radius: 12px;
    box-shadow: 0 10px 30px -5px rgba(0, 0, 0, 0.6);
  }

  .clyro-prompt-title {
    margin-bottom: 8px;
    font-size: 15px;
    font-weight: 600;
  }

  .clyro-prompt-text, .clyro-prompt-login {
    font-size: 13px;
    color: #a39c97;
  }

  .clyro-prompt-text strong, .clyro-prompt-login {
    color: #f5f3f1;
  }

  .clyro-prompt-text strong {
    overflow-wrap: anywhere;
  }

  .clyro-prompt-login {
    margin-top: 4px;
    unicode-bidi: isolate;
  }

  .clyro-prompt-error {
    margin-top: 8px;
    font-size: 12px;
    color: #ef4444;
  }

  .clyro-prompt-actions {
    display: flex;
    gap: 10px;
    justify-content: flex-end;
    margin-top: 16px;
  }

  .clyro-btn {
    padding: 8px 14px;
    border: 1px solid transparent;
    border-radius: 6px;
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease;
  }

  .clyro-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .clyro-btn:focus-visible {
    outline: 2px solid #f5f3f1;
    outline-offset: 2px;
  }

  .clyro-btn-primary {
    background-color: #8b5cf6;
    color: #120d0c;
  }

  .clyro-btn-primary:hover:enabled {
    background-color: #a78bfa;
  }

  .clyro-btn-secondary {
    background-color: transparent;
    border-color: rgba(255, 255, 255, 0.1);
    color: #a39c97;
  }

  .clyro-btn-secondary:hover:enabled {
    background-color: rgba(255, 255, 255, 0.03);
    border-color: rgba(255, 255, 255, 0.18);
    color: #f5f3f1;
  }
`;
