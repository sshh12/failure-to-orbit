/** What a press does to things that change while somebody presses them: the guard over a flight, and the pilots' list. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFriendsHud, noSecondTap, type FriendsHudOptions, type FriendsView } from '@/ui';
import { el, hudButton, INTERACTIVE_ATTR } from '@/ui/hud/dom';
import { openPage, type Box, type HeadlessPage } from '../../support/headlessPage';

let page: HeadlessPage;
beforeEach(() => {
  page = openPage('');
});
afterEach(() => page.close());

/** What lies where the presses of this test go. */
let there: Element | null = null;
/** `beside`: what lies now where the last one went, if that was a little beside. */
async function press({ tremble = 0, beside = there }: { tremble?: number; beside?: Element | null } = {}): Promise<void> {
  Object.assign(document, { elementFromPoint: () => beside });
  const at = { clientX: 300, clientY: 300, pointerType: 'mouse', pointerId: 1, buttons: 1, detail: 1, timeStamp: page.now() };
  page.send(there as unknown as Box, 'pointerdown', at);
  await page.frames(2);
  if (tremble > 0) page.send(there as unknown as Box, 'pointermove', { ...at, clientX: 300 + tremble });
  await page.frames(2);
  page.send(there as unknown as Box, 'pointerup', { ...at, buttons: 0 });
  page.send(there as unknown as Box, 'click', { ...at, buttons: 0 });
  await page.frames(8);
}
const shows = (e: HTMLElement): HTMLElement => {
  page.uiRoot.replaceChildren(e as unknown as Box);
  return (there = e);
};

const nothing = (): void => undefined;
const options = (o: Partial<FriendsHudOptions>): FriendsHudOptions => ({ keys: { list: null, accept: null, address: null }, timeRules: [], onList: nothing, onTarget: nothing, onMeet: nothing, onHome: nothing, onInviteLink: nothing, onCrews: nothing, onAnswer: nothing, onPhrase: nothing, onPhraseTo: nothing, onClearTarget: nothing, onPorts: nothing, ...o });

describe('two presses at once', () => {
  beforeEach(() => void noSecondTap([page.uiRoot as unknown as HTMLElement]));

  it('go through the values of a setting, whose line is written anew each time', async () => {
    let value = 0;
    const line = (): void => {
      const b = shows(el('button', '', [`Size ${value}`], { 'data-focus': 'set-scale' }));
      b.addEventListener('click', () => {
        value++;
        line();
      });
    };
    line();
    for (let i = 0; i < 4; i++) await press();
    expect(value).toBe(4);
  });

  it('are heard when the first one missed the button, on a panel that is written anew all the time', async () => {
    let heard = 0;
    const words = (metres: number): HTMLElement => el('p', '', [`${metres} m`]);
    const button = hudButton(['Target'], '', '', () => heard++);
    const panel = shows(el('div', 'panel', [words(60), button], { [INTERACTIVE_ATTR]: '' }));
    there = panel.firstElementChild;
    await press();
    panel.replaceChildren(words(61), button);
    there = button;
    await press({ beside: panel.firstElementChild });
    expect(heard).toBe(1);
  });

  it('press nothing that the first one has uncovered, however the mouse trembles', async () => {
    const seen: string[] = [];
    const under = el('div', '', []);
    for (const type of ['pointerdown', 'pointermove', 'click']) window.addEventListener(type, (e) => e.target === under && seen.push(type));
    const close = shows(hudButton(['Close'], '', '', () => shows(under)));
    expect(there).toBe(close);
    await press();
    await press({ tremble: 2 });
    expect(seen).toEqual([]);
    // A little later it is meant.
    await page.frames(40);
    await press();
    expect(seen).toEqual(['pointerdown', 'click']);
  });
});

describe('the list of pilots', () => {
  it('leaves a button under the finger until it has been heard, while the ships move on', async () => {
    const aimed: string[] = [];
    const hud = createFriendsHud(options({ onTarget: (id) => aimed.push(id) }));
    const root = shows(el('div', 'hud', [...hud.over]));
    const at = (metres: number): FriendsView => ({ time: null, online: 1, list: { rows: [{ id: 'mira', callsign: 'MIRA', when: 'now', tone: 'now', what: `Curlew 7 · ${metres} m`, flies: true, targeted: false, meet: null, invited: false }], empty: '', link: null }, prompt: null, phrases: null, feed: [], target: null });
    const button = (): Element => [...root.querySelectorAll('.fr-row button')].find((b) => b.textContent === 'Target')!;
    hud.show(at(60));
    const pressed = button();
    page.send(pressed as unknown as Box, 'pointerdown', {});
    hud.show(at(61));
    page.send(pressed as unknown as Box, 'pointerup', {});
    // (A finger's click comes a frame or two after it has lifted.)
    await page.frames(2);
    hud.show(at(62));
    expect(button()).toBe(pressed);
    page.send(pressed as unknown as Box, 'click', {});
    expect(aimed).toEqual(['mira']);
    hud.show(at(63));
    expect(root.querySelector('.fr-row')!.textContent).toContain('63 m');
  });
});

describe('a question', () => {
  it('that comes in the place of another is not answered by the tap at that one', async () => {
    const said: [string, boolean][] = [];
    const hud = createFriendsHud(options({ onAnswer: (id, yes) => said.push([id, yes]) }));
    shows(el('div', 'hud', [hud.centre]));
    const yes = hud.centre.querySelector<HTMLElement>('.fr-yes')!;
    const asks = (id: string | null): void => hud.show({ time: null, online: 1, list: null, prompt: id === null ? null : { id, text: `${id} asks`, yes: 'Join them' }, phrases: null, feed: [], target: null });
    asks('mira');
    page.send(yes as unknown as Box, 'click', {});
    asks(null);
    await page.frames(6);
    asks('bo');
    page.send(yes as unknown as Box, 'click', {});
    expect(said).toEqual([['mira', true]]);
    await page.frames(60);
    page.send(yes as unknown as Box, 'click', {});
    expect(said[1]).toEqual(['bo', true]);
  });
});
