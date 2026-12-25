import { describe, it, expect } from 'vitest';
import {
  findLogins,
  isChangeForm,
  isSubmitButton,
  isUsernameStep,
  isUsernameWorthNoting,
  passwordToSave,
  toWords,
  type FieldInfo,
} from './fields';

/** A visible, empty text field unless told otherwise. `name` becomes the hint. */
function field(name: string, extra: Partial<FieldInfo> & { ac?: string } = {}): FieldInfo & { name: string } {
  const { ac = '', ...rest } = extra;
  return {
    name,
    type: 'text',
    autocomplete: ac.split(' ').filter(Boolean),
    hint: toWords(name),
    rendered: true,
    value: '',
    ...rest,
  };
}

function password(name: string, extra: Parameters<typeof field>[1] = {}) {
  return field(name, { type: 'password', ...extra });
}

/** The logins found, as field names. */
function names(fields: ReturnType<typeof field>[]) {
  return findLogins(fields).map(({ username, currentPassword, passwords }) => ({
    username: username?.name ?? null,
    current: currentPassword?.name ?? null,
    passwords: passwords.map((p) => p.name),
  }));
}

describe('toWords', () => {
  it('reads camelCase, snake_case and punctuation alike', () => {
    expect(toWords('newPassword')).toBe('new password');
    expect(toWords('new_password')).toBe('new password');
    expect(toWords('  Re-enter: your PASSWORD ')).toBe('re enter your password');
    expect(toWords('Contraseña')).toBe('contraseña');
  });
});

describe('findLogins: usernames', () => {
  it('pairs a password with the text field before it', () => {
    expect(names([field('customer no'), password('pin')])).toEqual([
      { username: 'customer no', current: 'pin', passwords: ['pin'] },
    ]);
  });

  it('prefers a field marked as the username over a nearer one', () => {
    expect(names([field('login', { ac: 'username' }), field('company'), password('pass')])[0].username).toBe('login');
    expect(names([field('mail', { ac: 'email' }), field('x'), password('pass')])[0].username).toBe('mail');
    expect(names([field('id', { ac: 'section-a username webauthn' }), field('x'), password('p')])[0].username).toBe('id');
  });

  it('prefers a field that sounds like an account name over a nearer one that does not', () => {
    expect(names([field('user_name'), field('company'), password('pass')])[0].username).toBe('user_name');
  });

  it('never takes a search box, a one-time code or a person’s name', () => {
    expect(names([field('search'), password('pass')])[0].username).toBeNull();
    expect(names([field('otp'), password('pass')])[0].username).toBeNull();
    expect(names([field('first', { ac: 'given-name' }), password('pass')])[0].username).toBeNull();
  });

  it('never takes a field that comes after the password', () => {
    expect(names([password('pass'), field('search the site'), field('email')])[0].username).toBeNull();
  });

  it('falls back to a hidden username, which is right for saving', () => {
    const hidden = field('identifier', { ac: 'username', rendered: false });
    expect(names([hidden, password('pass')])[0].username).toBe('identifier');
    expect(names([field('token', { rendered: false }), password('pass')])[0].username).toBeNull();
  });
});

describe('findLogins: passwords', () => {
  it('ignores hidden passwords, card codes and one-time codes', () => {
    expect(names([field('email'), password('pass', { rendered: false })])).toEqual([]);
    expect(names([password('cvv'), password('code', { ac: 'one-time-code' }), password('totp')])).toEqual([]);
  });

  it('never offers to fill a new password', () => {
    expect(names([field('email'), password('pass', { ac: 'new-password' })])[0].current).toBeNull();
    expect(names([field('email'), password('newPassword')])[0].current).toBeNull();
    expect(names([field('email'), password('a', { ac: 'new-password' }), password('b', { ac: 'new-password' })])[0].current).toBeNull();
  });

  it('treats a password and its repeat as a sign-up', () => {
    expect(names([field('email'), password('password'), password('password2')])[0].current).toBeNull();
    expect(names([field('email'), password('password'), password('confirm password')])[0].current).toBeNull();
  });

  it('fills only the old password on a change form', () => {
    expect(names([password('a'), password('b'), password('c')])[0].current).toBe('a');
    expect(names([password('password'), password('new password'), password('confirm')])[0].current).toBe('password');
    expect(names([password('oldPassword'), password('password')])[0].current).toBe('oldPassword');
    const marked = [password('x', { ac: 'new-password' }), password('y', { ac: 'current-password' })];
    expect(names(marked)[0].current).toBe('y');
  });

  it('still fills a lone password that asks to be confirmed', () => {
    expect(names([password('confirm password')])[0].current).toBe('confirm password');
  });

  it('keeps log-in and sign-up sections of the same page apart', () => {
    const page = [
      field('user'), password('pass'),
      field('email'), password('choose password'), password('repeat password'),
      field('newsletter email'),
    ];
    expect(names(page)).toEqual([
      { username: 'user', current: 'pass', passwords: ['pass'] },
      { username: 'email', current: null, passwords: ['choose password', 'repeat password'] },
    ]);
  });
});

describe('isUsernameStep', () => {
  const nowhere = { form: '', page: 'example com' };
  const loginPage = { form: 'continue', page: 'example com login' };

  it('accepts a field marked as a username anywhere', () => {
    expect(isUsernameStep(field('x', { ac: 'username' }), nowhere)).toBe(true);
    expect(isUsernameStep(field('x', { ac: 'username webauthn' }), nowhere)).toBe(true);
  });

  it('accepts an email or user field only where the user is signing in', () => {
    expect(isUsernameStep(field('mail', { type: 'email' }), nowhere)).toBe(false);
    expect(isUsernameStep(field('mail', { type: 'email' }), loginPage)).toBe(true);
    expect(isUsernameStep(field('mail', { ac: 'email' }), { form: 'form sign in', page: 'example com' })).toBe(true);
    expect(isUsernameStep(field('username'), loginPage)).toBe(true);
    expect(isUsernameStep(field('city'), loginPage)).toBe(false);
  });

  it('stays away from newsletter, contact, search and sign-up boxes', () => {
    const email = field('email', { type: 'email' });
    expect(isUsernameStep(email, { form: 'subscribe', page: 'example com login' })).toBe(false);
    expect(isUsernameStep(field('newsletter email', { type: 'email' }), loginPage)).toBe(false);
    expect(isUsernameStep(email, { form: 'contact us', page: 'example com login' })).toBe(false);
    expect(isUsernameStep(field('search'), loginPage)).toBe(false);
    expect(isUsernameStep(email, { form: 'sign up', page: 'example com auth' })).toBe(false);
  });

  it('does not mistake "author" or "design in" for signing in', () => {
    expect(isUsernameStep(field('email', { type: 'email' }), { form: '', page: 'example com authors' })).toBe(false);
    expect(isUsernameStep(field('email', { type: 'email' }), { form: '', page: 'example com design in' })).toBe(false);
  });

  it('skips a hidden field', () => {
    expect(isUsernameStep(field('x', { ac: 'username', rendered: false }), loginPage)).toBe(false);
  });
});

describe('isUsernameWorthNoting', () => {
  it('counts a sign-up as well, but not a newsletter', () => {
    const email = field('email', { type: 'email' });
    expect(isUsernameWorthNoting(email, { form: 'sign up', page: 'example com' })).toBe(true);
    expect(isUsernameWorthNoting(email, { form: 'subscribe', page: 'example com register' })).toBe(false);
    expect(isUsernameWorthNoting(email, { form: 'send', page: 'example com' })).toBe(false);
  });
});

describe('passwordToSave', () => {
  const typed = (...values: string[]) => findLogins(values.map((value, i) => password(`p${i}`, { value })))[0];

  it('takes the only one typed', () => {
    expect(passwordToSave(typed('one'))).toBe('one');
    expect(passwordToSave(typed('one', '', ''))).toBe('one');
    expect(passwordToSave(typed('', ''))).toBe('');
  });

  it('takes the one typed twice', () => {
    expect(passwordToSave(typed('new', 'new'))).toBe('new');
    expect(passwordToSave(typed('old', 'new', 'new'))).toBe('new');
    expect(passwordToSave(typed('new', 'new', 'old'))).toBe('new');
  });

  it('takes the second of two different ones', () => {
    expect(passwordToSave(typed('old', 'new'))).toBe('new');
    expect(passwordToSave(typed('old', 'new', 'typo'))).toBe('new');
  });

  it('takes the one marked as new, wherever it is', () => {
    const [login] = findLogins([
      password('a', { ac: 'new-password', value: 'new' }),
      password('b', { ac: 'current-password', value: 'old' }),
    ]);
    expect(passwordToSave(login)).toBe('new');
  });

  it('ignores a new password left empty', () => {
    const [login] = findLogins([
      password('a', { ac: 'current-password', value: 'old' }),
      password('b', { ac: 'new-password' }),
    ]);
    expect(passwordToSave(login)).toBe('old');
  });
});

describe('isChangeForm', () => {
  it('needs an old password next to a new one', () => {
    expect(isChangeForm(findLogins([password('old password'), password('new password')])[0])).toBe(true);
    expect(isChangeForm(findLogins([password('password')])[0])).toBe(false);
    expect(isChangeForm(findLogins([password('password'), password('repeat password')])[0])).toBe(false);
  });
});

describe('isSubmitButton', () => {
  const button = (label: string, extra = {}) => isSubmitButton({ label, isSubmitType: false, inForm: true, ...extra });

  it('trusts a real submit button inside a form, whatever its language', () => {
    expect(button('ログイン', { isSubmitType: true })).toBe(true);
  });

  it('goes by the label otherwise', () => {
    expect(button('log in', { inForm: false, isSubmitType: true })).toBe(true);
    expect(button('continue')).toBe(true);
    expect(button('ログイン', { inForm: false, isSubmitType: true })).toBe(false);
    expect(button('add photo')).toBe(false);
  });

  it('never takes a button that shows the password, goes back or finds a lost one', () => {
    expect(button('show password', { isSubmitType: true })).toBe(false);
    expect(button('forgot password reset it')).toBe(false);
    expect(button('back to sign in')).toBe(false);
  });
});
