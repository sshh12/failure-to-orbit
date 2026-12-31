/** What a hand can do in every seat and on foot: with keys, with a pad, with two thumbs on a small screen. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Act, ControlProfile, ControlScheme } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import { boundInput, channelRef, channelValue, directionOf, directionSteps, fullSteps, stepsOf, valueOf } from '@/core/controls/bind';
import { INPUT_DEVICES, numberedProfiles, personRulesOf, profileOf, schemeOf, sheetActs, type InputDevice } from '@/core/defs/controls';
import { bindTouches, inMode, placeSlot, thumbControls, type PlacedSlot, type ThumbScreen } from '@/core/defs/controlsSlots';
import { fsDefSource } from '@/core/defs/fsSource';
import { hashLibrary } from '@/core/defs/hash';
import { loadDefs, type DefSource } from '@/core/defs/loader';
import { lawOf } from '@/sim/control/laws';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

const seated = (): { profile: ControlProfile; scheme: ControlScheme }[] => numberedProfiles(defs).map((profile) => ({ profile, scheme: schemeOf(defs, profile.scheme) }));

describe('every seat, with any one device', () => {
  /** What moves a channel on a device, in any mode. */
  const movers = (s: ControlScheme, channel: string, device: InputDevice): string[] =>
    s.bind.filter((b) => b.channel === channel).flatMap((b) =>
      s.modes.flatMap(({ id }): readonly string[] => {
        if (device === 'touch') return bindTouches(b, id);
        if (device === 'pad') return inMode(b.pad, id) ? [inMode(b.pad, id)!] : [];
        return b.look ? ['mouse'] : (inMode(b.keys, id) ?? []).map(([key]) => key);
      }),
    );
  const gives = (a: Act, action: string): boolean => a.act === action || a.act === `ring:${action}` || a.sets?.includes(action) === true;
  /** How an action is come by on a device, in any mode: a control of its own, or a line on the sheet that a control opens. */
  const ways = (s: ControlScheme, action: string, device: InputDevice): string[] => {
    const own = (a: Act, mode: string): string | undefined => (device === 'keys' ? a.key : device === 'pad' ? inMode(a.pad, mode) : inMode(a.touch, mode) === 'sheet' ? undefined : inMode(a.touch, mode));
    return s.modes.flatMap(({ id }) => {
      const direct = s.acts.filter((a) => gives(a, action)).flatMap((a) => own(a, id) ?? []);
      const opener = s.acts.filter((a) => a.act === 'view.sheet').flatMap((a) => own(a, id) ?? []);
      const listed = sheetActs(s, device, id).some((a) => gives(a, action));
      return [...direct, ...(listed ? opener.map((o) => `${o} > ${action}`) : [])];
    });
  };

  it('reaches every channel and every action of every profile by keys, by pad and by touch', () => {
    const missing: string[] = [];
    let asked = 0;
    for (const { profile, scheme } of seated()) {
      const channels = profile.channels.filter((c) => !c.by && c.range !== 'dir').flatMap((c) => c.flags?.map((f) => `${c.id}.${f}`) ?? [c.id]);
      for (const device of INPUT_DEVICES) {
        for (const c of channels) if (++asked && movers(scheme, c, device).length === 0) missing.push(`${profile.id}: ${c} by ${device}`);
        // (A way to follow is a plan's to say: there is no key for it.)
        for (const a of profile.actions) if (a.arg !== 'path' && ++asked && ways(scheme, a.id, device).length === 0) missing.push(`${profile.id}: ${a.id} by ${device}`);
      }
    }
    expect(missing).toEqual([]);
    expect(asked).toBeGreaterThan(200);
  });

  it('finds Use, Auto, the lamp, the target, the menu and the map where they were in the last seat', () => {
    const where = (s: ControlScheme, does: string): unknown[] => s.acts.filter((a) => a.act === does).map((a) => [a.key, a.pad]);
    for (const [does, key, pad] of [['use', 'KeyF', 'west'], ['auto', 'F4', 'dpadUp'], ['view.target', 'KeyB', 'dpadRight'], ['view.menu', 'Escape', 'start'], ['view.map', 'KeyM', 'select'], ['view.next', 'KeyV', 'rightStickClick']] as const) {
      for (const { profile, scheme } of seated()) expect(where(scheme, does), `${does} in ${profile.id}`).toEqual([[key, pad]]);
    }
    for (const { profile, scheme } of seated()) {
      for (const { id: mode } of scheme.modes) {
        const at = Object.fromEntries(thumbControls(scheme, mode).map((c) => [c.slot, c.act?.act]));
        expect([at.use, at.auto, at.menu, at.map], `${profile.id}, ${mode}`).toEqual(['use', 'auto', 'view.menu', 'view.map']);
      }
    }
  });

  it('holds what a profile offers to hold: a law of the simulation knows each of its set-points', () => {
    const known = new Set(['attitude', 'slide', 'hover', 'drive', 'sail', 'flight', 'final'].flatMap((id) => lawOf(id).setPoints));
    for (const { profile } of seated()) {
      if (profile.assist) expect(lawOf(profile.assist.law).id).toBe(profile.assist.law);
      for (const a of profile.actions) if (a.params?.set !== undefined) expect(known, `${profile.id}: ${a.id}`).toContain(a.params.set);
    }
  });
});

describe('two thumbs', () => {
  const screen = (width: number, height: number, left = 0, right = 0, top = 0, bottom = 0): ThumbScreen => ({ width, height, left, right, top, bottom });
  const SCREENS: Readonly<Record<string, ThumbScreen>> = {
    'iPhone SE': screen(667, 375),
    'small Android': screen(800, 360, 32, 24),
    'iPhone 16': screen(852, 393, 59, 59, 0, 21),
    'iPhone 17': screen(874, 402, 62, 62, 20, 20),
    'Pixel 9': screen(923, 412, 40, 24),
    'iPhone Pro Max': screen(956, 440, 62, 62, 0, 21),
    'a browser tab with its bars': screen(734, 340, 12, 12, 0, 21),
    'iPad': screen(1180, 820, 0, 0, 24, 20),
    'iPhone 16 upright': screen(393, 852, 0, 0, 59, 34),
    'small Android upright': screen(360, 800, 0, 0, 32, 24),
    'the smallest': screen(568, 320),
    'the smallest upright': screen(320, 480),
  };
  /** Points between what takes the touch of two controls; under 0 they overlap. */
  const between = (a: PlacedSlot, b: PlacedSlot): number => {
    const half = (p: PlacedSlot): [number, number, number] => (p.touch.round ? [0, 0, p.touch.w / 2] : [p.touch.w / 2, p.touch.h / 2, 0]);
    const [aw, ah, ar] = half(a);
    const [bw, bh, br] = half(b);
    const dx = Math.abs(a.x - b.x) - aw - bw;
    const dy = Math.abs(a.y - b.y) - ah - bh;
    return (dx < 0 && dy < 0 ? Math.max(dx, dy) : Math.hypot(Math.max(0, dx), Math.max(0, dy))) - ar - br;
  };
  const schemes = (): ControlScheme[] => Object.keys(defs.schemes!).filter((id) => id !== 'common').map((id) => schemeOf(defs, id));

  it('never land on two controls at once, nor on one under the notch or off the edge, in any seat on any of the screens', () => {
    const faults: string[] = [];
    for (const [name, on] of Object.entries(SCREENS)) {
      for (const s of schemes()) {
        for (const { id: mode } of s.modes) {
          const placed = thumbControls(s, mode).map((c) => placeSlot(c.slot, on));
          expect(placed.length).toBeGreaterThan(6);
          placed.forEach((a, i) => {
            for (const b of placed.slice(i + 1)) if (between(a, b) < 0) faults.push(`${name}, ${s.id} ${mode}: ${a.slot} and ${b.slot} by ${(-between(a, b)).toFixed(0)} pt`);
            if (a.x - a.w / 2 < on.left || a.x + a.w / 2 > on.width - on.right || a.y - a.h / 2 < on.top || a.y + a.h / 2 > on.height - on.bottom) faults.push(`${name}, ${s.id} ${mode}: ${a.slot} is cut off`);
            if (a.touch.w < 44 || a.touch.h < 44) faults.push(`${name}, ${s.id} ${mode}: ${a.slot} is too small to hit`);
          });
        }
      }
    }
    expect(faults).toEqual([]);
  });
});

describe('a wrong file', () => {
  type File = any;
  let files: Record<string, File>;
  beforeAll(async () => {
    const all = fsDefSource();
    files = { 'bodies/a.json': { id: 'a', name: 'A', parent: null, mu: 1, radius: 1, orbit: null }, 'rules/default.json': { id: 'default', version: 1 } };
    for (const f of await all.list()) if (/^(controls|schemes|gear)\/|^rules\/persons/.test(f)) files[f] = await all.read(f);
  });
  /** The definitions with one file changed, or one more. */
  const load = (file: string, edit: (x: File) => File): Promise<DefLibrary> => {
    const x = structuredClone(files[file]) ?? {};
    const all = { ...files, [file]: edit(x) ?? x };
    const source: DefSource = { list: () => Promise.resolve(Object.keys(all)), read: (f) => Promise.resolve(structuredClone(all[f])) };
    return loadDefs(source);
  };
  const act = (s: File, does: string): File => s.acts.find((a: File) => a.act === does);
  const bind = (s: File, channel: string): File => s.bind.find((b: File) => b.channel === channel);
  const drop = (list: File[], of: File): void => void list.splice(list.indexOf(of), 1);

  const REFUSED: readonly [what: string, file: string, edit: (x: File) => File, says: RegExp][] = [
    // Two things under one finger.
    ['one key for two things', 'schemes/road.json', (s) => void (act(s, 'cruise').key = 'KeyH'), /schemes\/road\.json: mode "drive": the key KeyH is for "horn\.on" and for "cruise"/],
    ['a key that every seat has for something else', 'schemes/ship.json', (s) => void (act(s, 'heading').key = 'KeyM'), /schemes\/ship\.json: mode "steer": the key KeyM is for "heading" and for "view\.map"/],
    ['a pad button that is also half of an axis', 'schemes/aircraft.json', (s) => void (act(s, 'hook').pad = 'leftBumper'), /mode "fly": the pad's leftBumper is for "yaw" and for "hook"/],
    ['a pad stick that already turns the view', 'schemes/aircraft.json', (s) => void (bind(s, 'yaw').pad = 'rightX'), /mode "fly": the pad's rightX is for "looking" and for "yaw"/],
    ['one place for two thumbs, in the one mode where they meet', 'schemes/body.json', (s) => void (act(s, 'lamp').touch.float = 'main'), /schemes\/body\.json: mode "float": the touch main is for "buttons\.stop" and for "lamp"/],
    ['two channels that share a key and not a thumb', 'schemes/aircraft.json', (s) => void (bind(s, 'airbrake').touch = 'd'), /the key Space is for "brake" and for "airbrake"/],
    // Out of reach.
    ['a channel nobody can move', 'schemes/ship.json', (s) => drop(s.bind, bind(s, 'sway')), /schemes\/ship\.json: nothing moves the channel "sway" of the profile "ship"/],
    ['a flag nobody can raise', 'schemes/body.json', (s) => drop(s.bind, bind(s, 'buttons.duck')), /nothing moves the channel "buttons\.duck" of the profile "body"/],
    ['a channel without a thumb', 'schemes/road.json', (s) => void delete bind(s, 'steer').touch, /"steer" has no touch/],
    ['a channel without a pad', 'schemes/road.json', (s) => void delete bind(s, 'steer').pad, /"steer" has nothing on the pad/],
    ['an action nobody can do', 'schemes/rocket.json', (s) => void act(s, 'card:ports').sets.pop(), /nothing does the action "undock" of the profile "rocket"/],
    ['an act without a key', 'schemes/rocket.json', (s) => void delete act(s, 'stage').key, /the act "stage" is not reached by keys/],
    ['a sheet that no pad opens', 'schemes/common.json', (s) => void delete act(s, 'view.sheet').pad, /the act ".+" is not reached by pad: it has no control there, and none opens the sheet/],
    ['somebody swimming without controls', 'schemes/body.json', (s) => void s.modes[1].while.pop(), /schemes\/body\.json: no mode is for a person in swim/],
    // Names of nothing.
    ['a misspelt key', 'schemes/road.json', (s) => void (act(s, 'use').key = 'KeyFF'), /"acts\[0\] \(use\)\.key" must be the KeyboardEvent\.code of a key.+got "KeyFF"/],
    ['a key that closes the page', 'schemes/road.json', (s) => void (act(s, 'use').key = 'ControlLeft'), /\.key" must be .+got "ControlLeft"/],
    ['a place no thumb knows', 'schemes/road.json', (s) => void (act(s, 'cruise').touch = 'edge9'), /"cruise" is at "edge9", which is no place for a thumb \(/],
    ['a part the control does not have', 'schemes/ship.json', (s) => void (act(s, 'set:rudder=0').touch = 'rudder.top'), /"set:rudder=0" is at "rudder\.top": the slider there has itself, \.centre/],
    ['an action the profile does not have', 'schemes/road.json', (s) => void (act(s, 'park').act = 'hook'), /the act "hook" is no action and no word of the page \(the profile "road" has use, assist, cruise, follow, lights, park\)/],
    ['a channel the profile does not have', 'schemes/road.json', (s) => void (bind(s, 'steer').channel = 'rudder'), /it binds "rudder", which is no channel or flag a hand moves/],
    ['a switch moved by a hand', 'schemes/road.json', (s) => void (bind(s, 'steer').channel = 'park'), /it binds "park", which is no channel or flag a hand moves/],
    ['a lever set beyond its end', 'schemes/rocket.json', (s) => void (act(s, 'set:throttle=1').act = 'set:throttle=2'), /the act "set:throttle=2" must set a lever of the profile to a value in its range/],
    ['a mode of another scheme', 'schemes/rocket.json', (s) => void (bind(s, 'pitch').touch = { foot: 'stick.y' }), /"bind\[0\] \(pitch\)\.touch\.foot" is for a mode the scheme does not have \(turn, slide\)/],
    ['a misspelt field', 'schemes/ship.json', (s) => void (bind(s, 'rudder').padrate = 1), /"bind\[0\] \(rudder\)\.padrate" is no field of it/],
    ['a mode nobody can turn to', 'schemes/rocket.json', (s) => drop(s.acts, act(s, 'mode.next')), /the act "mode\.next" goes round the modes/],
    // Nothing to read or to move.
    ['a word too long for its button', 'schemes/road.json', (s) => void (act(s, 'cruise').label = 'Cruising'), /\.label" must be a word of at most 7 letters, got "Cruising"/],
    ['a control without a word', 'schemes/road.json', (s) => drop(s.surfaces, s.surfaces.find((x: File) => x.slot === 'main')), /mode "drive": the control in "main" has no word/],
    ['a button that does nothing', 'schemes/road.json', (s) => void s.surfaces.push({ slot: 'd', kind: 'button', label: 'Dud' }), /the button "Dud" in "d" does nothing/],
    ['a lever its keys cannot move', 'schemes/ship.json', (s) => void delete bind(s, 'bells').detents, /"bells" stays where it is left, so its keys need a "rate" or "detents"/],
    // Profiles.
    ['a switch that samples would turn back', 'controls/road.json', (p) => void delete p.channels.find((c: File) => c.id === 'lights').by, /controls\/road\.json: the action "lights" moves "lights", which is no channel with "by": "act"/],
    ['two channels of one name', 'controls/road.json', (p) => void (p.channels[1].id = 'steer'), /controls\/road\.json: there are two of the channel "steer"/],
    ['a width the wire does not have', 'controls/body.json', (p) => void (p.channels[3].bits = 8), /"channels\[3\] \(turn\)\.bits" of a channel "angle" must be 16, got 8/],
    ['more channels than a sample can name', 'controls/road.json', (p) => void (p.channels = Array.from({ length: 33 }, (_, i) => ({ ...p.channels[0], id: `c${i}` }))), /"channels" must be a list of 1 to 32, got 33/],
    ['a scheme that does not exist', 'controls/road.json', (p) => void (p.scheme = 'raod'), /controls\/road\.json: "scheme" names "raod"/],
    ['a level that does not exist', 'controls/road.json', (p) => void (p.assist.default = 'full'), /"assist\.default" is "full", which is none of its levels \(direct, assisted\)/],
    // People and what they wear.
    ['people without a height', 'rules/persons.json', (p) => void delete p.size.h, /rules\/persons\.json: "size\.h" is missing/],
    ['people who let go where they stand', 'rules/persons.json', (p) => void (p.weight.letGo = 0.5), /"weight\.stand" must be at least its letGo 0\.5, got 0\.4/],
    ['people with the hands of nobody', 'rules/persons.json', (p) => void (p.profile = 'walker'), /rules\/persons\.json: "profile" names the unknown control profile "walker"/],
    ['rules of people in one universe alone', 'rules/default.json', (r) => void (r.person = files['rules/persons.json']), /rules\/default\.json: "person" is not a field of UniverseRules/],
    ['a suit without air', 'gear/suit-moon.json', (g) => void (g.o2 = 0), /gear\/suit-moon\.json: "o2" must be a positive number, got 0/],
    ['gear of no kind', 'gear/hose.json', (g) => void (g.kind = 'hat'), /gear\/hose\.json: "kind" must be one of suit, tool, got "hat"/],
    ['gear under another name', 'gear/hose.json', (g) => void (g.id = 'pipe'), /gear\/hose\.json: id "pipe" must equal the file name "hose"/],
  ];
  it.each(REFUSED)('is refused with its place and the reason: %s', async (_what, file, edit, says) => {
    await expect(load(file, edit)).rejects.toThrow(says);
  });

  it('a new vehicle that is steered like an old one is one profile that names its scheme', async () => {
    const lib = await load('controls/truck.json', () => ({ ...structuredClone(files['controls/road.json']), id: 'truck' }));
    expect(schemeOf(lib, profileOf(lib, 'truck').scheme).id).toBe('road');
  });

  it('which key does it is the player\'s own: two pages with other schemes play together, with other profiles, gear or people they do not', async () => {
    const same = hashLibrary(await load('gear/hose.json', () => undefined));
    expect(hashLibrary(await load('schemes/road.json', (s) => void (act(s, 'park').key = 'KeyL')))).toBe(same);
    expect(hashLibrary(await load('controls/road.json', (p) => void (p.assist.params.gripShare = 0.7)))).not.toBe(same);
    expect(hashLibrary(await load('gear/hose.json', (g) => void (g.mass = 7)))).not.toBe(same);
    expect(hashLibrary(await load('rules/persons.json', (p) => void (p.speed.walk = 1.6)))).not.toBe(same);
  });
});

describe('people', () => {
  it('move alike in every universe', () => {
    const people = personRulesOf(defs);
    expect(Object.keys(defs.rules!).length).toBeGreaterThan(1);
    for (const rules of Object.values(defs.rules!)) expect(rules.person).toEqual(people);
    expect(profileOf(defs, people.profile).channels.map((c) => c.id)).toContain('turn');
  });

  it('have, in every suit there is, an hour of air at a walk, and are slower than without it', () => {
    const people = personRulesOf(defs);
    const suits = Object.values(defs.gear!).filter((g) => g.kind === 'suit');
    expect(suits.length).toBeGreaterThan(1);
    for (const s of suits) {
      expect(s.o2 / ((people.energy.walk / 1000) * people.energy.o2PerKJ), s.id).toBeGreaterThan(3600);
      expect(s.speed.walk, s.id).toBeLessThan(people.speed.walk);
      expect(s.mass, s.id).toBeGreaterThan(people.size.mass);
    }
  });
});

describe('a hand in numbers', () => {
  it('a lever at its end is at its end for the machine too, in the middle exactly in the middle, and never beyond', () => {
    for (const { profile } of seated()) {
      for (const c of profile.channels.filter((x) => x.range === 'signed' || x.range === 'unsigned')) {
        const lowest = c.range === 'signed' ? -1 : 0;
        for (const v of [lowest, 0, 1]) expect(valueOf(c, stepsOf(c, v)), `${profile.id}: ${c.id}`).toBe(v);
        expect([stepsOf(c, 7), stepsOf(c, -7), stepsOf(c, NaN)]).toEqual([fullSteps(c), stepsOf(c, lowest), 0]);
        for (let v = lowest; v <= 1; v += 0.01) expect(Math.abs(valueOf(c, stepsOf(c, v)) - v)).toBeLessThanOrEqual(0.5 / fullSteps(c) + 1e-12);
        for (let n = lowest * fullSteps(c); n <= fullSteps(c); n += c.bits === 8 ? 1 : 97) expect(stepsOf(c, valueOf(c, n)) + 0).toBe(n + 0);
      }
    }
  });

  it('a look goes round and round without a jump', () => {
    const turn = { range: 'angle', bits: 16 } as const;
    for (const a of [0, 0.5, 3, 6.2]) for (const rounds of [-3, 0, 4]) expect(stepsOf(turn, a + rounds * 2 * Math.PI)).toBe(stepsOf(turn, a));
    expect(stepsOf(turn, -2 * Math.PI)).toBe(0);
    expect(stepsOf(turn, 2 * Math.PI - 1e-6)).toBe(0);
    expect(valueOf(turn, stepsOf(turn, -0.25))).toBeCloseTo(2 * Math.PI - 0.25, 3);
  });

  it('a held direction arrives within 0.005 degrees whichever way it points, the same when it is sent on, and "none" is none', () => {
    const got = { x: 0, y: 0, z: 0 };
    let worst = 0;
    const ways = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1], [1, 1, 0], [-1, 1, -1e-9]];
    for (let i = 0; i < 4000; i++) {
      const z = 1 - (2 * i + 1) / 4000;
      const a = i * 2.399963;
      ways.push([Math.sqrt(1 - z * z) * Math.cos(a), Math.sqrt(1 - z * z) * Math.sin(a), z]);
    }
    for (const [x, y, z] of ways as [number, number, number][]) {
      const n = directionSteps({ x, y, z });
      expect(Number.isInteger(n) && n > 0 && n < 2 ** 32).toBe(true);
      expect(directionOf(n, got)).toBe(true);
      expect(directionSteps(got)).toBe(n);
      const l = Math.hypot(x, y, z);
      worst = Math.max(worst, Math.hypot(got.x - x / l, got.y - y / l, got.z - z / l));
    }
    expect((worst * 180) / Math.PI).toBeLessThan(0.005);
    expect([directionSteps({ x: 0, y: 0, z: 0 }), directionSteps({ x: NaN, y: 0, z: 1 })]).toEqual([0, 0]);
    expect(directionOf(0, got)).toBe(false);
  });

  it('a module gets its channel, or one flag of it, with its own gain', () => {
    const body = profileOf(defs, 'body');
    const values = body.channels.map(() => 0);
    const jump = channelRef(body, 'buttons.jump')!;
    const run = channelRef(body, 'buttons.run')!;
    const forward = channelRef(body, 'moveY')!;
    values[run.index] = run.mask;
    values[forward.index] = stepsOf(body.channels[forward.index]!, -1);
    expect([jump, run, forward].map((ref) => channelValue(body, ref, values))).toEqual([0, 1, -1]);
    expect(boundInput({ channel: 'moveY', gain: -0.5, offset: 0.25 }, channelValue(body, forward, values))).toBe(0.75);
    expect(boundInput({ channel: 'moveY' }, channelValue(body, forward, values))).toBe(-1);
    expect([channelRef(body, 'wings'), channelRef(body, 'buttons.fly'), channelRef(body, 'moveY.jump')]).toEqual([null, null, null]);
  });
});
