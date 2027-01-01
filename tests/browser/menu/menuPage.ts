/**
 * Helpers of the menu specs (shell-menu): the lab's hooks, key presses that close the loop on the state and the
 * focus, and the contrast of every text box over what is behind it.
 */
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { assertDiscreteGpu, openPage, saveScreenshot } from '../harness';

export interface Hooks {
  state: string;
  main: string;
  side: string[];
  focus: string | null;
  scrimRects: number;
  /** The next screens rastered ahead while the title stands (shell-menu-12; shell.ts `warmAhead`). */
  warm: { state: string; screens: string[]; pictures: number; shownAt: number | null; removedAt: number | null };
  spawn: string;
  practice: boolean;
  textRefreshes: number;
  screenChanges: number;
  rebuilds: number;
  modal: string | null;
  /** False while the open card takes no key yet, or waits for its command's answer. */
  modalReady: boolean;
  /** A seat waits for the player (the ready pad as state). */
  padReady: boolean;
  lock: string | null;
  chip: boolean;
  /** The page of Settings in view ('list' = its list), or null. */
  settings: string | null;
}

export interface LastTransit {
  steps: number[];
  bounds: number[];
  frameMs: number[];
  handOverEv: number | null;
  /** The meter's target at the hand-over (what the view there would settle to). */
  handOverTarget: number | null;
  secondsSince: number | null;
  evNow: number;
  site: string;
  pad: string;
  /** The craft launched, and the view its flight begins in as the transit intent carried it. */
  vehicleId: string;
  startView: 'chase' | 'cockpit';
}

declare global {
  interface Window {
    __shell?: {
      hooks(): Hooks;
      transit(): { u: number; holding: boolean; steps: number[]; acknowledged: boolean; site: string; pad: string } | null;
      lastTransit(): LastTransit | null;
      /** The vessels the shell acknowledged a spawn for, in order, and the vessel that is flown now. */
      acknowledged(): string[];
      flown(): string | null;
      setMenuHidden(on: boolean): void;
      exposure(): { ev100: number; targetEv100: number };
      tune(patch: Record<string, number | null>): Record<string, number | null>;
      /** The quality profile the renderer has in force (null before the first setQuality). */
      quality(): { pixelCap: number; levels: Record<string, string> } | null;
      identity: { checks: number; failNextCheck(message: string): void; knows(code: string): boolean };
      input(): { context: string; held: string[] };
      sun(siteId?: string, padId?: string): { elevationDeg: number; night: boolean };
      fixture: {
        setLink(s: string, r?: string | null): void;
        advance(seconds: number): void;
        setPadLoad(load: string): void;
        failNextCommand(reason: string): void;
        failNextCancel(reason: string, answersOk?: boolean): void;
        universe: { rename(craftId: string, name: string): Promise<unknown> };
        heldSeat: { vesselId: string; holdLeft: number } | null;
        rejectNext(message: string): void;
        setAckDelay(seconds: number): void;
        /** The waiting request's estimate grows by `seconds` for `kind` (`LaunchDelay`), stated until the queue next moves up. */
        delayQueue(reason: { kind: 'padOccupied' | 'stayExtended' | 'padWithdrawn'; seconds: number }): void;
        /** What was removed while the account had no session (`RemovedShip`), as the session states it. */
        removedShips: { get(): { craftId: string; vesselId: string; name: string; vehicleId: string; reason: string; removedWallMs: number; boardable: boolean }[]; set(value: unknown[]): void };
        requests: { site: string; pad: string }[];
        stores: { launchQueue: { get(): unknown }; ships: { get(): { name: string }[] }; rules: { get(): { pads: { reservationHold: number; maxStay: number } } } };
      };
      practice: { requests: unknown[] };
      /** `shown`: the craft on the home pad (the one the turntable showed last); `held`: it has not arrived yet (&herodelay). */
      hero(): { subject: string; siteId: string | null; padId: string | null; vehicleId: string | null; exploded: boolean; free: { x0: number; y0: number; x1: number; y1: number }; gliding: boolean; arriving: boolean; explode: number; pieces: number; shown: string | null; held: boolean; heldFor: number; stackTop: { x: number; y: number } | null; stackBase: { x: number; y: number } | null };
      view(h: { subject: string; siteId?: string; padId?: string }): void;
      endFlight(cause: string, reason?: string | null): void;
      sites: { id: string; name: string; pads: { id: string; name: string; class: string }[] }[];
      shell: { machine: { send(e: unknown): boolean }; update(realDt: number): void; flightEnded(end: { cause: string; craftName: string | null; reason: string | null }): void };
    };
  }
}

export const hooks = (page: Page): Promise<Hooks> => page.evaluate(() => window.__shell!.hooks());
export const waitState = (page: Page, state: string, timeout = 120_000): Promise<unknown> => page.waitForFunction((s) => window.__shell?.hooks().state === s, state, { timeout });
export const waitMain = (page: Page, main: string, timeout = 120_000): Promise<unknown> => page.waitForFunction((m) => window.__shell?.hooks().main === m, main, { timeout });
export const settle = (page: Page, frames = 40): Promise<void> => page.evaluate((n) => window.__test!.waitFrames(n), frames);

/** A picture of the screen as it STANDS: the camera has reached the screen's hero (a picture taken mid-glide shows neither screen). */
export async function shot(page: Page, name: string): Promise<void> {
  await page.waitForFunction(() => window.__shell!.hero().gliding === false && window.__shell!.hero().arriving === false, undefined, { timeout: 60_000 });
  await settle(page);
  await saveScreenshot(page, 'shell-menu', name);
}

/** Wait for the focus: an id, or a prefix ending in '-*'. */
export async function waitFocus(page: Page, focus: string): Promise<void> {
  await page.waitForFunction(
    (f) => {
      const id = window.__shell!.hooks().focus ?? '';
      return f.endsWith('-*') ? id.startsWith(f.slice(0, -1)) : id === f;
    },
    focus,
    { timeout: 10_000 },
  );
}

/** Press a key; then wait for the state and for the focus. */
export async function press(page: Page, key: string, state?: string, focus?: string): Promise<void> {
  await page.keyboard.press(key);
  if (state) await waitState(page, state);
  if (focus !== undefined) await waitFocus(page, focus);
}

/** Click a control of the shell by its focus id (the pointer moves the focus there first); then wait for the state. */
export async function click(page: Page, focusId: string, state?: string): Promise<void> {
  const target = page.locator(`[data-focus="${focusId}"]`);
  await target.hover();
  await waitFocus(page, focusId);
  await target.click();
  if (state) await waitState(page, state);
}

/** Click the prompt bar's entry whose words are `text` (Back, Select, ...). */
export async function clickPrompt(page: Page, text: string, state?: string): Promise<void> {
  await page.locator('.sh-prompts .sh-prompt', { hasText: text }).first().click();
  if (state) await waitState(page, state);
}

export async function openLab(page: Page, query = ''): Promise<void> {
  await openPage(page, `/labs/shell/?governor=off${query}`, { timeoutMs: 600_000 });
  await assertDiscreteGpu(page);
  await waitState(page, 'title');
  // The call to action appears when the boot is through (Play is open).
  await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="begin"]')?.hidden === false, undefined, { timeout: 600_000 });
}

/**
 * Wait until the camera has reached the screen's hero AND the exposure stands on what the screen wants (the
 * meter's reading for a sunlit hero), and a few frames more: a picture taken before shows the last screen's
 * exposure on this one.
 */
export async function heroSettled(page: Page, frames = 20): Promise<void> {
  await page.waitForFunction(() => window.__shell!.hero().gliding === false && window.__shell!.hero().arriving === false, undefined, { timeout: 60_000 });
  await settle(page, frames);
}

/**
 * Wait for a modal card by its name (null = none), and until it TAKES KEYS: a card the menu opens by itself (the
 * ready pad, a notice) is deaf for its first moment, and a key pressed before would be lost, as a player's is.
 */
export const waitModal = (page: Page, name: string | null): Promise<unknown> =>
  page.waitForFunction(
    (n) => {
      const h = window.__shell!.hooks();
      return h.modal === n && (n === null || h.modalReady);
    },
    name,
    { timeout: 30_000 },
  );

/**
 * What of the menu is CLIPPED: a plate that leaves the viewport, a bar, a rail or a box whose content is wider
 * than it, a child of a bar or of the strip cut by its edge, a scrolling box with more below and no cue.
 * Empty when nothing is (lead decision 4: no panel is ever clipped at any of the test sizes).
 */
export function clipped(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const root = document.querySelector<HTMLElement>('.sh-root');
    if (!root || root.hidden) return out;
    const name = (e: Element): string => {
      const h = e as HTMLElement;
      return `${e.className.toString().split(' ')[0]}${h.dataset['testid'] ? `[${h.dataset['testid']}]` : ''}${h.dataset['focus'] ? `#${h.dataset['focus']}` : ''}`;
    };
    const seen = (e: Element): boolean => (e as HTMLElement).offsetParent !== null;
    for (const e of Array.from(root.querySelectorAll('.sh-topbar, .sh-rail, .sh-bottombar, .sh-plate, .sh-reading, .sh-strip, .sh-dialog, .sh-transit, .sh-begin, .sh-title-mark, .sh-title-who, .sh-title-foot, .sh-rail-foot'))) {
      if (!seen(e)) continue;
      const r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) out.push(`${name(e)} leaves the viewport (${Math.round(r.left)},${Math.round(r.top)} - ${Math.round(r.right)},${Math.round(r.bottom)})`);
    }
    for (const e of Array.from(root.querySelectorAll<HTMLElement>('.sh-topbar, .sh-bottombar, .sh-rail, .sh-scroll, .sh-strip, .sh-dialog'))) {
      if (!seen(e)) continue;
      if (e.scrollWidth > e.clientWidth + 1) out.push(`${name(e)} is wider than its box (${e.scrollWidth} > ${e.clientWidth})`);
    }
    // The bars and the strip do not scroll: every child of theirs is inside them.
    for (const bar of Array.from(root.querySelectorAll<HTMLElement>('.sh-topbar, .sh-bottombar, .sh-strip'))) {
      if (!seen(bar)) continue;
      const b = bar.getBoundingClientRect();
      for (const c of Array.from(bar.querySelectorAll<HTMLElement>('*'))) {
        if (c.offsetParent === null) continue;
        const r = c.getBoundingClientRect();
        if (r.width < 1) continue;
        if (r.left < b.left - 0.5 || r.right > b.right + 0.5 || r.top < b.top - 0.5 || r.bottom > b.bottom + 0.5) out.push(`${name(c)} is cut by ${name(bar)}`);
      }
    }
    // No control is wider than its own box (a long name pushes nothing out of a button or a row).
    for (const c of Array.from(root.querySelectorAll<HTMLElement>('[data-focus]'))) {
      if (c.offsetParent === null || c instanceof HTMLInputElement) continue;
      const b = c.getBoundingClientRect();
      for (const k of Array.from(c.querySelectorAll<HTMLElement>('*'))) {
        if (k.offsetParent === null) continue;
        const r = k.getBoundingClientRect();
        if (r.width >= 1 && (r.left < b.left - 0.5 || r.right > b.right + 0.5)) {
          out.push(`${name(k)} sticks out of ${name(c)}`);
          break;
        }
      }
    }
    // A box with more below says so, and scrolls.
    for (const box of Array.from(root.querySelectorAll<HTMLElement>('.sh-scrollbox'))) {
      const s = box.querySelector<HTMLElement>(':scope > .sh-scroll');
      if (!s || s.offsetParent === null) continue;
      const more = s.scrollHeight - s.clientHeight - s.scrollTop > 4;
      if (more && box.dataset['more'] !== 'true') out.push(`${s.dataset['scroll']} has more below and shows no cue`);
      if (more && getComputedStyle(s).overflowY !== 'auto') out.push(`${s.dataset['scroll']} overflows and does not scroll`);
    }
    const rail = root.querySelector<HTMLElement>('.sh-rail');
    if (rail && rail.offsetParent !== null && rail.scrollHeight > rail.clientHeight + 1) out.push(`the rail's content is taller than the rail (${rail.scrollHeight} > ${rail.clientHeight})`);
    return out;
  });
}

/** Text under the brief's floors (frontend-ux 4.3): body and row text 14 px, labels 12 px, key caps 11 px. Empty when none is. */
export function smallText(page: Page): Promise<{ text: string; px: number; cls: string }[]> {
  return page.evaluate(() => {
    const out: { text: string; px: number; cls: string }[] = [];
    const root = document.querySelector('.sh-root');
    if (!root || (root as HTMLElement).hidden) return out;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = (n.textContent ?? '').trim();
      const host = n.parentElement;
      if (!t || !host || host.offsetParent === null) continue;
      const cs = getComputedStyle(host);
      const px = parseFloat(cs.fontSize);
      const key = host.closest('.sh-key') !== null;
      const label = cs.textTransform === 'uppercase' && parseFloat(cs.letterSpacing) > 0;
      const floor = key ? 11 : label ? 12 : 14;
      if (px < floor - 0.01) out.push({ text: t.slice(0, 40), px, cls: host.className.toString() });
    }
    return out;
  });
}

// ------------------------------------------------------------------------------------------- contrast

/** One run of text as drawn: its tight rectangles (CSS px), its colour (sRGB 0..255, alpha 0..1 with the ancestors' opacity). */
interface TextBox {
  text: string;
  rects: { x: number; y: number; w: number; h: number }[];
  rgba: [number, number, number, number];
  px: number;
  disabled: boolean;
}

export interface ContrastResult {
  text: string;
  /** Text of a disabled control (WCAG 1.4.3 exempts inactive components): reported, not held to the ratio. */
  disabled: boolean;
  /** Contrast ratio at the 2nd percentile of the pixels behind the text (98 % of them give at least this), and at the worst pixel. */
  p2: number;
  min: number;
  px: number;
}

const lin = (c: number): number => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = (r: number, g: number, b: number): number => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const ratio = (a: number, b: number): number => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/**
 * The contrast of every visible text of the shell over what is behind it: the text is made transparent (and its
 * shadow removed: WCAG does not count it), the page is captured `frames` times over `spanFrames` frames of the
 * live backdrop, and each text's colour is set against every pixel inside its rectangles in every capture.
 * The panels, the scrim and the vignette are in the captures: they are what the text is read against.
 */
export async function textContrast(page: Page, opts: { captures?: number; spanFrames?: number; save?: string } = {}): Promise<ContrastResult[]> {
  // (A cue that is just fading in or out is read when it has: its text comes and goes with a line of a card beside it.)
  await page.waitForFunction(() => document.getAnimations().every((a) => !(a instanceof CSSTransition) || a.transitionProperty !== 'opacity' || a.playState !== 'running'), undefined, { timeout: 10_000 });
  const boxes = await page.evaluate(() => {
    const out: { text: string; rects: { x: number; y: number; w: number; h: number }[]; rgba: [number, number, number, number]; px: number; disabled: boolean }[] = [];
    const root = document.querySelector('.sh-root');
    if (!root || (root as HTMLElement).hidden) return out;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const parse = (c: string): [number, number, number, number] => {
      const m = c.match(/rgba?\(([^)]+)\)/);
      if (!m) return [255, 255, 255, 1];
      const p = m[1]!.split(/[,\s/]+/).filter(Boolean).map(Number);
      return [p[0] ?? 255, p[1] ?? 255, p[2] ?? 255, p[3] ?? 1];
    };
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = (n.textContent ?? '').trim();
      const host = n.parentElement;
      if (!t || !host) continue;
      const cs = getComputedStyle(host);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      let opacity = 1;
      for (let e: Element | null = host; e && e !== document.body; e = e.parentElement) opacity *= Number(getComputedStyle(e).opacity);
      if (opacity < 0.05) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      // What of the text is SEEN: its rectangles cut by every ancestor that clips (a scrolling list, an ellipsis).
      let clip = { l: 0, t: 0, r: innerWidth, b: innerHeight };
      for (let e: Element | null = host; e && e !== root; e = e.parentElement) {
        const o = getComputedStyle(e);
        if (o.overflowX === 'visible' && o.overflowY === 'visible') continue;
        const c = e.getBoundingClientRect();
        clip = { l: Math.max(clip.l, c.left), t: Math.max(clip.t, c.top), r: Math.min(clip.r, c.right), b: Math.min(clip.b, c.bottom) };
      }
      const rects = Array.from(range.getClientRects())
        .map((r) => ({ l: Math.max(r.left, clip.l), t: Math.max(r.top, clip.t), r: Math.min(r.right, clip.r), b: Math.min(r.bottom, clip.b) }))
        .filter((r) => r.r - r.l > 2 && r.b - r.t > 2)
        .map((r) => ({ x: r.l, y: r.t, w: r.r - r.l, h: r.b - r.t }));
      if (rects.length === 0) continue;
      // Text that a card holding the menu COVERS is not seen at all: it is not text the player reads now.
      const dialog = document.querySelector('.sh-dialog');
      if (dialog && !dialog.contains(host)) {
        const d = dialog.getBoundingClientRect();
        const seen = rects.filter((r) => !(r.x >= d.left && r.x + r.w <= d.right && r.y >= d.top && r.y + r.h <= d.bottom));
        if (seen.length === 0) continue;
        rects.length = 0;
        // A rectangle the card cuts across is left out too: only what lies wholly outside the card is measured.
        for (const r of seen) if (r.x + r.w <= d.left || r.x >= d.right || r.y + r.h <= d.top || r.y >= d.bottom) rects.push(r);
        if (rects.length === 0) continue;
      }
      const rgba = parse(cs.color);
      rgba[3] *= opacity;
      out.push({ text: t.slice(0, 60), rects, rgba, px: parseFloat(cs.fontSize), disabled: host.closest('[aria-disabled="true"]') !== null });
    }
    return out;
  });
  const captures = opts.captures ?? 4;
  const span = opts.spanFrames ?? 90;
  await page.evaluate(() => {
    const s = document.createElement('style');
    s.dataset['contrast'] = '1';
    s.textContent = '.sh-root, .sh-root * { color: transparent !important; text-shadow: none !important; caret-color: transparent !important; -webkit-text-fill-color: transparent !important; }';
    document.head.append(s);
  });
  await page.evaluate(() => window.__test!.waitFrames(3));
  const images: PNG[] = [];
  for (let i = 0; i < captures; i++) {
    if (i > 0) await page.evaluate((n) => window.__test!.waitFrames(n), Math.max(1, Math.round(span / Math.max(1, captures - 1))));
    const buf = opts.save && i === 0 ? (await saveScreenshot(page, 'shell-menu', opts.save)).buffer : await page.screenshot();
    images.push(PNG.sync.read(buf));
  }
  await page.evaluate(() => document.querySelector('style[data-contrast="1"]')?.remove());
  const dpr = await page.evaluate(() => window.devicePixelRatio || 1);
  const results: ContrastResult[] = [];
  for (const b of boxes as TextBox[]) {
    const ratios: number[] = [];
    for (const img of images) {
      for (const r of b.rects) {
        const x0 = Math.max(0, Math.floor(r.x * dpr));
        const y0 = Math.max(0, Math.floor(r.y * dpr));
        const x1 = Math.min(img.width, Math.ceil((r.x + r.w) * dpr));
        const y1 = Math.min(img.height, Math.ceil((r.y + r.h) * dpr));
        const stride = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 4000)));
        for (let y = y0; y < y1; y += stride) {
          for (let x = x0; x < x1; x += stride) {
            const i = (y * img.width + x) * 4;
            const br = img.data[i]!;
            const bg = img.data[i + 1]!;
            const bb = img.data[i + 2]!;
            // The text's colour over this pixel (its alpha composited in sRGB, as the browser blends).
            const a = b.rgba[3];
            const tr = b.rgba[0] * a + br * (1 - a);
            const tg = b.rgba[1] * a + bg * (1 - a);
            const tb = b.rgba[2] * a + bb * (1 - a);
            ratios.push(ratio(luminance(tr, tg, tb), luminance(br, bg, bb)));
          }
        }
      }
    }
    if (ratios.length === 0) continue;
    ratios.sort((p, q) => p - q);
    results.push({ text: b.text, disabled: b.disabled, p2: ratios[Math.floor(ratios.length * 0.02)]!, min: ratios[0]!, px: b.px });
  }
  return results;
}
