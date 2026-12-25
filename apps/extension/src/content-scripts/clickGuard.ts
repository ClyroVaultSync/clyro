/** Longer than the gap in a double-click, and unnoticeable to someone who has to aim first. */
const STEADY_MS = 250;

const SMALLEST_WIDTH = 100;
const SMALLEST_SCALE = 0.5;

/** Intersection Observer v2, which TypeScript doesn't know yet. */
type VisibilityObserverInit = IntersectionObserverInit & { trackVisibility: boolean; delay: number };
type VisibilityEntry = IntersectionObserverEntry & { isVisible?: boolean };

/**
 * Whether Clyro's UI is drawn large enough to read. A page can shrink it with CSS
 * zoom, or by opening a tiny window. The user's own browser zoom changes neither
 * number, since a page's pixels shrink along with it, so 25% there is still fine.
 */
export function isReadable(width: number, scale: number): boolean {
  return width >= SMALLEST_WIDTH && scale >= SMALLEST_SCALE;
}

/**
 * Tells a real choice from a click the page tricked the user into. A page can
 * cover Clyro's UI with something that lets clicks through, or slide it under
 * the cursor at the last moment. So a click only counts once the element has
 * been in plain sight, and has kept still, for a moment. The browser itself
 * reports "in plain sight": nothing on top, not see-through, not distorted.
 * A refused click starts that moment over, or a page that gets the user to click
 * as fast as they can would have one of those clicks count.
 */
export class ClickGuard {
  private element: Element | null = null;
  private steadySince: number | null = null;

  private readonly observer = new IntersectionObserver(
    (entries) => {
      const { isVisible, isIntersecting } = entries[entries.length - 1] as VisibilityEntry;
      if (!(isVisible ?? isIntersecting)) this.steadySince = null;
      else this.steadySince ??= performance.now();
    },
    { trackVisibility: true, delay: 100 } as VisibilityObserverInit
  );

  /** A React ref callback: follows the element while it is mounted. */
  readonly watch = (element: Element | null): void => {
    this.observer.disconnect();
    this.element = element;
    this.steadySince = null;
    if (element) this.observer.observe(element);
  };

  /** Call when the element moves or shows something else. */
  restart(): void {
    if (this.steadySince !== null) this.steadySince = performance.now();
  }

  get isInPlainSight(): boolean {
    return this.steadySince !== null;
  }

  /** `event` must come from the user, not from a script. */
  allows(event: Event): boolean {
    if (!event.isTrusted) return false;
    if (this.isSteady() && this.isLargeEnough()) return true;
    this.restart();
    return false;
  }

  private isSteady(): boolean {
    return this.steadySince !== null && performance.now() - this.steadySince >= STEADY_MS;
  }

  private isLargeEnough(): boolean {
    if (!this.element) return false;
    return isReadable(this.element.getBoundingClientRect().width, this.element.currentCSSZoom ?? 1);
  }
}

export const dropdownGuard = new ClickGuard();
export const savePromptGuard = new ClickGuard();
