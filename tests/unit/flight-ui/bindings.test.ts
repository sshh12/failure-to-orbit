/** The card of the keys: what it says is what the keys do, at whatever the player sits. */
import { beforeAll, describe, expect, it } from 'vitest';
import { createHandPlaces } from '@/app/handPlace';
import type { DefLibrary } from '@/core/contracts/defs';
import { SAS_MODES, type SasMode } from '@/core/contracts/controls';
import { ACTIONS, AXES, HOLDS, keyHelpEntries, keyNames, type ControlNames, type KeyHelpEntry, type PageAction } from '@/input';
import { joinScheme, type Scheme } from '@/input/schemes';
import { keyHelpLineShown } from '@/ui/model';
import { loadLibrary } from '../session/fixtures';

let defs: DefLibrary;
let craft: Scheme;
let names: ControlNames;
beforeAll(async () => {
  defs = await loadLibrary();
  craft = createHandPlaces(defs).craft;
  names = keyNames(craft);
});
const line = (lines: readonly KeyHelpEntry[], text: string): readonly string[] | undefined => lines.find((l) => l.text === text)?.keys;

describe('the keys of a ship', () => {
  it('there is one for everything the page can do, and for both ways of every push', () => {
    const all: PageAction[] = [...Object.values(ACTIONS), ...HOLDS.map((h): PageAction => `sas:${h}`)];
    for (const action of all) expect(names.key(action), action).not.toBeNull();
    for (const axis of ['throttle', ...AXES.map(([, a]) => a)] as const) for (const way of [1, -1] as const) expect(names.axis(axis, way), `${axis} ${way}`).not.toBeNull();
  });

  it('no key does two things, and none is one the browser keeps', () => {
    for (const mode of craft.modes) {
      const codes = [...mode.acts.flatMap((a) => (a.ring.length > 0 ? a.ring.map(([code]) => code) : a.key ? [a.key] : [])), ...mode.binds.flatMap((b) => b.keys.map(([code]) => code))];
      expect(codes.filter((c, i) => codes.indexOf(c) !== i)).toEqual([]);
      expect(codes.filter((c) => /^(Control|Alt|Meta)/.test(c))).toEqual([]);
    }
  });
});

describe('the card', () => {
  it('says what the keys do, each thing once', () => {
    const lines = keyHelpEntries(craft, { menu: true });
    expect(line(lines, 'Throttle down')).toEqual(['Z']);
    expect(line(lines, 'Full throttle')).toEqual(['C']);
    expect(line(lines, 'Hold Prograde')).toEqual(['2']);
    expect(line(lines, 'Next view')).toEqual(['V']);
    expect(line(lines, 'Flight menu')).toEqual(['Esc']);
    expect(new Set(lines.map((l) => l.text)).size).toBe(lines.length);
  });

  it('calls the menu\'s key a pause where there is no menu', () => {
    const lines = keyHelpEntries(craft, { menu: false });
    expect([line(lines, 'Pause'), line(lines, 'Flight menu')]).toEqual([['Esc'], undefined]);
  });

  it('has a hold against a target while there is one to hold against', () => {
    const shown = (modes: readonly SasMode[]): readonly KeyHelpEntry[] => keyHelpEntries(craft, { menu: true }).filter((e) => keyHelpLineShown(e, modes));
    expect(line(shown(SAS_MODES), 'Hold Target')).toBeUndefined();
    expect(line(shown([...SAS_MODES, 'target']), 'Hold Target')).toEqual([';']);
    expect(line(shown([...SAS_MODES, 'target']), 'Hold Port alignment')).toBeUndefined();
  });

  it('calls everything by words, wherever the player is', () => {
    for (const [id, scheme] of Object.entries(defs.schemes!)) for (const { text } of keyHelpEntries(joinScheme(scheme, defs.schemes!['common']!), { menu: true })) expect(text, id).toMatch(/^[A-Z][^.]*$/);
  });

  it('on foot speaks of walking and not of a throttle', () => {
    const body = joinScheme(defs.schemes!['body']!, defs.schemes!['common']!);
    const lines = keyHelpEntries(body, { menu: true });
    expect(line(lines, 'Forward')).toEqual(['W']);
    expect(lines.some((l) => /throttle|stage/i.test(l.text))).toBe(false);
  });
});
