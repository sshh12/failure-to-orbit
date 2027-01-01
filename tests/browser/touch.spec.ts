/**
 * The game in the hands, on emulated screens: at the size a thumb finds it, nothing over anything else, no word of a key, and
 * a rocket flown from its pad to orbit by two fingers that do only what the card says.
 */
import { devices, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import type { CardName, mount, mountCard } from './touchPage';
import { ThumbReader } from '../support/thumbReader';
import { appUrl, expect, saveScreenshot, test } from './harness';

const SCREENS = [
  { name: '320x480', width: 320, height: 480, scale: 2 },
  { name: '852x393', width: 852, height: 393, scale: 3 },
  { name: '1180x820', width: 1180, height: 820, scale: 2 },
] as const;

type Screen = Record<'width' | 'height' | 'scale', number>;
const held = ({ width, height, scale }: Screen): Parameters<import('@playwright/test').Browser['newContext']>[0] => ({ userAgent: devices['iPhone 14 Pro'].userAgent, viewport: { width, height }, screen: { width, height }, deviceScaleFactor: scale, isMobile: true, hasTouch: true });

/** `errors`: what the page complains of by itself. */
async function openFlight(context: BrowserContext, query: string): Promise<{ page: Page; errors: () => Promise<string[]> }> {
  const page = await context.newPage();
  const open = new Set<string>();
  const said: string[] = [];
  const lost: string[] = [];
  page.on('request', (r) => open.add(r.url()));
  page.on('requestfinished', (r) => void open.delete(r.url()));
  page.on('requestfailed', (r) => {
    open.delete(r.url());
    lost.push(`${r.failure()?.errorText}: ${r.url()}`);
  });
  page.on('console', (m) => void (m.type() === 'error' && said.push(m.text())));
  page.on('pageerror', (e) => void said.push(e.message));
  await page.goto(appUrl(query));
  await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active, undefined, { timeout: 90_000 }).catch((e: unknown) => {
    const list = (all: Iterable<string>): string => [...all].slice(0, 12).join(', ') || 'nothing';
    throw new Error(`the flight did not open (${String(e)}); still asked for: ${list(open)}; not fetched: ${list(lost)}; said: ${list(said)}`);
  });
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 60_000 });
  return { page, errors: () => page.evaluate(() => window.__test!.errors) };
}

interface Found {
  overlaps: string[];
  outside: string[];
  small: string[];
  /** Buttons whose word runs over their edge. */
  spilled: string[];
  text: string;
  width: number;
}

/** What is on the glass and over it, box against box. */
const look = (page: Page): Promise<Found> =>
  page.evaluate(() => {
    const W = innerWidth;
    const H = innerHeight;
    const seen = (e: Element): boolean => {
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const name = (e: Element): string => (e.getAttribute('data-slot') ? `control ${e.getAttribute('data-slot')}` : `.${e.className}`);
    const controls = [...document.querySelectorAll('.glass .g-c')].filter((e) => seen(e) && !['strip', 'dial'].includes(e.getAttribute('data-slot')!));
    const panels = [...document.querySelectorAll('.hud:not(.hud-warm) :is(.ph-strip, .ph-dial, .ph-sheet, .gcard, .toast, .fr-prompt, .fr-line, .failed)')].filter(seen);
    const all = [...controls, ...panels];
    const overlaps: string[] = [];
    const round = (e: Element): boolean => getComputedStyle(e).borderRadius === '50%';
    all.forEach((a, i) =>
      all.slice(i + 1).forEach((b) => {
        const p = a.getBoundingClientRect();
        const q = b.getBoundingClientRect();
        if (round(a) && round(b)) {
          if (Math.hypot(p.x + p.width / 2 - q.x - q.width / 2, p.y + p.height / 2 - q.y - q.height / 2) < (p.width + q.width) / 2 - 1) overlaps.push(`${name(a)} / ${name(b)}`);
        } else if (p.left < q.right - 1 && q.left < p.right - 1 && p.top < q.bottom - 1 && q.top < p.bottom - 1) overlaps.push(`${name(a)} / ${name(b)}`);
      }),
    );
    const outside = all.filter((e) => ((r) => r.left < -0.5 || r.top < -0.5 || r.right > W + 0.5 || r.bottom > H + 0.5)(e.getBoundingClientRect())).map(name);
    // (Half a point is what a border rounds to. A control takes a touch a little beyond what is drawn of it.)
    const small = [...document.querySelectorAll('.hud:not(.hud-warm) button')]
      .filter(seen)
      .filter((e) => ((r) => r.width < 43.5 || r.height < 43.5)(e.getBoundingClientRect()))
      .map((e) => `${name(e)} ${e.textContent} ${Math.round(e.getBoundingClientRect().width)}x${Math.round(e.getBoundingClientRect().height)}`);
    const words = document.createRange();
    const spilled = [...document.querySelectorAll('.hud:not(.hud-warm) button')].filter(seen).filter((e) => {
      words.selectNodeContents(e);
      const [w, b] = [words.getBoundingClientRect(), e.getBoundingClientRect()];
      return w.left < b.left || w.right > b.right;
    }).map((e) => e.textContent!);
    for (const word of [...document.querySelectorAll('.glass :is(.g-w, .g-end)')].filter(seen)) {
      const [w, b] = [word.getBoundingClientRect(), word.closest('.g-c')!.getBoundingClientRect()];
      if (w.left < b.left || w.right > b.right) spilled.push(word.textContent!);
    }
    return { overlaps, outside, small, spilled, text: document.getElementById('ui-root')!.innerText, width: W };
  });

/** Words that only somebody with a keyboard understands. */
const KEYS = /Keyboard|\bkeys?\b|\bSpace\b|\bEnter\b|\bEsc\b|\bTab\b|\bShift\b|\bF\d\b|Page Up/i;

/** Fingers as the browser gets them from a screen: each with its own place, together or apart. */
class Fingers {
  private constructor(
    private readonly page: Page,
    private readonly cdp: CDPSession,
  ) {}
  private readonly on = new Map<number, { x: number; y: number }>();
  static async of(page: Page): Promise<Fingers> {
    return new Fingers(page, await page.context().newCDPSession(page));
  }
  private send(type: 'touchStart' | 'touchMove' | 'touchEnd'): Promise<unknown> {
    return this.cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [...this.on].map(([id, p]) => ({ id, ...p })) });
  }
  /** The middle of a control where it is drawn. */
  async at(slot: string): Promise<{ x: number; y: number }> {
    const box = await this.page.locator(`.glass [data-slot="${slot}"]`).boundingBox();
    if (!box) throw new Error(`there is no ${slot} on the glass`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }
  isDown = (id: number): boolean => this.on.has(id);
  async down(id: number, p: { x: number; y: number }): Promise<void> {
    this.on.set(id, { ...p });
    await this.send('touchStart');
  }
  async to(id: number, p: { x: number; y: number }, steps = 1): Promise<void> {
    const from = this.on.get(id)!;
    for (let i = 1; i <= steps; i++) {
      this.on.set(id, { x: from.x + ((p.x - from.x) * i) / steps, y: from.y + ((p.y - from.y) * i) / steps });
      await this.send('touchMove');
    }
  }
  async up(id: number): Promise<void> {
    if (this.on.delete(id)) await this.send('touchEnd');
  }
  async tap(id: number, p: { x: number; y: number }, ms = 70): Promise<void> {
    await this.down(id, p);
    await this.page.waitForTimeout(ms);
    await this.up(id);
  }
}

/** The page with nothing on it but what touchPage.ts draws, at the player's size of text. */
async function emptyPage(page: Page, percent = 100): Promise<void> {
  await page.goto(appUrl('/probe.html'));
  await page.evaluate((size) => {
    document.head.insertAdjacentHTML('beforeend', '<meta name="viewport" content="width=device-width, initial-scale=1">');
    document.documentElement.style.fontSize = `${size}%`;
    document.body.id = 'ui-root';
  }, percent);
}

test.describe('on the screens people hold', () => {
  for (const screen of SCREENS)
    test(`nothing lies over anything else at ${screen.name}, and nothing is smaller than a fingertip`, async ({ browser }) => {
      test.setTimeout(300_000);
      const context = await browser.newContext(held(screen));
      const { page, errors } = await openFlight(context, '/?scenario=fleet-azimuth-pathfinder');
      const fingers = await Fingers.of(page);
      await page.locator('.glass [data-slot="stick"]').waitFor({ state: 'visible' });
      const check = async (what: string): Promise<void> => {
        await page.waitForTimeout(400);
        await saveScreenshot(page, 'touch', `${screen.name}-${what}`);
        const found = await look(page);
        expect(found.width, 'the page is laid out at the size of the glass').toBe(screen.width);
        expect({ what, overlaps: found.overlaps, outside: found.outside, small: found.small, spilled: found.spilled }).toEqual({ what, overlaps: [], outside: [], small: [], spilled: [] });
        expect(found.text, what).not.toMatch(KEYS);
      };
      await check('pad');
      // (By then the first note is gone, and the card stands alone.)
      await page.locator('.toast').first().waitFor({ state: 'detached', timeout: 20_000 });
      await check('card');
      const named = page.locator('[data-testid="guide"] .gkeys');
      const [card, control] = [await page.getByTestId('guide').boundingBox(), await named.boundingBox()];
      expect(control!.y + control!.height, 'the card shows the control it names').toBeLessThanOrEqual(card!.y + card!.height);
      await fingers.tap(1, await fingers.at('strip'));
      await check('sheet');
      await fingers.tap(1, await fingers.at('strip'));
      const textAt = (percent: number) => page.evaluate((size) => {
        document.documentElement.style.fontSize = `${size}%`;
        window.dispatchEvent(new Event('resize'));
      }, percent);
      await textAt(200);
      await check('card-large');
      await fingers.tap(1, await fingers.at('strip'));
      await check('sheet-large');
      await fingers.tap(1, await fingers.at('strip'));
      await textAt(100);
      await fingers.tap(1, await fingers.at('b'));
      await expect(named, 'the card leads out of Slide').toHaveText('TapSlide');
      await check('slide');
      await fingers.tap(1, await fingers.at('b'));
      await fingers.tap(1, await fingers.at('map'));
      await page.waitForFunction(() => window.__app!.frames() > 0);
      await check('map');
      await fingers.tap(1, await fingers.at('map'));
      expect(await errors()).toEqual([]);
      // One's own body, on foot and afloat.
      for (const mode of ['foot', 'float']) {
        await emptyPage(page);
        await page.evaluate(async (m) => {
          const module = (await import(/* @vite-ignore */ `${location.origin}/tests/browser/touchPage.ts`)) as { mount: typeof mount };
          await module.mount('body', m);
        }, mode);
        await check(`body-${mode}`);
      }
      await context.close();
    });
});

// (734 x 343: a phone held across in a browser that keeps its bars.)
for (const screen of [...SCREENS, { name: '734x343', width: 734, height: 343, scale: 2 }])
  for (const percent of [100, 200])
    test(`every word of what to do now can be read at ${screen.name} with text at ${percent} %`, async ({ browser }) => {
      const context = await browser.newContext(held(screen));
      const page = await context.newPage();
      const cards: CardName[] = ['guide', 'guide-long', 'guide-mode', 'dock', 'dock-mode', 'dock-offer'];
      for (const card of cards) {
        await emptyPage(page, percent);
        const { hidden, text, twice } = await page.evaluate(async (name) => {
          const module = (await import(/* @vite-ignore */ `${location.origin}/tests/browser/touchPage.ts`)) as { mountCard: typeof mountCard };
          return module.mountCard(name);
        }, card);
        await saveScreenshot(page, 'touch', `${screen.name}-${card}-${percent}`);
        const { overlaps, outside, small, spilled } = await look(page);
        expect({ card, hidden, overlaps, outside, small, spilled }).toEqual({ card, hidden: [], overlaps: [], outside: [], small: [], spilled: [] });
        expect(twice, `${card}: what its button does is on the glass already`).toEqual([]);
        if (percent > 100) expect(text, `${card}: larger than for somebody who asked for nothing`).toBeGreaterThan(1);
      }
      await context.close();
    });

test('two fingers fly from the pad to orbit, doing nothing but what the card says', async ({ browser }) => {
  test.setTimeout(25 * 60_000);
  const context = await browser.newContext(held(SCREENS[1]));
  const { page, errors } = await openFlight(context, '/?scenario=fleet-azimuth-pathfinder');
  const fingers = await Fingers.of(page);
  await page.locator('.glass [data-slot="stick"]').waitFor({ state: 'visible' });
  const reader = new ThumbReader({
    card: () => page.evaluate(() => {
      const keys = document.querySelector<HTMLElement>('[data-testid="guide"] .gkeys');
      return !keys || keys.hidden ? '' : [...keys.childNodes].map((n) => n.textContent!.trim()).filter(Boolean).join(' ');
    }),
    at: (slot) => fingers.at(slot),
    choice: async (word) => {
      const box = (await page.locator('.glass .g-pick', { hasText: new RegExp(`^${word}$`) }).boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    },
    press: async (word) => {
      const box = (await page.locator('.ph-act', { hasText: new RegExp(`^${word}$`) }).boundingBox())!;
      await fingers.tap(3, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    },
    down: (id, p) => fingers.down(id, p),
    to: (id, p) => fingers.to(id, p),
    up: (id) => fingers.up(id),
    wait: (ms) => page.waitForTimeout(ms),
  });
  const now = () => page.evaluate(() => {
    const s = window.__test!.state()!;
    return { ut: s.simUt, periapsis: s.readouts.periapsisAltitude, altitude: s.readouts.altitudeAsl, failed: s.mission.failed };
  });
  const start = await now();
  let s = start;
  const pictures = [20, 60, 150, 300, 450];
  while (s.ut - start.ut < 1200 && s.periapsis < 120e3 && !s.failed) {
    await reader.step(s.ut - start.ut);
    await page.waitForTimeout(25);
    s = await now();
    if (s.ut - start.ut > (pictures[0] ?? Infinity)) {
      await saveScreenshot(page, 'touch', `ascent-${pictures.shift()}s`);
      const found = await look(page);
      expect({ at: s.ut - start.ut, overlaps: found.overlaps, outside: found.outside }).toEqual({ at: s.ut - start.ut, overlaps: [], outside: [] });
      expect(found.text).not.toMatch(KEYS);
    }
  }
  await saveScreenshot(page, 'touch', 'orbit');
  expect(s.periapsis, `at ${Math.round(s.altitude / 1000)} km after ${Math.round(s.ut - start.ut)} s: ${reader.story.join(' | ')}`).toBeGreaterThan(120e3);
  expect(await errors()).toEqual([]);
  await context.close();
});
