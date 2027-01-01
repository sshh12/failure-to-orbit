/** The crews' panel and the card of an invitation, as a player reads them and presses what is there. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCrewDesk, type CrewDesk } from '@/app/crews';
import type { CommandResult } from '@/core/contracts/controls';
import type { LinkState, RosterEntry } from '@/core/contracts/net';
import type { CrewAsk, CrewsState } from '@/core/contracts/session';
import { MutableStore } from '@/client/link/stores';
import { createInputSystem } from '@/input';
import { joinScheme } from '@/input/schemes';
import { panelSize } from '@/ui/crew/size';
import { openPage, type Box, type HeadlessPage } from '../../support/headlessPage';
import { COMMON } from '../input/player';

const NAMES = new Map([['a1', 'ANN'], ['b2', 'BOB'], ['c3', 'CID']]);
const DEFS = { bodies: { luna: { name: 'the Moon' } }, sites: {} };

const pilot = (accountId: string, place: RosterEntry['place'] = 'menu'): RosterEntry => ({ accountId, callsign: NAMES.get(accountId)!, place, bodyId: place === 'menu' ? null : 'luna', siteId: null }) as unknown as RosterEntry;
const diggers = (members: Record<string, 'lead' | 'member'>, invited: Record<string, number> = {}) => ({ format: 1, id: 'crew-1', name: 'The Diggers', members, invited }) as unknown as CrewsState['mine'][number];

let page: HeadlessPage;
let desk: CrewDesk;
let crews: MutableStore<CrewsState | null>;
let roster: MutableStore<readonly RosterEntry[]>;
let link: MutableStore<LinkState>;
let asked: CrewAsk[];
let answer: (a: CommandResult) => void;
let callsign: string | null;

beforeEach(() => {
  page = openPage();
  crews = new MutableStore<CrewsState | null>(null);
  roster = new MutableStore<readonly RosterEntry[]>([]);
  link = new MutableStore({ state: 'online' } as LinkState);
  asked = [];
  callsign = 'BOB';
  desk = createCrewDesk({
    host: page.uiRoot as unknown as HTMLElement,
    stores: { crews, roster, link },
    universe: { crew: (ask) => (asked.push(ask), new Promise<CommandResult>((done) => (answer = done))) },
    defs: DEFS,
    callsign: () => callsign,
  });
  desk.update('menu');
});
afterEach(() => {
  desk.dispose();
  page.close();
});

function says(me: string, mine: CrewsState['mine'], invited: CrewsState['invited'] = []): void {
  crews.set({ me, mine, invited, names: NAMES });
  desk.update('menu');
}
const all = (): Box[] => page.uiRoot.querySelectorAll('button');
const shown = (e: Box): boolean => {
  for (let at: Box | null = e; at; at = at.parentNode) if (at.hidden) return false;
  return true;
};
const reads = (testid: string): string => {
  return page.uiRoot.querySelectorAll(`[data-testid="${testid}"]`).find(shown)?.written() ?? '';
};
/** A button that can be seen, by what is written on it. */
const button = (text: string, within = ''): Box | undefined => all().find((b) => shown(b) && b.written() === text && (within === '' || b.closest(within) !== null));
const press = (text: string, within = ''): void => {
  const b = button(text, within);
  if (!b) throw new Error(`nothing says "${text}": ${all().filter(shown).map((x) => x.written()).join(', ')}`);
  b.click();
};
const field = (label: string): Box => page.uiRoot.querySelectorAll('input').find((e) => e.getAttribute('aria-label') === label)!;
const told = async (a: CommandResult): Promise<void> => {
  answer(a);
  await vi.waitFor(() => expect(button('Close')).toBeDefined());
  await page.frames(1);
};

it('somebody without a crew reads what one is for, and makes one by its name', async () => {
  says('b2', []);
  desk.open();
  expect(reads('crew-panel')).toContain('fly each other\'s ships');
  press('New crew');
  expect(asked).toEqual([]);
  field('Name of a new crew').value = '  The\tDiggers ';
  press('New crew');
  expect(asked).toEqual([{ crew: null, name: 'The Diggers' }]);
  // Pressed again before the answer it asks for no second one.
  press('New crew');
  expect(asked).toHaveLength(1);
  await told({ ok: true });
  says('b2', [diggers({ b2: 'lead' })]);
  expect(reads('crew-panel')).toMatch(/The Diggers.*BOB.*leads.*you/);
  expect(field('Name of a new crew').value).toBe('');
});

it('the lead asks somebody in by their callsign or by one press, and reads who is asked and where the others are', async () => {
  says('a1', [diggers({ a1: 'lead', c3: 'member' })]);
  roster.set([pilot('b2'), pilot('c3', 'orbit')]);
  desk.update('menu');
  desk.open();
  expect(reads('crew-panel')).toContain('CID in orbit around the Moon');
  press('Invite BOB');
  expect(asked).toEqual([{ crew: 'crew-1', invite: 'b2' }]);
  await told({ ok: true });
  says('a1', [diggers({ a1: 'lead', c3: 'member' }, { b2: 1 })]);
  expect(reads('crew-panel')).toContain('BOB asked, no answer yet');
  expect(button('Invite BOB')).toBeUndefined();

  field('Callsign').value = 'dora';
  press('Invite');
  expect(asked[1]).toMatchObject({ crew: 'crew-1' });
  expect(asked[1]!.invite!.toUpperCase()).toBe('DORA');
  await told({ ok: false, reason: 'Nobody here is called that' });
  expect(reads('crew-said')).toBe('Nobody here is called that');
  // What was typed is still there, to be mended.
  expect(field('Callsign').value).toBe('dora');
  // The wire takes no callsign with a space: it is not sent.
  field('Callsign').value = 'two words';
  press('Invite');
  await page.frames(1);
  expect(asked).toHaveLength(2);
  expect(reads('crew-panel')).toContain('Nobody here is called that');
});

it('putting somebody out and leaving are asked twice', async () => {
  says('a1', [diggers({ a1: 'lead', c3: 'member' })]);
  desk.open();
  press('Remove');
  // (Whoever taps twice at once has read no question.)
  press('Really remove?');
  expect(asked).toEqual([]);
  await page.frames(60);
  press('Really remove?');
  expect(asked).toEqual([{ crew: 'crew-1', remove: 'c3' }]);
  await told({ ok: true });
  press('Leave');
  await page.frames(60);
  press('Really leave?');
  expect(asked[1]).toEqual({ crew: 'crew-1', remove: 'a1' });
});

it('who does not lead reads who does, and has nothing to press but Leave', () => {
  says('b2', [diggers({ a1: 'lead', b2: 'member' })]);
  roster.set([pilot('c3')]);
  desk.update('menu');
  desk.open();
  expect(reads('crew-panel')).toContain('ANN says who is in it.');
  expect(button('Leave')).toBeDefined();
  for (const text of ['Invite', 'Invite CID', 'Remove', 'Make lead']) expect(button(text)).toBeUndefined();
});

it('an invitation is a card in the menu, and is answered there', async () => {
  says('b2', [], [{ crew: 'crew-1', name: 'The Diggers', by: 'a1', untilUpMs: 1 }]);
  expect(reads('crew-card')).toContain('ANN asks you into the crew The Diggers');
  press('Join', '.crew-card');
  expect(asked).toEqual([{ crew: 'crew-1', answer: true }]);
  answer({ ok: false, reason: 'The Diggers is full' });
  await vi.waitFor(() => expect(reads('crew-card')).toContain('The Diggers is full'));
  press('No', '.crew-card');
  expect(asked[1]).toEqual({ crew: 'crew-1', answer: false });
  says('b2', []);
  expect(reads('crew-card')).toBe('');
  // In a flight it stands with what else is asked of the pilot (the pilot list's card), not over the instruments.
  says('b2', [], [{ crew: 'crew-1', name: 'The Diggers', by: 'a1', untilUpMs: 1 }]);
  desk.update('flight');
  expect(reads('crew-card')).toBe('');
  expect(desk.invitation).toMatchObject({ crew: 'crew-1' });
});

it('a double tap at one invitation is no answer to the next one, which has come in its place', async () => {
  const [one, other] = ['crew-1', 'crew-2'].map((crew) => ({ crew, name: crew, by: 'a1', untilUpMs: 1 }));
  says('b2', [], [one!, other!]);
  press('Join', '.crew-card');
  answer({ ok: true });
  await page.frames(5);
  says('b2', [], [other!]);
  press('Join', '.crew-card');
  expect(asked).toEqual([{ crew: 'crew-1', answer: true }]);
  await page.frames(60);
  press('No', '.crew-card');
  expect(asked[1]).toEqual({ crew: 'crew-2', answer: false });
});

it('without the universe, or without a callsign, nothing can be asked and it says why', () => {
  says('b2', [diggers({ a1: 'lead', b2: 'member' })]);
  desk.open();
  link.set({ state: 'reconnecting' } as unknown as LinkState);
  desk.update('menu');
  expect(reads('crew-panel')).toContain('The universe cannot be reached now.');
  press('Leave');
  expect(button('Really leave?')).toBeUndefined();
  link.set({ state: 'online' } as LinkState);
  callsign = null;
  desk.update('menu');
  expect(reads('crew-panel')).toContain('Choose a callsign first');
  // The way out is always open.
  press('Close');
  expect(reads('crew-panel')).toBe('');
});

it.each(['offline', 'without a callsign'])('an invitation is answered on its card after the panel was opened and shut %s', (how) => {
  if (how === 'offline') link.set({ state: 'reconnecting' } as unknown as LinkState);
  else callsign = null;
  desk.open();
  press('Close');
  link.set({ state: 'online' } as LinkState);
  callsign = 'BOB';
  says('b2', [], [{ crew: 'crew-1', name: 'The Diggers', by: 'a1', untilUpMs: 1 }]);
  press('Join', '.crew-card');
  expect(asked).toEqual([{ crew: 'crew-1', answer: true }]);
});

it('the wheel scrolls the panel in a flight, and is the game\'s everywhere else', () => {
  const scheme = joinScheme(COMMON, COMMON);
  let t = 0;
  const input = createInputSystem(page.canvas as unknown as HTMLElement, { scheme });
  const nowhere = { place: { number: 1, profile: null, scheme, values: [], drivers: [], level: '', atRest: false, has: new Set<never>() }, person: null };
  says('b2', [diggers({ a1: 'lead', b2: 'member' })]);
  desk.update('flight');
  desk.open();
  const turn = { deltaY: 100 };
  expect(page.send(page.uiRoot.querySelector('.crew-body')!, 'wheel', turn).defaultPrevented).toBe(false);
  expect(input.sample((t += 1 / 60), nowhere).pointer.wheel).toBe(0);
  expect(page.send(page.canvas, 'wheel', turn).defaultPrevented).toBe(true);
  expect(input.sample((t += 1 / 60), nowhere).pointer.wheel).toBe(-1);
  input.dispose();
});

it('Escape shuts the panel and does nothing else', async () => {
  const under = vi.fn();
  window.addEventListener('keydown', under);
  says('b2', []);
  desk.open();
  await page.key('Escape');
  expect(reads('crew-panel')).toBe('');
  expect(under).not.toHaveBeenCalled();
  await page.key('Escape');
  expect(under).toHaveBeenCalled();
});

it('fingers get the panel at one size on every glass, and a phone gets it whole; a desk gets a larger one in a larger window', () => {
  const size = (innerWidth: number, innerHeight: number, byHand: boolean) => panelSize({ innerWidth, innerHeight }, byHand);
  expect(size(390, 844, true)).toEqual({ point: 1, form: 'phone' });
  expect(size(844, 390, true)).toEqual({ point: 1, form: 'phone' });
  expect(size(1366, 1024, true)).toEqual({ point: 1, form: 'desk' });
  expect(size(1920, 1080, false)).toEqual({ point: 1.5, form: 'desk' });
});
