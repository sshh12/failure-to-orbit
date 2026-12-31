/**
 * A browser's page without a browser: the elements, the clock and the display's frames that the program asks for, so that the
 * whole game can be played in Node. Nothing is laid out and nothing is painted; time passes only when `frames` is called.
 */
import { vi } from 'vitest';

type Listener = (e: PageEvent) => void;

/** An event as the program reads it. */
export interface PageEvent {
  type: string;
  target: unknown;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  [field: string]: unknown;
}

class Target {
  private readonly heard = new Map<string, { call: Listener | { handleEvent: Listener }; capture: boolean; once: boolean }[]>();
  addEventListener(type: string, call: Listener, options?: boolean | { capture?: boolean; once?: boolean }): void {
    const list = this.heard.get(type) ?? this.heard.set(type, []).get(type)!;
    const capture = typeof options === 'object' ? (options.capture ?? false) : (options ?? false);
    if (!list.some((l) => l.call === call && l.capture === capture)) list.push({ call, capture, once: typeof options === 'object' && (options.once ?? false) });
  }
  removeEventListener(type: string, call: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'object' ? (options.capture ?? false) : (options ?? false);
    const list = this.heard.get(type);
    const i = list?.findIndex((l) => l.call === call && l.capture === capture) ?? -1;
    if (i >= 0) list!.splice(i, 1);
  }
  tell(e: PageEvent, capture: boolean): void {
    for (const l of [...(this.heard.get(e.type) ?? [])]) {
      if (l.capture !== capture) continue;
      if (l.once) this.removeEventListener(e.type, l.call as Listener, l.capture);
      if (typeof l.call === 'function') l.call.call(this, e);
      else l.call.handleEvent(e);
    }
  }
  dispatchEvent(e: PageEvent): boolean {
    this.tell(e, true);
    this.tell(e, false);
    return !e.defaultPrevented;
  }
}

const kebab = (name: string): string => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

class TextNode {
  parentNode: Box | null = null;
  constructor(public data: string) {}
  get textContent(): string {
    return this.data;
  }
  set textContent(text: string) {
    this.data = text;
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(text: string) {
    this.data = text;
  }
  remove(): void {
    this.parentNode?.drop(this);
  }
}

type Node = Box | TextNode;

/** Any object that takes every call and gives itself back: a 2D context, a graphics device. `known`: what is a value. */
export function takesAnything(known: Record<string, unknown> = {}): never {
  const kept = new Map<string | symbol, unknown>(Object.entries(known));
  const self: unknown = new Proxy(() => undefined, {
    get(_, name) {
      if (kept.has(name)) return kept.get(name);
      if (name === 'then') return undefined;
      if (name === Symbol.toPrimitive) return () => 0;
      if (name === Symbol.iterator) return [][Symbol.iterator].bind([]);
      return self;
    },
    set(_, name, value) {
      kept.set(name, value);
      return true;
    },
    has: () => true,
    apply: () => self,
    construct: () => self as object,
  });
  return self as never;
}

/** One element: a tree, attributes, classes and text. It has no size unless it is given one. */
export class Box extends Target {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly childNodes: Node[] = [];
  parentNode: Box | null = null;
  readonly style: Record<string, string> & { setProperty(name: string, value: string): void; removeProperty(name: string): void };
  readonly dataset: Record<string, string>;
  size = { width: 0, height: 0 };
  scrollTop = 0;
  scrollHeight = 0;
  value = '';
  checked = false;
  inert = false;
  tabIndex = -1;
  isContentEditable = false;
  /** For a canvas. */
  width = 300;
  height = 150;
  [field: string]: unknown;

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
    const style: Record<string, unknown> = {
      setProperty: (name: string, value: string) => void (style[name] = value),
      removeProperty: (name: string) => void delete style[name],
      getPropertyValue: (name: string) => style[name] ?? '',
    };
    this.style = style as Box['style'];
    this.dataset = new Proxy({} as Record<string, string>, {
      get: (_, name) => this.attributes.get(`data-${kebab(String(name))}`),
      set: (_, name, value) => (this.attributes.set(`data-${kebab(String(name))}`, String(value)), true),
      has: (_, name) => this.attributes.has(`data-${kebab(String(name))}`),
      deleteProperty: (_, name) => (this.attributes.delete(`data-${kebab(String(name))}`), true),
    });
  }
  get ownerDocument(): unknown {
    return globalThis.document;
  }
  get id(): string {
    return this.attributes.get('id') ?? '';
  }
  set id(id: string) {
    this.attributes.set('id', id);
  }
  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(names: string) {
    this.attributes.set('class', names);
  }
  get classList(): { add(...n: string[]): void; remove(...n: string[]): void; toggle(n: string, on?: boolean): boolean; contains(n: string): boolean } {
    const now = (): string[] => this.className.split(/\s+/).filter(Boolean);
    const add = (...n: string[]): void => void (this.className = [...new Set([...now(), ...n])].join(' '));
    const remove = (...n: string[]): void => void (this.className = now().filter((x) => !n.includes(x)).join(' '));
    return {
      add,
      remove,
      contains: (n) => now().includes(n),
      toggle: (n, on = !now().includes(n)) => (on ? add(n) : remove(n), on),
    };
  }
  get hidden(): boolean {
    return this.attributes.has('hidden');
  }
  set hidden(on: boolean) {
    if (on) this.attributes.set('hidden', '');
    else this.attributes.delete('hidden');
  }
  get disabled(): boolean {
    return this.attributes.has('disabled');
  }
  set disabled(on: boolean) {
    if (on) this.attributes.set('disabled', '');
    else this.attributes.delete('disabled');
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  toggleAttribute(name: string, on = !this.attributes.has(name)): boolean {
    if (on) this.attributes.set(name, '');
    else this.attributes.delete(name);
    return on;
  }

  get children(): Box[] {
    return this.childNodes.filter((n): n is Box => n instanceof Box);
  }
  get parentElement(): Box | null {
    return this.parentNode;
  }
  get firstChild(): Node | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): Node | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get firstElementChild(): Box | null {
    return this.children[0] ?? null;
  }
  get lastElementChild(): Box | null {
    return this.children[this.children.length - 1] ?? null;
  }
  get nextElementSibling(): Box | null {
    const all = this.parentNode?.children ?? [];
    return all[all.indexOf(this) + 1] ?? null;
  }
  get isConnected(): boolean {
    let e: Box = this;
    while (e.parentNode) e = e.parentNode;
    return e.tagName === 'HTML';
  }
  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join('');
  }
  set textContent(text: string | null) {
    this.replaceChildren(...(text ? [text] : []));
  }
  set innerHTML(html: string) {
    this.replaceChildren();
    let at: Box = this;
    for (const [, close, tag, attributes, text] of html.matchAll(/<(\/?)([\w-]+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/g)) {
      if (text !== undefined) {
        if (text.trim()) at.append(text);
      } else if (close) at = at.parentNode ?? at;
      else {
        const e = new Box(tag!);
        for (const [, name, value] of attributes!.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) e.setAttribute(name!, value ?? '');
        at.append(e);
        if (!/^(input|br|img|hr)$/i.test(tag!)) at = e;
      }
    }
  }
  private put(at: number, nodes: (Node | string)[]): void {
    const made = nodes.map((n) => (typeof n === 'string' ? new TextNode(n) : n));
    const before = this.childNodes[at] ?? null;
    for (const n of made) n.remove();
    const i = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, ...made);
    for (const n of made) n.parentNode = this;
  }
  drop(n: Node): void {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
  }
  append(...nodes: (Node | string)[]): void {
    this.put(this.childNodes.length, nodes);
  }
  prepend(...nodes: (Node | string)[]): void {
    this.put(0, nodes);
  }
  appendChild<T extends Node>(n: T): T {
    this.append(n);
    return n;
  }
  removeChild<T extends Node>(n: T): T {
    this.drop(n);
    return n;
  }
  insertBefore<T extends Node>(n: T, before: Node | null): T {
    this.put(before ? this.childNodes.indexOf(before) : this.childNodes.length, [n]);
    return n;
  }
  replaceChildren(...nodes: (Node | string)[]): void {
    for (const n of [...this.childNodes]) this.drop(n);
    this.append(...nodes);
  }
  replaceWith(...nodes: (Node | string)[]): void {
    const parent = this.parentNode;
    if (!parent) return;
    const at = parent.childNodes.indexOf(this);
    parent.drop(this);
    parent.put(at, nodes);
  }
  before(...nodes: (Node | string)[]): void {
    this.parentNode?.put(this.parentNode.childNodes.indexOf(this), nodes);
  }
  after(...nodes: (Node | string)[]): void {
    this.parentNode?.put(this.parentNode.childNodes.indexOf(this) + 1, nodes);
  }
  insertAdjacentElement(where: string, n: Box): Box {
    if (where === 'afterend') this.after(n);
    else if (where === 'beforebegin') this.before(n);
    else if (where === 'afterbegin') this.prepend(n);
    else this.append(n);
    return n;
  }
  remove(): void {
    this.parentNode?.drop(this);
  }
  contains(n: unknown): boolean {
    return n === this || this.childNodes.some((c) => c === n || (c instanceof Box && c.contains(n)));
  }
  cloneNode(deep = false): Box {
    const copy = new Box(this.tagName);
    for (const [k, v] of this.attributes) copy.attributes.set(k, v);
    for (const [k, v] of Object.entries(this.style)) if (typeof v === 'string') copy.style[k] = v;
    if (deep) copy.append(...this.childNodes.map((n) => (n instanceof Box ? n.cloneNode(true) : new TextNode(n.data))));
    return copy;
  }

  matches(selector: string): boolean {
    return selector.split(',').some((one) => matchesOne(this, one.trim()));
  }
  closest(selector: string): Box | null {
    for (let e: Box | null = this; e; e = e.parentNode) if (e.matches(selector)) return e;
    return null;
  }
  querySelectorAll(selector: string): Box[] {
    const out: Box[] = [];
    const walk = (e: Box): void => {
      for (const c of e.children) {
        if (c.matches(selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): Box | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  get clientWidth(): number {
    return this.size.width;
  }
  get clientHeight(): number {
    return this.size.height;
  }
  get offsetWidth(): number {
    return this.size.width;
  }
  get offsetHeight(): number {
    return this.size.height;
  }
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; x: number; y: number; width: number; height: number } {
    const { width, height } = this.size;
    return { left: 0, top: 0, right: width, bottom: height, x: 0, y: 0, width, height };
  }
  getClientRects(): unknown[] {
    return this.size.width > 0 ? [this.getBoundingClientRect()] : [];
  }
  getContext(): unknown {
    return ((this['context2d'] as unknown) ??= takesAnything({ canvas: this, measureText: () => ({ width: 8, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 }), getImageData: (_x: number, _y: number, w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }), createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }) }));
  }
  getComputedTextLength(): number {
    return this.textContent.length * 8;
  }
  getBBox(): { x: number; y: number; width: number; height: number } {
    return { x: 0, y: 0, width: this.textContent.length * 8, height: 12 };
  }
  animate(): unknown {
    return { finished: Promise.resolve(), cancel() {}, finish() {}, play() {}, pause() {} };
  }
  getAnimations(): unknown[] {
    return [];
  }
  focus(): void {
    const page = globalThis.document as unknown as { activeElement: unknown };
    page.activeElement = this;
  }
  blur(): void {}
  select(): void {}
  scrollIntoView(): void {}
  scrollTo(): void {}
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
  hasPointerCapture(): boolean {
    return false;
  }
  click(): void {
    send(this, 'click');
  }

  /** The element as text: what is on the page, in order. */
  written(): string {
    if (this.hidden || this.style['display'] === 'none' || this.tagName === 'STYLE') return '';
    return this.childNodes.map((n) => (n instanceof Box ? n.written() : n.data)).filter(Boolean).join(' ');
  }
}

/** What `instanceof` asks of an element of one tag. */
const kindOf = (tag: string): unknown =>
  class {
    static [Symbol.hasInstance](e: unknown): boolean {
      return e instanceof Box && e.tagName === tag;
    }
  };

function matchesOne(e: Box, selector: string): boolean {
  const steps = selector.split(/\s+(?![^[]*\])/).filter((s) => s !== '>');
  const last = steps.pop()!;
  if (last !== '*') {
    for (const part of last.match(/\[[^\]]*\]|:[a-z-]+(?:\([^)]*\))?|[.#]?[\w-]+/g) ?? []) {
      if (part.startsWith('.')) {
        if (!e.classList.contains(part.slice(1))) return false;
      } else if (part.startsWith('#')) {
        if (e.id !== part.slice(1)) return false;
      } else if (part.startsWith('[')) {
        const [, name, value] = /^\[([\w-]+)(?:[~^$*]?=["']?([^"'\]]*)["']?)?\]$/.exec(part)!;
        if (!e.attributes.has(name!) || (value !== undefined && e.attributes.get(name!) !== value)) return false;
      } else if (part.startsWith(':')) {
        if (part.startsWith(':not(') && matchesOne(e, part.slice(5, -1))) return false;
      } else if (e.tagName !== part.toUpperCase()) return false;
    }
  }
  if (steps.length === 0) return true;
  for (let up = e.parentNode; up; up = up.parentNode) if (matchesOne(up, steps.join(' '))) return true;
  return false;
}

function eventOf(type: string, target: unknown, fields: Record<string, unknown>): PageEvent {
  const e: PageEvent = {
    type,
    target,
    isTrusted: true,
    defaultPrevented: false,
    stopped: false,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    preventDefault: () => void (e.defaultPrevented = true),
    stopPropagation: () => void (e['stopped'] = true),
    stopImmediatePropagation: () => void (e['stopped'] = true),
    composedPath: () => [],
    ...fields,
  };
  return e;
}

/** An event as the browser sends it: down to its target, then up to the window. */
function send(target: Box, type: string, fields: Record<string, unknown> = {}): PageEvent {
  const e = eventOf(type, target, fields);
  const up: Target[] = [];
  for (let at: Box | null = target; at; at = at.parentNode) up.push(at);
  up.push(globalThis.document as unknown as Target, globalThis.window as unknown as Target);
  for (const at of [...up].reverse()) if (!e['stopped']) at.tell(e, true);
  for (const at of up) if (!e['stopped']) at.tell(e, false);
  return e;
}

export interface HeadlessPage {
  readonly canvas: Box;
  readonly uiRoot: Box;
  readonly body: Box;
  /** The page's clock, ms. */
  now(): number;
  /** Let the display show `n` frames, `ms` apart; what the page waits for beside them (reads, promises) is answered between two. */
  frames(n: number, ms?: number): Promise<void>;
  /** Until it is so, at most `n` frames. */
  until(so: () => boolean, n: number): Promise<boolean>;
  /** Press a key and let go of it `held` frames later (0: at once). */
  key(code: string, held?: number): Promise<void>;
  hold(code: string, down: boolean): void;
  send(target: Box, type: string, fields?: Record<string, unknown>): PageEvent;
  /** How often the page has asked to be loaded anew. */
  readonly reloads: number;
  close(): void;
}

/** Opens an empty page at the address `?query`, of `size` CSS pixels, and makes it the globals of this test, until `close`. */
export function openPage(query = '', size = { width: 1600, height: 900 }): HeadlessPage {
  let now = 1000;
  let reloads = 0;
  let nextId = 1;
  const due = new Map<number, (t: number) => void>();
  const timers = new Map<number, { at: number; every: number | null; call: () => void }>();

  const html = new Box('html');
  const head = new Box('head');
  const body = new Box('body');
  const canvas = new Box('canvas');
  canvas.id = 'viewport';
  const uiRoot = new Box('div');
  uiRoot.id = 'ui-root';
  for (const e of [html, body, canvas, uiRoot]) e.size = { ...size };
  html.append(head, body);
  body.append(canvas, uiRoot);

  const kept = new Map<string, string>();
  const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  const location = { href: `http://game.test/?${query}`, origin: 'http://game.test', pathname: '/', search: `?${query}`, reload: () => void reloads++, replace: () => void reloads++ };
  const document = Object.assign(new Target(), {
    documentElement: html,
    head,
    body,
    activeElement: body as unknown,
    hidden: false,
    visibilityState: 'visible',
    fullscreenElement: null,
    fullscreenEnabled: false,
    fonts: { add() {}, ready: Promise.resolve(), load: () => Promise.resolve([]) },
    title: 'Page',
    createElement: (tag: string) => new Box(tag),
    createElementNS: (_: string, tag: string) => new Box(tag),
    createTextNode: (text: string) => new TextNode(text),
    createDocumentFragment: () => new Box('fragment'),
    getElementById: (id: string) => html.querySelector(`#${id}`),
    querySelector: (s: string) => html.querySelector(s),
    querySelectorAll: (s: string) => html.querySelectorAll(s),
    // (Nothing is laid out here: a test that asks for a place says what lies there.)
    elementFromPoint: () => null,
  });
  const requestAnimationFrame = (call: (t: number) => void): number => {
    due.set(nextId, call);
    return nextId++;
  };
  const cancelAnimationFrame = (id: number): void => void due.delete(id);
  const later = (every: boolean) => (call: (...a: unknown[]) => void, ms = 0, ...args: unknown[]): number => {
    timers.set(nextId, { at: now + ms, every: every ? Math.max(1, ms) : null, call: () => call(...args) });
    return nextId++;
  };
  const forget = (id: number): void => void timers.delete(id);
  const performance = { now: () => now, timeOrigin: 0, measure() {}, mark() {}, getEntriesByType: () => [] };
  const page = {
    innerWidth: size.width,
    innerHeight: size.height,
    devicePixelRatio: 1,
    screen: { width: size.width, height: size.height },
    localStorage: storage,
    sessionStorage: storage,
    location,
    document,
    performance,
    history: { state: null, pushState() {}, replaceState() {}, back() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: (e: Box) => ({ visibility: 'visible', display: 'block', getPropertyValue: (n: string) => e.style[n] ?? '' }),
    fetch: () => Promise.reject(new TypeError('no network here')),
    requestAnimationFrame,
    cancelAnimationFrame,
    setTimeout: later(false),
    setInterval: later(true),
    clearTimeout: forget,
    clearInterval: forget,
    ResizeObserver: class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
    OffscreenCanvas: class extends Box {
      constructor(width: number, height: number) {
        super('canvas');
        Object.assign(this, { width, height });
      }
    },
    Path2D: class {},
    FontFace: class {
      load(): Promise<unknown> {
        return Promise.resolve(this);
      }
    },
    HTMLElement: Box,
    HTMLInputElement: kindOf('INPUT'),
    HTMLButtonElement: kindOf('BUTTON'),
    HTMLCanvasElement: kindOf('CANVAS'),
    Element: Box,
    Node: Box,
    KeyboardEvent: class {},
    MouseEvent: class {},
    GPUBufferUsage: takesAnything(),
    GPUTextureUsage: takesAnything(),
    GPUShaderStage: takesAnything(),
    GPUMapMode: takesAnything(),
  };
  const window = Object.assign(new Target(), page);
  Object.assign(document, { defaultView: window });
  for (const [name, value] of Object.entries(page)) vi.stubGlobal(name, value);
  vi.stubGlobal('window', window);
  vi.stubGlobal('navigator', { keyboard: undefined, clipboard: { writeText: () => Promise.resolve() }, getGamepads: () => [], userAgent: 'test', language: 'en' });

  /** What was waiting beside the frames gets its answer: a few turns of the event loop. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
  };
  const frames = async (n: number, ms = 1000 / 60): Promise<void> => {
    for (let i = 0; i < n; i++) {
      await settle();
      now += ms;
      for (const [id, t] of [...timers]) {
        if (t.at > now || !timers.has(id)) continue;
        if (t.every === null) timers.delete(id);
        else t.at = now + t.every;
        t.call();
      }
      const calls = [...due.values()];
      due.clear();
      for (const call of calls) call(now);
    }
    await settle();
  };
  const hold = (code: string, down: boolean): void => {
    send(document.activeElement as Box, down ? 'keydown' : 'keyup', { code, key: code.replace(/^Key/, '').toLowerCase(), repeat: false, isComposing: false });
  };
  return {
    canvas,
    uiRoot,
    body,
    now: () => now,
    frames,
    async until(so, n) {
      for (let i = 0; i < n && !so(); i++) await frames(1);
      return so();
    },
    hold,
    async key(code, held = 0) {
      hold(code, true);
      if (held > 0) await frames(held);
      hold(code, false);
      await frames(1);
    },
    send: (target, type, fields) => send(target, type, fields),
    get reloads() {
      return reloads;
    },
    close: () => void vi.unstubAllGlobals(),
  };
}
