/**
 * As much of a browser's page as the menu needs, for Node: a tree of elements with attributes, classes, text and clicks.
 * Nothing is laid out (every element is as large as the window) and there is no `navigator.gpu`.
 */
import { vi } from 'vitest';

const WIDTH = 1600;
const HEIGHT = 900;

type Listener = (e: Event) => void;

class Heard {
  private readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, l: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(l);
  }
  removeEventListener(type: string, l: Listener): void {
    this.listeners.get(type)?.delete(l);
  }
  hear(type: string, e: unknown): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) l(e as Event);
  }
}

class PageNode extends Heard {
  parentElement: PageElement | null = null;
  constructor(protected own = '') {
    super();
  }
  get textContent(): string {
    return this.own;
  }
  set textContent(t: string) {
    this.own = t;
  }
  get data(): string {
    return this.own;
  }
  set data(t: string) {
    this.own = t;
  }
  remove(): void {
    const at = this.parentElement?.childNodes.indexOf(this) ?? -1;
    if (at >= 0) this.parentElement!.childNodes.splice(at, 1);
    this.parentElement = null;
  }
}

/** One compound of a selector: `tag.class[attr="v"]`. */
function fits(e: PageElement, compound: string): boolean {
  for (const [, tag, cls, attr, value] of compound.matchAll(/([\w*]+)(?![^[]*\])|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)) {
    if (cls !== undefined ? !e.classList.contains(cls) : attr !== undefined ? !e.hasAttribute(attr) || (value !== undefined && e.getAttribute(attr) !== value) : tag !== '*' && tag !== e.tagName.toLowerCase()) return false;
  }
  return true;
}

function matches(e: PageElement, selector: string, scope: PageElement | null): boolean {
  return selector.split(',').some((one) => {
    const steps = one.trim().replaceAll(/\s*>\s*/g, ' > ').split(/\s+/);
    const from = (at: PageElement | null, i: number): boolean => {
      if (at === null || (steps[i] === ':scope' ? at !== scope : !fits(at, steps[i]!))) return false;
      if (i === 0) return true;
      if (steps[i - 1] === '>') return from(at.parentElement, i - 2);
      for (let up = at.parentElement; up; up = up.parentElement) if (from(up, i - 1)) return true;
      return false;
    };
    return from(e, steps.length - 1);
  });
}

class PageElement extends PageNode {
  readonly childNodes: PageNode[] = [];
  private readonly attributes = new Map<string, string>();
  readonly style = { setProperty() {}, removeProperty() {} } as unknown as CSSStyleDeclaration;
  readonly dataset: Record<string, string>;
  value = '';
  [key: string]: unknown;

  constructor(readonly tagName: string) {
    super();
    const { attributes } = this;
    const name = (k: string | symbol): string => `data-${String(k).replaceAll(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
    this.dataset = new Proxy({} as Record<string, string>, {
      get: (_, k) => attributes.get(name(k)),
      set: (_, k, v) => (attributes.set(name(k), String(v)), true),
      deleteProperty: (_, k) => (attributes.delete(name(k)), true),
      has: (_, k) => attributes.has(name(k)),
    });
  }
  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(c: string) {
    this.attributes.set('class', c);
  }
  get classList(): Pick<DOMTokenList, 'add' | 'remove' | 'contains' | 'toggle'> {
    const all = (): string[] => this.className.split(/\s+/).filter(Boolean);
    const put = (c: string, on: boolean): boolean => ((this.className = [...all().filter((x) => x !== c), ...(on ? [c] : [])].join(' ')), on);
    return { add: (...c) => c.forEach((x) => put(x, true)), remove: (...c) => c.forEach((x) => put(x, false)), contains: (c) => all().includes(c), toggle: (c, on) => put(c, on ?? !all().includes(c)) };
  }
  get hidden(): boolean {
    return this.attributes.has('hidden');
  }
  set hidden(on: boolean) {
    if (on) this.attributes.set('hidden', '');
    else this.attributes.delete('hidden');
  }
  override get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join('');
  }
  override set textContent(t: string) {
    this.replaceChildren(...(t === '' ? [] : [t]));
  }
  /** What a reader of the page sees of it. */
  get shown(): string {
    return this.hidden ? '' : this.childNodes.map((n) => (n instanceof PageElement ? n.shown : n.textContent)).join(' ');
  }
  get children(): PageElement[] {
    return this.childNodes.filter((n) => n instanceof PageElement);
  }
  get isConnected(): boolean {
    return this === (document.documentElement as unknown) || (this.parentElement?.isConnected ?? false);
  }
  private take(n: PageNode | string): PageNode {
    const node = typeof n === 'string' ? new PageNode(n) : n;
    node.remove();
    node.parentElement = this;
    return node;
  }
  append(...n: (PageNode | string)[]): void {
    for (const x of n) this.childNodes.push(this.take(x));
  }
  appendChild(n: PageNode): PageNode {
    this.append(n);
    return n;
  }
  prepend(...n: (PageNode | string)[]): void {
    this.childNodes.unshift(...n.map((x) => this.take(x)));
  }
  replaceChildren(...n: (PageNode | string)[]): void {
    for (const c of [...this.childNodes]) c.remove();
    this.append(...n);
  }
  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }
  hasAttribute(k: string): boolean {
    return this.attributes.has(k);
  }
  removeAttribute(k: string): void {
    this.attributes.delete(k);
  }
  querySelectorAll(selector: string): PageElement[] {
    const out: PageElement[] = [];
    const walk = (e: PageElement): void => {
      for (const c of e.children) {
        if (matches(c, selector, this)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): PageElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  matches(selector: string): boolean {
    return matches(this, selector, this);
  }
  closest(selector: string): PageElement | null {
    return this.matches(selector) ? this : (this.parentElement?.closest(selector) ?? null);
  }
  contains(n: PageNode | null): boolean {
    for (let at = n; at; at = at.parentElement) if (at === this) return true;
    return false;
  }
  cloneNode(): PageElement {
    const copy = new PageElement(this.tagName);
    for (const [k, v] of this.attributes) copy.setAttribute(k, v);
    copy.append(...this.childNodes.map((n) => (n instanceof PageElement ? n.cloneNode() : n.textContent)));
    return copy;
  }
  getBoundingClientRect(): object {
    return { left: 0, top: 0, right: WIDTH, bottom: HEIGHT, width: WIDTH, height: HEIGHT, x: 0, y: 0 };
  }
  focus(): void {
    Object.assign(document, { activeElement: this });
  }
  blur(): void {
    Object.assign(document, { activeElement: document.body });
  }
  select(): void {}
  scrollIntoView(): void {}
  click(): void {
    const e = { target: this, preventDefault() {}, stopPropagation() {} };
    for (let at: PageElement | null = this; at; at = at.parentElement) at.hear('click', e);
  }
}
Object.assign(PageElement.prototype, { offsetHeight: HEIGHT, offsetWidth: WIDTH, clientHeight: HEIGHT, clientWidth: WIDTH, scrollHeight: HEIGHT, scrollTop: 0 });

class ButtonElement extends PageElement {}
class InputElement extends PageElement {}

export interface Page {
  readonly root: HTMLElement;
  /** Time passes: every frame that was asked for is drawn. */
  frame(ms: number): void;
  /** What can be read on it now. */
  text(): string;
  /** The control with this focus id is clicked. */
  press(id: string): void;
  type(id: string, text: string): void;
  key(code: string): void;
}

export function openPage(): Page {
  const element = (tag: string): PageElement => (tag === 'button' ? new ButtonElement(tag) : tag === 'input' ? new InputElement(tag) : new PageElement(tag));
  const html = new PageElement('html');
  const [head, body, root] = [new PageElement('head'), new PageElement('body'), new PageElement('div')];
  html.append(head, body);
  body.append(root);
  const heard = new Heard();
  const document = Object.assign(new Heard(), {
    documentElement: html,
    head,
    body,
    activeElement: body,
    hidden: false,
    fullscreenElement: null,
    fonts: { add() {} },
    createElement: element,
    createElementNS: (_ns: string, tag: string) => element(tag),
    createTextNode: (t: string) => new PageNode(t),
    getElementById: (id: string) => html.querySelector(`[id="${id}"]`),
    querySelector: (s: string) => html.querySelector(s),
    querySelectorAll: (s: string) => html.querySelectorAll(s),
  });
  let frames: ((now: number) => void)[] = [];
  let now = 0;
  const nothing = { getItem: () => null, setItem() {} };
  const globals = {
    document,
    window: Object.assign(heard, { innerWidth: WIDTH, innerHeight: HEIGHT, localStorage: nothing, sessionStorage: nothing }),
    location: { href: 'https://game/', origin: 'https://game', pathname: '/', search: '', reload() {} },
    history: { state: null, pushState() {}, replaceState() {}, back() {}, go() {} },
    localStorage: nothing,
    Node: PageNode,
    Element: PageElement,
    HTMLElement: PageElement,
    HTMLButtonElement: ButtonElement,
    HTMLInputElement: InputElement,
    HTMLTextAreaElement: class {},
    HTMLSelectElement: class {},
    FontFace: class {
      load = (): Promise<this> => Promise.resolve(this);
    },
    getComputedStyle: () => ({ fontSize: '14px', getPropertyValue: () => '' }),
    requestAnimationFrame: (f: (now: number) => void) => frames.push(f),
    cancelAnimationFrame() {},
    fetch: () => Promise.resolve({ ok: false, status: 404 }),
  };
  for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
  const control = (id: string): PageElement => {
    const e = root.querySelectorAll('[data-focus]').find((x) => x.dataset['focus'] === id);
    if (!e) throw new Error(`the page has no control "${id}": ${root.querySelectorAll('[data-focus]').map((x) => x.dataset['focus']).join(', ')}`);
    return e;
  };
  return {
    root: root as unknown as HTMLElement,
    frame(ms) {
      now += ms;
      const due = frames;
      frames = [];
      for (const f of due) f(performance.now() + now);
    },
    text: () => root.shown.replaceAll(/\s+/g, ' '),
    press: (id) => control(id).click(),
    type(id, text) {
      const e = control(id);
      e.value = text;
      e.hear('input', { target: e });
    },
    key(code) {
      const e = { code, key: code, target: body, repeat: false, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} };
      heard.hear('keydown', e);
      heard.hear('keyup', e);
    },
  };
}
