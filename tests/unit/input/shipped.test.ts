/** The seats the game ships with: what their files say a key, a button of the pad or a place on the glass does is what it does. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { INPUT_DEVICES, numberedProfiles, type InputDevice } from '@/core/defs/controls';
import { placeSlot, type TouchSlot } from '@/core/defs/controlsSlots';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { CONDITIONS } from '@/input/hands';
import { glassOf, joinScheme, padParts, type BoundAct, type Scheme, type SchemeMode } from '@/input/schemes';
import { hasControlIcon } from '@/ui/touch/icons';
import { GLASS, Player } from './player';

const BUTTONS = ['south', 'east', 'west', 'north', 'leftBumper', 'rightBumper', 'leftTrigger', 'rightTrigger', 'select', 'start', 'leftStickClick', 'rightStickClick', 'dpadUp', 'dpadDown', 'dpadLeft', 'dpadRight'];
const AXES = ['leftX', 'leftY', 'rightX', 'rightY'];

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

/** Every seat, one's own body and the watcher's camera, in each of their modes. */
const places = (): { profile: ReturnType<typeof numberedProfiles>[number] | null; scheme: Scheme; mode: SchemeMode }[] =>
  [...numberedProfiles(defs), null].flatMap((profile) => {
    const scheme = joinScheme(defs.schemes![profile?.scheme ?? 'observer']!, defs.schemes!['common']!);
    return scheme.modes.map((mode) => ({ profile, scheme, mode }));
  });

const at = (slot: string): ReturnType<typeof placeSlot> => placeSlot(slot as TouchSlot, { ...GLASS, left: 59, right: 59, top: 0, bottom: 21 });

/** Somebody who has sat there for a while. */
function seated({ profile, scheme, mode }: ReturnType<typeof places>[number], device: InputDevice): Player {
  const p = new Player(device);
  p.person = { mode: mode.while ? (mode.while[0] as 'stand') : 'stand', pitch: 0 };
  p.place = { number: 1, profile, scheme, values: (profile?.channels ?? []).map(() => 0), drivers: [], level: profile?.assist?.default ?? '', atRest: false, has: new Set(CONDITIONS) };
  p.wait(0);
  p.hands.setMode(mode.id);
  p.wait(1.1);
  expect(p.frame.mode).toBe(mode.id);
  p.touch.layout(
    GLASS.width,
    GLASS.height,
    glassOf(mode, p.place.has).map((c) => {
      const s = at(c.slot);
      return { slot: c.slot, kind: c.kind, x: s.x, y: s.y, w: s.touch.w, h: s.touch.h, round: s.touch.round, sectors: c.sectors.length };
    }),
  );
  return p;
}

/** Does it once, as a person would; false when the device has no control of its own for it (a list has it, or the end of a lever). */
function press(p: Player, a: BoundAct, device: InputDevice): boolean {
  const seconds = a.on === 'hold' || (device === 'pad' && a.padHeld) ? 0.8 : 0.1;
  if (device === 'keys') {
    if (!a.key) return false;
    p.keyDown(a.key).wait(seconds).keyUp(a.key).wait(0.1);
  } else if (device === 'pad') {
    if (!a.pad) return false;
    p.hold([], BUTTONS.indexOf(a.pad)).wait(seconds).hold([]).wait(0.1);
  } else {
    if (!a.touch || a.touch === 'sheet' || a.touch.includes('.')) return false;
    p.finger(1, at(a.touch)).wait(seconds / 2);
    if (a.ring.length > 0) p.drag(1, 0, 60);
    p.wait(seconds / 2).lift(1).wait(0.1);
  }
  return true;
}

describe('every seat of the game', () => {
  it.each(INPUT_DEVICES)('each act does itself, once, and nothing else (%s)', (device) => {
    const wrong: string[] = [];
    let pressed = 0;
    for (const place of places()) {
      for (const a of place.mode.acts) {
        const p = seated(place, device);
        if (!press(p, a, device)) continue;
        pressed++;
        const set = /^set:(.+)=(.+)$/.exec(a.act);
        const did = [...p.acts.map((x) => x.split(' ')[0]), ...p.page].join(', ');
        const meant = set ? '' : a.act.replace(/^ring:/, '');
        if (did !== meant || (set && Math.abs(p.value(set[1]!) - Number(set[2])) > 0.01)) wrong.push(`${place.scheme.id} ${place.mode.id}: ${a.act} did "${did}"`);
      }
    }
    expect(wrong).toEqual([]);
    expect(pressed).toBeGreaterThan(50);
  });

  it.each(INPUT_DEVICES)('each channel moves when its control is pushed (%s)', (device) => {
    const still: string[] = [];
    let pushed = 0;
    for (const place of places()) {
      for (const b of place.mode.binds) {
        const p = seated(place, device);
        const value = (): number => (b.channel.startsWith('view.') ? p.frame.view[b.channel.slice(5)]! : p.value(b.channel));
        const before = value();
        if (device === 'keys') {
          if (b.look) {
            p.mouse.capture(true);
            p.mouse.move(400, 200, 40, -40, false);
          } else if (b.keys.length > 0) p.keyDown(b.keys[0]![0]);
          else continue;
        } else if (device === 'pad') {
          if (!b.pad) continue;
          const part = padParts(b.pad).at(-1)!;
          if (AXES.includes(part)) p.hold(AXES.map((x) => (x === part ? 1 : 0)));
          else p.hold([], BUTTONS.indexOf(part));
        } else {
          const t = b.touch[0];
          if (!t) continue;
          const from = t.slot === 'look' ? { x: 450, y: 180 } : at(t.slot);
          if (t.part === 'twist') p.finger(1, { x: from.x, y: from.y - 40 }).drag(1, 35, -20);
          else {
            p.finger(1, from).wait(1 / 60);
            // Along the control's own way, so that no other channel of it is meant.
            const [right, up] = t.part === 'y' ? [0, 50] : t.part === null && t.slot === 'lever' ? [0, 60] : t.part === 'held' || (t.part === null && t.slot !== 'rudder') ? [0, 0] : [50, 0];
            p.drag(1, right, up);
          }
        }
        p.wait(0.5);
        pushed++;
        if (value() === before) still.push(`${place.scheme.id} ${place.mode.id}: ${b.channel}`);
      }
    }
    expect(still).toEqual([]);
    expect(pushed).toBeGreaterThan(20);
  });

  it('shows a picture of its own on every button that names one', () => {
    const plain = places().flatMap(({ scheme, mode }) => mode.acts.filter((a) => a.icon && !hasControlIcon(a.icon)).map((a) => `${scheme.id}: ${a.icon}`));
    expect([...new Set(plain)]).toEqual([]);
  });
});
