import { afterEach, describe, expect, it, vi } from 'vitest';
import { send, whenDisconnected } from './messaging';

function stubRuntime(sendMessage: () => Promise<unknown>, id: string | undefined = 'clyro') {
  vi.stubGlobal('chrome', { runtime: { id, sendMessage } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  whenDisconnected(() => {});
});

describe('send', () => {
  it('passes the background worker’s answer on', async () => {
    stubRuntime(async () => ({ success: true, data: [] }));
    expect(await send({ type: 'FIND_MATCHING_CREDENTIALS' })).toEqual({ success: true, data: [] });
  });

  it('turns a lost or missing answer into a failure, and keeps going', async () => {
    const disconnected = vi.fn();
    whenDisconnected(disconnected);
    stubRuntime(async () => undefined);
    expect((await send({ type: 'PEEK_PENDING_CREDENTIAL' })).success).toBe(false);
    stubRuntime(() => Promise.reject(new Error('Could not establish connection.')));
    expect((await send({ type: 'PEEK_PENDING_CREDENTIAL' })).success).toBe(false);
    expect(disconnected).not.toHaveBeenCalled();
  });

  it('reports being cut off once the extension was updated, also when Chrome throws right away', async () => {
    const disconnected = vi.fn();
    whenDisconnected(disconnected);
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: () => {
          throw new Error('Extension context invalidated.');
        },
      },
    });
    expect((await send({ type: 'PEEK_PENDING_CREDENTIAL' })).success).toBe(false);
    expect(disconnected).toHaveBeenCalledOnce();
  });
});
