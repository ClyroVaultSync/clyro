import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { dropdownGuard, savePromptGuard } from './clickGuard';
import { pickLogin } from './dropdown';
import { scrollingListHeight, scrollToRow } from './placement';
import { dismissPrompt, savePending } from './savePrompt';
import { getUiState, subscribeToUi, type DropdownState, type SavePromptState } from './uiStore';

/** Draws what's in uiStore.ts. Every click goes to its handler as the browser's own event, to be checked there. */

/**
 * Text the page shouldn't learn. Even in a closed shadow root, a page can test
 * for ordinary text with window.find(), so the stylesheet draws this from the
 * attribute instead, which only screen readers and the user's eyes get to see.
 */
function PrivateText({ text, ...props }: { text: string; className: string; role?: string }) {
  return <div {...props} data-text={text} />;
}

function Dropdown({ logins, notice, highlighted, box }: DropdownState) {
  const list = useRef<HTMLDivElement>(null);
  const listHeight = scrollingListHeight(logins.length, box.height);

  useLayoutEffect(() => {
    if (!list.current || highlighted === -1) return;
    list.current.scrollTop = scrollToRow(highlighted, list.current.scrollTop, list.current.clientHeight);
  }, [highlighted]);

  return (
    <div
      className={`clyro-dropdown-box ${box.above ? 'clyro-above' : ''}`}
      style={{ top: box.top, left: box.left, width: box.width, height: box.height }}
    >
      <div className="clyro-dropdown" ref={dropdownGuard.watch}>
        {notice ? (
          <div className="clyro-notice" role="status">
            <PrivateText className="clyro-name" text={notice.title} />
            <PrivateText className="clyro-username" text={notice.text} />
          </div>
        ) : (
          <>
            <div
              className="clyro-list"
              ref={list}
              role="listbox"
              aria-label="Saved logins"
              style={{ height: listHeight ?? undefined }}
            >
              {logins.map((login, i) => (
                <div
                  key={login.id}
                  className="clyro-item"
                  role="option"
                  aria-selected={i === highlighted}
                  onClick={(event) => void pickLogin(login, event.nativeEvent)}
                >
                  <PrivateText className="clyro-name" text={login.name || login.username || 'Unnamed login'} />
                  {login.name && <PrivateText className="clyro-username" text={login.username} />}
                </div>
              ))}
            </div>
            {listHeight !== null && <PrivateText className="clyro-count" text={`${logins.length} logins`} />}
            {/* The field can't point a screen reader at a row in here, so the row is announced instead. */}
            <PrivateText
              className="clyro-announcement"
              role="status"
              text={
                highlighted === -1
                  ? `${logins.length} saved logins. Use the arrow keys to choose.`
                  : `${logins[highlighted].name}, ${logins[highlighted].username}`
              }
            />
          </>
        )}
      </div>
    </div>
  );
}

function SavePrompt({ site, username, isUpdate, saving, error }: SavePromptState) {
  return (
    <div className="clyro-prompt" ref={savePromptGuard.watch} role="dialog" aria-label="Clyro">
      <div className="clyro-prompt-title">{isUpdate ? 'Update password?' : 'Save password?'}</div>
      <div className="clyro-prompt-text">
        {isUpdate ? 'Do you want to replace the saved password for ' : 'Do you want to save this password for '}
        <strong>{site}</strong>?
      </div>
      {username && <PrivateText className="clyro-prompt-login" text={username} />}
      {error && (
        <div className="clyro-prompt-error" role="alert">
          {error}
        </div>
      )}
      <div className="clyro-prompt-actions">
        <button
          className="clyro-btn clyro-btn-secondary"
          disabled={saving}
          onClick={(event) => dismissPrompt(event.nativeEvent)}
        >
          Ignore
        </button>
        <button
          className="clyro-btn clyro-btn-primary"
          disabled={saving}
          onClick={(event) => void savePending(event.nativeEvent)}
        >
          {isUpdate ? 'Update' : 'Save'}
        </button>
      </div>
    </div>
  );
}

function Overlay() {
  const { dropdown, savePrompt } = useSyncExternalStore(subscribeToUi, getUiState);
  return (
    <>
      {dropdown && <Dropdown {...dropdown} />}
      {savePrompt && <SavePrompt {...savePrompt} />}
    </>
  );
}

export function renderOverlay(container: HTMLElement): void {
  createRoot(container).render(<Overlay />);
}
