import { describe, it, expect, vi } from 'vitest';
import { CHANGE_UNCONFIRMED_MESSAGE, requestPasswordChange } from './masterPassword';

const sendMessage = vi.fn();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
global.chrome = { runtime: { sendMessage } } as any;

describe('requestPasswordChange()', () => {
  it('returns nothing once the password is changed', async () => {
    sendMessage.mockResolvedValueOnce({ success: true });

    expect(await requestPasswordChange('old', 'new')).toBeNull();
    expect(sendMessage).toHaveBeenCalledWith({ type: 'CHANGE_MASTER_PASSWORD', currentPassword: 'old', newPassword: 'new' });
  });

  it('passes on why it was refused', async () => {
    sendMessage.mockResolvedValueOnce({ success: false, error: { code: 'WRONG_PASSWORD', message: 'Wrong. Nothing was changed.' } });

    expect(await requestPasswordChange('old', 'new')).toBe('Wrong. Nothing was changed.');
  });

  it('admits it does not know when the worker stops answering part-way', async () => {
    sendMessage.mockRejectedValueOnce(new Error('A listener indicated an asynchronous response by returning true, but the message channel closed'));
    expect(await requestPasswordChange('old', 'new')).toBe(CHANGE_UNCONFIRMED_MESSAGE);

    sendMessage.mockResolvedValueOnce(undefined);
    expect(await requestPasswordChange('old', 'new')).toBe(CHANGE_UNCONFIRMED_MESSAGE);

    sendMessage.mockResolvedValueOnce({ success: false, error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' } });
    expect(await requestPasswordChange('old', 'new')).toBe(CHANGE_UNCONFIRMED_MESSAGE);
  });
});
