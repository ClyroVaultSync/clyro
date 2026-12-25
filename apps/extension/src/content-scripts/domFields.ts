import {
  findLogins,
  isSubmitButton,
  isUsernameStep,
  isUsernameWorthNoting,
  toWords,
  type FieldInfo,
  type Login,
  type StepContext,
} from './fields';

/** The page's side of fields.ts: reads real inputs and buttons, and fills them. */

export interface PageField extends FieldInfo {
  input: HTMLInputElement;
}

export type PageLogin = Login<PageField>;

const SMALLEST_FIELD = 3;
const LONGEST_LABEL = 80;

/** "Show password" turns a password field into a text field. Once a password, always a password. */
const knownPasswords = new WeakSet<HTMLInputElement>();

function isRendered(element: Element): boolean {
  const { width, height } = element.getBoundingClientRect();
  return width >= SMALLEST_FIELD && height >= SMALLEST_FIELD && element.checkVisibility({ checkVisibilityCSS: true });
}

/** Still on the page, visible, and open to typing. */
export function isFillable(input: HTMLInputElement): boolean {
  return input.isConnected && !input.readOnly && !input.matches(':disabled') && isRendered(input);
}

function fieldType(input: HTMLInputElement, autocomplete: string[]): FieldInfo['type'] {
  if (input.type === 'password' || knownPasswords.has(input)) {
    knownPasswords.add(input);
    return 'password';
  }
  if (input.type !== 'text' && input.type !== 'email' && input.type !== 'tel') return 'other';
  // Shown in the clear from the start, but still a password.
  if (autocomplete.includes('current-password') || autocomplete.includes('new-password')) return 'password';
  return input.type;
}

/**
 * Looks up fields' labels. input.labels searches the whole page for every field,
 * so this goes through the page's labels once instead, when the first is needed.
 */
function labelReader(): (input: HTMLInputElement) => string {
  const textOf = (label: Element) => label.textContent?.trim().slice(0, LONGEST_LABEL) ?? '';
  let byId: Map<string, string> | null = null;
  return (input) => {
    if (!byId) {
      byId = new Map();
      for (const label of document.querySelectorAll('label')) {
        if (label.htmlFor) byId.set(label.htmlFor, `${byId.get(label.htmlFor) ?? ''} ${textOf(label)}`);
      }
    }
    const around = input.closest('label');
    return `${byId.get(input.id) ?? ''} ${around ? textOf(around) : ''}`;
  };
}

/**
 * What these mark a field as holds whatever its label says. Not so for
 * 'current-password', which some sites also put on the box for a one-time code.
 */
const DECISIVE_AUTOCOMPLETE = ['username', 'webauthn'];

function readField(input: HTMLInputElement, labelOf: (input: HTMLInputElement) => string): PageField {
  const autocomplete = (input.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const type = fieldType(input, autocomplete);
  const rendered = type !== 'other' && isRendered(input);
  const needsLabel = rendered && !autocomplete.some((word) => DECISIVE_AUTOCOMPLETE.includes(word));
  const label = needsLabel ? labelOf(input) : '';
  return {
    input,
    type,
    autocomplete,
    hint: toWords([input.name, input.id, input.placeholder, input.ariaLabel, label].join(' ')),
    rendered,
    value: input.value,
  };
}

/** One form's fields, or with null every field outside a form, in page order. */
function readFields(form: HTMLFormElement | null): PageField[] {
  const labelOf = labelReader();
  return Array.from(document.querySelectorAll('input'))
    .filter((input) => input.form === form)
    .map((input) => readField(input, labelOf));
}

export function loginsIn(form: HTMLFormElement | null): PageLogin[] {
  return findLogins(readFields(form));
}

/** Every login on the page that has a visible password field. */
export function loginsOnPage(): PageLogin[] {
  const labelOf = labelReader();
  const byForm = new Map<HTMLFormElement | null, PageField[]>();
  for (const input of document.querySelectorAll('input')) {
    const fields = byForm.get(input.form) ?? [];
    fields.push(readField(input, labelOf));
    byForm.set(input.form, fields);
  }
  return Array.from(byForm.values()).flatMap((fields) => findLogins(fields));
}

function buttonWords(button: Element): string {
  const value = button instanceof HTMLInputElement ? button.value : button.textContent;
  const names = ['aria-label', 'title', 'name', 'id'].map((name) => button.getAttribute(name));
  return toWords([value?.trim().slice(0, LONGEST_LABEL), ...names].join(' '));
}

function stepContext(form: HTMLFormElement | null): StepContext {
  const page = toWords(`${location.hostname} ${location.pathname}`);
  if (!form) return { form: '', page };
  // Attributes, not properties: a form's own properties are hidden by any field called "id" or "action".
  const names = ['id', 'name', 'class', 'action', 'aria-label'].map((name) => form.getAttribute(name));
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input[type="submit"]'))
    .filter((button) => button.form === form)
    .map(buttonWords);
  return { form: toWords([...names, ...buttons].join(' ')), page };
}

/** The login a field belongs to, or null when saved logins have no business there. */
export function loginOfField(input: HTMLInputElement): PageLogin | null {
  const fields = readFields(input.form);
  const login = findLogins(fields).find(
    ({ username, currentPassword }) => username?.input === input || currentPassword?.input === input
  );
  if (login) return login;

  const field = fields.find((candidate) => candidate.input === input);
  if (!field || field.type === 'password' || !isUsernameStep(field, stepContext(input.form))) return null;
  return { username: field, currentPassword: null, passwords: [] };
}

/** The username typed into a sign-in step that doesn't ask for the password yet, or ''. */
export function usernameStepValue(form: HTMLFormElement | null): string {
  const context = stepContext(form);
  const worthNoting = readFields(form).filter((field) => field.value && isUsernameWorthNoting(field, context));
  const best = worthNoting.find((field) => field.autocomplete.includes('username')) ?? worthNoting[0];
  return best?.value.trim() ?? '';
}

/** The button a click landed on, if pressing it submits a login. */
export function submitButtonAt(target: Element): { form: HTMLFormElement | null } | null {
  const button = target.closest('button, input[type="submit"], input[type="image"], input[type="button"], [role="button"], a');
  if (!button) return null;
  const isControl = button instanceof HTMLButtonElement || button instanceof HTMLInputElement;
  const form = isControl ? button.form : button.closest('form');
  const isSubmitType = isControl && (button.type === 'submit' || button.type === 'image');
  // The browser will refuse to submit this one until the user has corrected it.
  if (isSubmitType && form?.matches(':invalid:not([novalidate])')) return null;
  return isSubmitButton({ isSubmitType, inForm: form !== null, label: buttonWords(button) }) ? { form } : null;
}

/** Types a value the way a user would, as far as the page can tell. */
export function fillField(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}
