/**
 * The hands of one player: what keys, pad and thumbs do, turned by the scheme of the place they are at into the values of
 * its channels, the acts of its profile and words for the page. Pure: a stream of signals and a clock in, a frame out.
 *
 * - An axis belongs to the device that moved it last. Two devices are never added.
 * - What was held for one place is not meant for the next: a stick has its new middle under the thumb, a key counts again
 *   after it was let go.
 * - A lever starts where the place says it stands and is only ever moved from there, so it never jumps.
 * - What is sent is the hand's own word. A lever that a plan moves is not sent back: that would be a message in every tick,
 *   and would read as a hand that takes it. Where an assist has put one is said: pushed from there to where the hand had it
 *   before, it would have moved nothing.
 */
import type { ActionArg, ActionDef, ChannelDef, ControlProfile, Driver, PadAxis } from '@/core/contracts/control';
import type { PointerState } from '@/core/contracts/controls';
import type { PersonMode } from '@/core/contracts/person';
import { clamp } from '@/core/math/scalar';
import type { Keyboard } from './devices/keyboard';
import type { Mouse, MouseTake } from './devices/mouse';
import type { Pad, PadStick } from './devices/pad';
import type { Edge } from './devices/signals';
import type { Touch, TouchTake } from './devices/touch';
import { padParts, type BoundAct, type BoundChannel, type GlassCode, type Scheme, type SchemeMode } from './schemes';

export type Device = 'keys' | 'pad' | 'touch';

/** Conditions an act of a scheme may ask for with `show`: does the craft, or the person, have it now. */
export const CONDITIONS = ['gear', 'hook', 'fold', 'suit', 'boots', 'abortable', 'stages'] as const;
export type Condition = (typeof CONDITIONS)[number];

export interface HandDevices {
  keyboard?: Keyboard;
  mouse?: Mouse;
  pad?: Pad;
  touch?: Touch;
}

/** The place whose channels the hands move: a station, one's own body, or a watcher's free camera. */
export interface HandPlace {
  /** Changes with every change of place. The same one after the menu: they sit where they sat, in the same mode. */
  number: number;
  /** Null for a watcher, who moves only the camera. */
  profile: ControlProfile | null;
  scheme: Scheme;
  /** What is asked there now, in wire steps by the profile's channels: where the levers stand. */
  values: readonly number[];
  /** Who moves each channel group, in the profile's order. Empty: the hands. */
  drivers: readonly Driver[];
  level: string;
  /** Slower than walking: who walks up to it with a key held drives off with it. */
  atRest: boolean;
  has: ReadonlySet<Condition>;
  /** Seconds an act must be held just now, when it is not always so (the thing offered says it). */
  holds?: Readonly<Record<string, number>>;
}

export interface HandPerson {
  mode: PersonMode;
  /** Radians up: a look stops short of the zenith. */
  pitch: number;
}

export interface HandsFrame {
  /**
   * Wire steps by the profile's channels, in its order; 0 for those the hands do not write. While the menu has the page: of the
   * place it was opened at, let go (springs 0, levers as they were), so send them there. Empty before the first place.
   */
  values: readonly number[];
  /** Whose the push is on each of them that springs back, in the same order: the device that moved it last; null while it is at rest. */
  by: readonly (Device | null)[];
  /**
   * Channel groups an assist or a plan has and whose lever the player took in this frame. Not every such push shows in `values`:
   * a throttle that is cut looks the same as one the hand had left at 0.
   */
  takes: string[];
  /** `arg` null: it needs something of the world (the thing used, the heading now), which whoever sends it fills in. */
  acts: { action: string; arg: ActionArg | null }[];
  /** Words for the page: 'view.map', 'view.sheet', 'time.faster', 'auto', 'mode.next', 'card:...'. */
  page: string[];
  /** Levers that were put somewhere by a press ('set:throttle=0'): `values` has them there. */
  sets: string[];
  /** For the camera, as it takes them: radians right and up, and a factor of distance. Turning is 0 where a look is a channel. */
  look: { yaw: number; pitch: number; zoom: number };
  /** Channels of the free camera, by the name after 'view.': levers 0..1, the others -1..1. */
  view: Readonly<Record<string, number>>;
  /** The mouse, or a finger on the free screen, for what is drawn in the scene. */
  pointer: PointerState;
  device: Device;
  mode: string;
  /** A lever came to a stop, a mark or its end: worth a click. */
  tick: boolean;
  /** An act that is being held, 0..1 of its time. */
  holding: { act: string; share: number } | null;
  /** An act that must be held was only pressed, in this frame: a second press soon does it. */
  armed: string | null;
}

export interface Hands {
  /** `now`: seconds of any steady clock. `place` null: the menu has the page, and no key is the game's. `pointerTaken`: the map uses the pointer. */
  update(now: number, place: HandPlace | null, person: HandPerson | null, pointerTaken?: boolean): HandsFrame;
  /** Everything held is let go and counts only when it is pushed anew; levers stay. Returns the values of that, for a page that will not draw another frame. */
  letGo(): readonly number[];
  /** An act pressed on the page (a list, a button of the desktop). */
  press(act: string, value?: number): void;
  /** Put a lever somewhere. */
  set(channel: string, value: number): void;
  setMode(id: string): void;
  /** Is this key the game's now? For the keyboard. */
  wants(code: string): boolean;
  /** May a click take the mouse now? */
  readonly wantsCapture: boolean;
  /** What labels are made from. */
  readonly now: { scheme: Scheme | null; mode: SchemeMode | null; device: Device; has(condition: string): boolean };
}

/** The control tick: what is pressed for less is pressed for one. */
const TICK = 1 / 30;
/** A thumb or a stick that only brushes a control takes nothing from an assist or a plan. */
const EDGE = { share: 0.2, seconds: 0.15 };
/** What cannot be undone is dead for this long at a new place: the press was meant for the last one. */
const SETTLE = 1;
const HOLD = { seconds: 0.6, twice: 4 };
/** After this long a lever nobody moves follows whoever moves it. */
const LEVER_FREE = 0.5;
const LEVER_RATE = 0.5;
/** A thumb or a trigger must move a lever this far to take it from an assist or a plan: less is no hand to the simulation either. */
const LEVER_EDGE = 0.05;
/** Share of its way a thumb pushes a lever against a stop before it goes through. */
const THROUGH = 0.09;
const LOOK = { captured: 0.0025, dragged: 0.005, stick: 2.8, keys: 1.4, wheel: 1.18, zoomKeys: 3, steepest: (85 * Math.PI) / 180, settled: 0.3 };
const STEPS_PER_RADIAN = 65536 / (2 * Math.PI);
/** Keys that go forward and sideways everywhere. */
const GO: ReadonlySet<string> = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD']);
/** In every scheme that has no other use for them. */
const CAMERA_KEYS: Readonly<Record<string, readonly ['yaw' | 'pitch' | 'zoom', number]>> = {
  ArrowLeft: ['yaw', -1],
  ArrowRight: ['yaw', 1],
  ArrowUp: ['pitch', 1],
  ArrowDown: ['pitch', -1],
  PageUp: ['zoom', -1],
  PageDown: ['zoom', 1],
  NumpadAdd: ['zoom', -1],
  NumpadSubtract: ['zoom', 1],
};
/** Parts of the pad that count again when they rest, not at an edge. */
const ANALOG: ReadonlySet<string> = new Set(['leftX', 'leftY', 'leftTrigger', 'rightTrigger']);
const NO_POINTER: PointerState = { x: 0, y: 0, dx: 0, dy: 0, buttons: 0, pressed: false, released: false, doubleClick: false, wheel: 0, shift: false, ctrl: false, alt: false, overUi: false };
const NO_MOUSE: MouseTake = { pointer: NO_POINTER, captured: false, used: false };
const NO_TOUCH: TouchTake = { edges: [], travel: new Map(), picks: [], look: { x: 0, y: 0 }, pinch: 1, twoTap: false, pointer: null };

const fullOf = (c: ChannelDef): number => (c.range === 'signed' ? (c.bits === 8 ? 127 : 32767) : c.bits === 8 ? 255 : 65535);
const isLever = (c: ChannelDef): boolean => c.rest === 'latched' && (c.range === 'signed' || c.range === 'unsigned');

interface Channel {
  def: ChannelDef;
  group: number;
  /** Channel units; of an `angle` its steps. */
  value: number;
  movedAt: number;
  said: Record<Device, { v: number; at: number }>;
  owner: Device | null;
  /** Where the keys have got to on their way to full or back. */
  ramp: number;
  /** The push that stands at a stop, and how far a thumb has pushed on. */
  halt: { device: Device; way: number } | null;
  pressed: number;
  /** Where a lever with marks would stand without them. */
  free: number;
  /** Some mode of the scheme moves it. */
  bound: boolean;
  /** What stays when it is let go: the hand's last word, wire steps. */
  sent: number;
  /** Who had its group in the last frame; when not the hand, how far it was pushed since then and whether that takes it. */
  driver: Driver;
  way: number;
  taken: boolean;
  /** An assist has put it elsewhere than the hand left it. */
  led: boolean;
  /** When a key last moved it. */
  keyedAt: number;
}

interface Waiting {
  act: BoundAct;
  device: Device;
  code: string;
  since: number;
  /** Seconds; Infinity: until it is let go. */
  need: number;
  /** Its button does something else at a press, so two presses are not meant for this. */
  shared: boolean;
}

const newChannel = (def: ChannelDef, group: number, value: number, over: Partial<Channel> = {}): Channel => ({
  def,
  group,
  value,
  movedAt: -Infinity,
  said: { keys: { v: 0, at: -Infinity }, pad: { v: 0, at: -Infinity }, touch: { v: 0, at: -Infinity } },
  owner: null,
  ramp: 0,
  halt: null,
  pressed: 0,
  free: value,
  bound: true,
  sent: 0,
  driver: 'hand',
  way: 0,
  taken: false,
  led: false,
  keyedAt: -Infinity,
  ...over,
});

/** 0 near the other axis, whole a little beyond it, without a leap between. */
const coned = (v: number, other: number, cone: number): number => (cone > 0 ? v * clamp((Math.atan2(Math.abs(v), Math.abs(other)) - cone) / cone, 0, 1) : v);

export function createHands(devices: HandDevices, first: Device = 'keys'): Hands {
  const { keyboard, mouse, pad, touch } = devices;
  let place: HandPlace | null = null;
  let mode: SchemeMode | null = null;
  /** The menu has the page. The place is remembered: who comes back sits where they sat. */
  let away = true;
  let pointerTaken = false;
  let turned = 0;
  let device = first;
  let now = 0;
  /** When the last frame was. */
  let last = 0;
  let bornAt = -Infinity;
  let channels: Channel[] = [];
  let groups: { over: number; taken: boolean }[] = [];
  const views = new Map<string, Channel>();
  /** Keys and parts of the pad that were held for something else: dead until they have been let go. */
  const stale = new Set<string>();
  const until = new Map<string, number>();
  let waiting: Waiting[] = [];
  const armed = new Map<string, number>();
  /** The act that a short press has armed in this update. */
  let tapped: string | null = null;
  let queue: { act: string; value: number | undefined }[] = [];
  let acts: HandsFrame['acts'] = [];
  let page: string[] = [];
  let sets: string[] = [];
  let takes: string[] = [];
  let tick = false;
  let dragging = false;
  let blocked = false;
  /** Pitch as it will be when the server has heard everything: the snapshot is behind the hand. */
  let pitch = 0;
  let lookedAt = -Infinity;

  const has = (c: string): boolean => place !== null && (place.has as ReadonlySet<string>).has(c);
  const channel = (id: string): Channel | undefined => (id.startsWith('view.') ? views.get(id) : channels.find((c) => c.def.id === id));
  const steps = (c: Channel): number => (c.def.range === 'angle' ? Math.round(c.value) % 65536 : c.def.range === 'flags' ? c.value : Math.round(c.value * fullOf(c.def))) + 0;
  const valueOf = (def: ChannelDef, n: number): number => (def.range === 'signed' || def.range === 'unsigned' ? n / fullOf(def) : n);

  // ------------------------------------------------------------------------------------ what is held
  const pressedFor = (d: Device, code: string): boolean => (until.get(`${d}:${code}`) ?? -Infinity) > now;
  const keyDown = (code: string): boolean => (keyboard !== undefined && keyboard.held.has(code) && !stale.has(code)) || pressedFor('keys', code);
  const padDown = (code: string): boolean => (pad !== undefined && (pad.held as ReadonlySet<string>).has(code) && !stale.has(code)) || pressedFor('pad', code);
  const padValue = (axis: PadAxis): number => {
    if (!pad) return 0;
    const one = (part: string): number => {
      if (part === 'leftTrigger') return stale.has(part) ? 0 : pad.triggers.left;
      if (part === 'rightTrigger') return stale.has(part) ? 0 : pad.triggers.right;
      if (part in pad.sticks) return stale.has(part) ? 0 : pad.sticks[part as PadStick];
      return padDown(part) ? 1 : 0;
    };
    const [a, b] = padParts(axis);
    return b === undefined ? one(a!) : one(b) - one(a!);
  };
  const glassValue = (c: GlassCode, cone: number): number | null => {
    if (!touch) return null;
    const down = (slot: string): boolean => touch.held(slot) || pressedFor('touch', slot);
    if (c.against !== null) {
      const plus = down(c.slot);
      const minus = down(c.against);
      return plus || minus ? Number(plus) - Number(minus) : null;
    }
    switch (c.part) {
      case 'x':
      case 'y': {
        const s = touch.stick(c.slot);
        return s && (c.part === 'x' ? coned(s.x, s.y, cone) : coned(s.y, s.x, cone));
      }
      case 'rim': {
        const s = touch.stick(c.slot);
        return s && Number(s.rim);
      }
      case 'slide':
        return touch.slide(c.slot);
      case 'twist':
        return touch.twist(c.slot);
      default:
        return touch.pull(c.slot) ?? (down(c.slot) ? 1 : null);
    }
  };
  const glass = (b: BoundChannel): number => {
    for (const c of b.touch) {
      const v = glassValue(c, b.cone);
      if (v !== null) return v;
    }
    return 0;
  };
  const padOf = (b: BoundChannel): number => {
    if (!b.pad) return 0;
    const other = ({ leftX: 'leftY', leftY: 'leftX', rightX: 'rightY', rightY: 'rightX' } as const)[b.pad as PadStick];
    return coned(padValue(b.pad), other ? padValue(other) : 0, b.cone);
  };
  const keysOf = (b: BoundChannel): number => clamp(b.keys.reduce((sum, [code, v]) => sum + (keyDown(code) ? v : 0), 0), -1, 1);

  // ------------------------------------------------------------------------------------ changing place and mode
  const forget = (which: (code: string) => boolean, slots?: ReadonlySet<string>): void => {
    // (Let go while nobody listened. The pad's stick and triggers are looked at in every frame.)
    for (const code of stale) if (!keyboard?.held.has(code) && !(pad?.held as ReadonlySet<string> | undefined)?.has(code) && !ANALOG.has(code)) stale.delete(code);
    for (const code of keyboard?.held ?? []) if (which(code)) stale.add(code);
    for (const code of pad?.held ?? []) if (which(code)) stale.add(code);
    if (pad) {
      for (const s of ['leftX', 'leftY'] as const) if (pad.sticks[s] !== 0 && which(s)) stale.add(s);
      if (pad.triggers.left > 0 && which('leftTrigger')) stale.add('leftTrigger');
      if (pad.triggers.right > 0 && which('rightTrigger')) stale.add('rightTrigger');
    }
    touch?.startOver(slots);
    for (const key of until.keys()) if (slots === undefined || which(key.slice(key.indexOf(':') + 1))) until.delete(key);
    waiting = waiting.filter((w) => (w.device === 'touch' ? slots !== undefined && !slots.has(w.code) : !stale.has(w.code)));
    for (const c of [...channels, ...views.values()]) c.ramp = 0;
  };

  const modeFor = (scheme: Scheme, person: HandPerson | null): SchemeMode => {
    if (scheme.modes[0]!.while) return scheme.modes.find((m) => person !== null && m.while?.includes(person.mode)) ?? (mode && scheme.modes.includes(mode) ? mode : scheme.modes[0]!);
    return scheme.modes[turned % scheme.modes.length]!;
  };

  const arrive = (next: HandPlace, person: HandPerson | null): void => {
    place = next;
    turned = 0;
    mode = modeFor(next.scheme, person);
    bornAt = now;
    armed.clear();
    queue = [];
    waiting = [];
    const names: string[] = [];
    channels = (next.profile?.channels ?? []).map((def, i) => {
      if (!names.includes(def.group)) names.push(def.group);
      const group = names.indexOf(def.group);
      const asked = def.rest === 'latched' ? (next.values[i] ?? 0) : 0;
      const bound = next.scheme.modes.some((m) => m.binds.some((b) => b.channel === def.id));
      return newChannel(def, group, valueOf(def, asked), { bound, sent: asked, driver: next.drivers[group] ?? 'hand' });
    });
    groups = names.map(() => ({ over: 0, taken: false }));
    views.clear();
    for (const m of next.scheme.modes)
      for (const b of m.binds)
        if (b.channel.startsWith('view.')) views.set(b.channel, newChannel({ id: b.channel, range: b.rate === null ? 'signed' : 'unsigned', bits: 16, rest: b.rate === null ? 'spring' : 'latched', unmanned: 'hold', group: '' }, -1, 0));
    pitch = person?.pitch ?? 0;
    forget((code) => !(next.atRest && (GO.has(code) || code === 'leftX' || code === 'leftY')));
  };

  /** Back from the menu to the same place: only what is held begins anew. */
  const comeBack = (next: HandPlace, person: HandPerson | null): void => {
    const was = place!;
    place = next;
    mode = modeFor(next.scheme, person);
    channels.forEach((c, i) => {
      // Somebody else moved it meanwhile.
      if (c.def.rest === 'latched' && next.values[i] !== was.values[i]) c.value = c.free = valueOf(c.def, next.values[i] ?? 0);
    });
    forget(() => true);
  };

  const changeMode = (next: SchemeMode): void => {
    const was = mode!;
    mode = next;
    const other = (code: string): boolean => was.meaning.get(code) !== next.meaning.get(code);
    forget(other, new Set([...was.meaning.keys(), ...next.meaning.keys()].filter(other)));
  };

  // ------------------------------------------------------------------------------------ acts
  const argOf = (action: ActionDef, value: number | undefined): ActionArg | null => {
    if (action.arg === 'none') return { kind: 'none' };
    if (action.arg !== 'number') return null;
    if (value !== undefined) return { kind: 'number', value };
    const assist = place?.profile?.assist;
    if (action.does !== 'assist' || !assist) return null;
    // One button turns the help off and on again.
    return { kind: 'number', value: place!.level === assist.levels[0] ? Math.max(0, assist.levels.indexOf(assist.default)) : 0 };
  };

  const fire = (act: BoundAct, value?: number): void => {
    const [, to, at] = /^set:([^=]+)=(.+)$/.exec(act.act) ?? [];
    if (to !== undefined) {
      sets.push(act.act);
      return hands.set(to, Number(at));
    }
    const ring = act.act.startsWith('ring:');
    // (Opening a ring is the glass's own.)
    if (ring && value === undefined) return;
    const id = ring ? act.act.slice(5) : act.act;
    if (id === 'mode.next') turned++;
    if (id === 'still') hands.letGo();
    const action = place?.profile?.actions.find((a) => a.id === id);
    if (action) acts.push({ action: id, arg: argOf(action, value) });
    else page.push(id);
  };

  const dead = (act: BoundAct, held: boolean): boolean => (act.show !== null && !has(act.show)) || ((held || act.on !== 'press') && now < bornAt + SETTLE);

  const beginAct = (act: BoundAct, d: Device, code: string): void => {
    const shared = d === 'pad' && act.padHeld;
    const need = shared || act.on === 'hold' ? HOLD.seconds : (place?.holds?.[act.act] ?? 0);
    if (dead(act, need > 0)) return;
    if (need > 0) {
      // Who cannot hold a button presses it twice.
      if (!shared && now - (armed.get(act.act) ?? -Infinity) < HOLD.twice) {
        armed.delete(act.act);
        fire(act);
      } else waiting.push({ act, device: d, code, since: now, need, shared });
    } else if ((act.on === 'release' && d === 'touch') || (d === 'pad' && mode!.acts.some((a) => a.pad === act.pad && a.padHeld && !dead(a, true)))) {
      // On the glass sliding off takes it back; a key or a button under a finger is meant when it goes down, unless the button
      // does something else when it is held: then only letting go tells.
      waiting.push({ act, device: d, code, since: now, need: Infinity, shared });
    } else fire(act);
  };

  const hear = (d: Device, edges: readonly Edge[]): void => {
    for (const e of edges) {
      device = d;
      if (e.to === 'down') {
        until.set(`${d}:${e.code}`, now + TICK);
        for (const act of mode!.acts) {
          if (d === 'keys') {
            const choice = act.ring.find(([code]) => code === e.code);
            if (choice) {
              if (!dead(act, false)) fire(act, choice[1]);
            } else if (act.key === e.code) beginAct(act, d, e.code);
          } else if ((d === 'pad' ? act.pad : act.touch) === e.code) beginAct(act, d, e.code);
        }
        if (d !== 'touch') for (const b of mode!.binds) if (b.detents) mark(b, d, e.code);
        continue;
      }
      // (Sticks and triggers of the pad are dead until they rest.)
      if (d === 'keys' || (e.code !== 'leftTrigger' && e.code !== 'rightTrigger')) stale.delete(e.code);
      if (e.to === 'lost') {
        until.delete(`${d}:${e.code}`);
        if (d === 'keys') for (const b of mode!.binds) if (b.keys.some(([code]) => code === e.code)) (channel(b.channel) ?? { ramp: 0 }).ramp = 0;
      }
      for (const w of [...waiting]) {
        if (w.device !== d || w.code !== e.code) continue;
        waiting = waiting.filter((other) => other !== w);
        if (e.to === 'lost') continue;
        if (w.need === Infinity) fire(w.act);
        else if (!w.shared) armed.set((tapped = w.act.act), now);
      }
    }
  };

  // ------------------------------------------------------------------------------------ levers
  /** One press goes to the next mark. */
  const mark = (b: BoundChannel, d: Device, code: string): void => {
    const c = channel(b.channel);
    const way = d === 'keys' ? (b.keys.find(([k]) => k === code)?.[1] ?? 0) : b.pad && padParts(b.pad).length > 1 ? padParts(b.pad).indexOf(code) * 2 - 1 : 0;
    if (!c || (way !== 1 && way !== -1)) return;
    const next = way > 0 ? b.detents!.find((m) => m > c.value + 1e-6) : b.detents!.findLast((m) => m < c.value - 1e-6);
    if (next === undefined) return;
    hands.set(b.channel, next);
    tick = true;
  };

  const take = (c: Channel): void => {
    c.movedAt = now;
    if (c.driver === 'hand' || c.taken) return;
    c.taken = true;
    if (!takes.includes(c.def.group)) takes.push(c.def.group);
  };

  const push = (c: Channel, b: BoundChannel, d: Device, by: number): void => {
    if (by === 0) return;
    c.way += by;
    if (d === 'keys') {
      // (A key pressed anew is a hand anew: who was asked whether they mean it says so with the next press, however soon.)
      if (c.keyedAt < last) c.taken = false;
      c.keyedAt = now;
    }
    // (Under an assist it often still stands where the hand left it: then a push only goes on.)
    if (d === 'keys' || Math.abs(c.way) >= LEVER_EDGE || (c.driver === 'assist' && !c.led)) take(c);
    const least = c.def.range === 'signed' ? -1 : 0;
    const way = Math.sign(by);
    c.movedAt = now;
    if (b.detents) {
      c.free = clamp(c.free + by, least, 1);
      const next = b.detents.reduce((best, m) => (Math.abs(m - c.free) < Math.abs(best - c.free) ? m : best));
      if (next !== c.value) tick = true;
      c.value = next;
      return;
    }
    if (c.halt?.device === d && c.halt.way === way) {
      if (d !== 'touch') return;
      c.pressed += Math.abs(by);
      if (c.pressed < THROUGH * (1 - least)) return;
    }
    c.halt = null;
    c.pressed = 0;
    const from = c.value;
    let to = clamp(from + by, least, 1);
    const crossed = b.stops.filter((s) => (way > 0 ? s > from + 1e-6 && s <= to : s < from - 1e-6 && s >= to));
    if (crossed.length > 0) {
      to = way > 0 ? Math.min(...crossed) : Math.max(...crossed);
      c.halt = { device: d, way };
    }
    c.value = to;
    if (to !== from && (c.halt || to === least || to === 1)) tick = true;
  };

  const lever = (c: Channel, b: BoundChannel, dt: number, travel: TouchTake['travel'], keysTaken: boolean): void => {
    const rate = b.rate ?? LEVER_RATE;
    const span = c.def.range === 'signed' ? 2 : 1;
    const leave = (d: Device): void => {
      if (c.halt?.device === d) c.halt = null;
    };
    if (!b.detents) {
      const keys = keysTaken ? 0 : keysOf(b);
      const stick = padOf(b);
      if (keys === 0) leave('keys');
      if (stick === 0) leave('pad');
      else device = 'pad';
      push(c, b, 'keys', keys * rate * dt);
      push(c, b, 'pad', stick * (b.padRate ?? rate) * dt);
    }
    let held = false;
    for (const code of b.touch) {
      if (code.part !== null || code.against !== null) push(c, b, 'touch', (glassValue(code, b.cone) ?? 0) * rate * dt);
      else {
        held ||= touch?.held(code.slot) ?? false;
        push(c, b, 'touch', (travel.get(code.slot) ?? 0) * span);
      }
    }
    if (!held) {
      leave('touch');
      c.free = c.value;
    } else if (c.driver === 'hand' || c.way !== 0) c.movedAt = now;
  };

  /** Whose the levers are. One that is not the hand's stands, for the next push, where its driver has put it; what is sent follows an assist, and no plan. */
  const settle = (): void => {
    channels.forEach((c, i) => {
      if (c.def.rest !== 'latched' || c.def.by) return;
      const driver = place!.drivers[c.group] ?? 'hand';
      const asked = place!.values[i] ?? 0;
      if (!c.bound) {
        // What no hand can move (a direction the page works out) stays as it is asked.
        if (driver !== 'plan') c.sent = asked;
        return;
      }
      const was = c.driver;
      c.driver = driver;
      // (Moved in this frame, while it was still the hand's.)
      if (was === 'hand') c.sent = steps(c);
      const free = now - c.movedAt > LEVER_FREE;
      if (free && (driver !== 'hand' || was !== 'hand')) c.value = c.free = valueOf(c.def, asked);
      if (free || driver === 'hand') {
        c.way = 0;
        c.taken = false;
      }
      if (driver === 'hand' || c.taken) c.led = false;
      else if (driver === 'assist' && free && steps(c) !== c.sent) c.led = true;
      // A plan that is over leaves the lever where it has put it.
      if (driver === 'hand' || c.taken || (was === 'plan' && driver !== 'plan') || (driver === 'assist' && free)) c.sent = steps(c);
    });
  };

  // ------------------------------------------------------------------------------------ what springs back
  const ramped = (c: Channel, b: BoundChannel, dt: number): number => {
    const target = keysOf(b);
    const [up, back] = b.ramp;
    const growing = target !== 0 && c.ramp * target >= 0 && Math.abs(target) >= Math.abs(c.ramp);
    const goal = growing || c.ramp * target >= 0 ? target : 0;
    const seconds = growing ? up : back;
    c.ramp = seconds > 0 ? c.ramp + clamp(goal - c.ramp, -dt / seconds, dt / seconds) : target;
    return c.ramp;
  };

  const spring = (c: Channel, b: BoundChannel, dt: number): void => {
    c.owner = null;
    for (const [d, v] of [['keys', ramped(c, b, dt)], ['pad', padOf(b)], ['touch', glass(b)]] as [Device, number][]) {
      const said = c.said[d];
      if (v !== said.v) {
        said.v = v;
        said.at = now;
        if (v !== 0) device = d;
      }
      if (v !== 0 && (c.owner === null || said.at > c.said[c.owner].at)) c.owner = d;
    }
    const v = c.owner === null ? 0 : c.said[c.owner].v;
    c.value = c.def.range === 'unsigned' ? Math.max(0, v) : v;
  };

  /** Where an assist or a plan moves a group, a thumb or a stick takes it only with a clear push. */
  const respect = (dt: number): void => {
    groups.forEach((g, i) => {
      const mine = channels.filter((c) => c.group === i && c.def.rest === 'spring' && !c.def.by && c.def.range !== 'flags');
      if (mine.every((c) => c.value === 0)) g.taken = false;
      g.over = mine.some((c) => Math.abs(c.value) >= EDGE.share) ? g.over + dt : 0;
      if (g.over >= EDGE.seconds || (place!.drivers[i] ?? 'hand') === 'hand') g.taken = g.taken || mine.some((c) => c.value !== 0);
      if (!g.taken) for (const c of mine) if (c.owner !== 'keys' && Math.abs(c.value) < EDGE.share) c.value = 0;
    });
  };

  // ------------------------------------------------------------------------------------ looking
  const looks = (m: MouseTake, t: TouchTake, dt: number, taken: boolean, person: HandPerson | null): HandsFrame['look'] => {
    const p = m.pointer;
    if ((p.buttons & 7) === 0) dragging = blocked = false;
    else if (!dragging && !blocked) {
      // A drag that began on the map or on a panel is not one of the view.
      if (p.overUi || taken) blocked = true;
      else dragging = true;
    }
    if (taken) dragging = false;
    let yaw = 0;
    let up = 0;
    let zoom = 1;
    const perCount = taken ? 0 : m.captured ? LOOK.captured : dragging ? LOOK.dragged : 0;
    yaw += p.dx * perCount;
    up -= p.dy * perCount;
    if (!taken) {
      yaw += t.look.x * Math.PI;
      up -= t.look.y * Math.PI;
      zoom /= t.pinch;
      if (!p.overUi) zoom *= LOOK.wheel ** -p.wheel;
    }
    for (const [code, [what, way]] of Object.entries(CAMERA_KEYS)) {
      if (mode!.meaning.has(code) || !keyDown(code)) continue;
      if (what === 'yaw') yaw += way * LOOK.keys * dt;
      else if (what === 'pitch') up += way * LOOK.keys * dt;
      else zoom *= LOOK.zoomKeys ** (way * dt);
    }
    const turn = mode!.binds.find((b) => b.look === 'x');
    const tilt = mode!.binds.find((b) => b.look === 'y');
    const stickOf = (b: BoundChannel | undefined, usual: PadStick): number => (b ? padOf(b) : mode!.meaning.has(usual) ? 0 : padValue(usual));
    const sx = stickOf(turn, 'rightX');
    const sy = stickOf(tilt, 'rightY');
    if (sx !== 0 || sy !== 0) device = 'pad';
    yaw += sx * LOOK.stick * dt;
    up += sy * LOOK.stick * dt;

    if (up !== 0) lookedAt = now;
    else if (now - lookedAt > LOOK.settled && person) pitch = person.pitch;
    const counted = (b: BoundChannel | undefined, by: number): boolean => {
      const c = b && channel(b.channel);
      if (!c) return false;
      if (by !== 0) take(c);
      c.value = (((c.value + by * STEPS_PER_RADIAN) % 65536) + 65536) % 65536;
      return true;
    };
    if (counted(turn, yaw)) yaw = 0;
    if (tilt) {
      const next = clamp(pitch + up, Math.min(pitch, -LOOK.steepest), Math.max(pitch, LOOK.steepest));
      if (counted(tilt, next - pitch)) up = 0;
      pitch = next;
    }
    return { yaw, pitch: up, zoom };
  };

  // ------------------------------------------------------------------------------------ the frame
  const valuesNow = (): number[] => channels.map((c) => (c.def.by ? 0 : c.def.rest === 'latched' && !(c.bound && c.def.range === 'flags') ? c.sent : steps(c)));

  const pushedBy = (): (Device | null)[] => channels.map((c) => (c.def.rest === 'spring' && c.value !== 0 ? c.owner : null));

  const hands: Hands = {
    update(at, next, person, taken = false) {
      const dt = clamp(at - now, 0, 0.25);
      last = now;
      now = at;
      pointerTaken = taken;
      const m = mouse?.take() ?? NO_MOUSE;
      let t = touch?.take() ?? NO_TOUCH;
      let keys = keyboard?.take() ?? [];
      let buttons = pad?.take() ?? [];
      if (m.used) device = 'keys';
      if (t.pointer) device = 'touch';
      acts = [];
      page = [];
      sets = [];
      takes = [];
      tick = false;
      tapped = null;
      const pointer: PointerState = t.pointer ? { ...t.pointer, shift: false, ctrl: false, alt: false } : m.pointer;
      if (!next) {
        if (!away) hands.letGo();
        away = true;
        armed.clear();
        queue = [];
        // A button that is held when the menu shuts was pressed for the menu.
        dragging = false;
        blocked = true;
        return { values: valuesNow(), by: pushedBy(), takes, acts, page, sets, look: { yaw: 0, pitch: 0, zoom: 1 }, view: {}, pointer, device, mode: '', tick, holding: null, armed: null };
      }
      const same = place !== null && place.number === next.number && place.scheme === next.scheme;
      if (away || !same) {
        // Pressed for the last place, or on the way.
        keys = [];
        buttons = [];
        t = { ...t, edges: [], travel: new Map(), picks: [], twoTap: false };
        if (same) comeBack(next, person);
        else arrive(next, person);
        away = false;
      } else {
        place = next;
        const wanted = modeFor(next.scheme, person);
        if (wanted !== mode) changeMode(wanted);
      }
      if (pad) {
        if (pad.sticks.leftX === 0 && pad.sticks.leftY === 0) for (const s of ['leftX', 'leftY']) stale.delete(s);
        if (pad.triggers.left === 0) stale.delete('leftTrigger');
        if (pad.triggers.right === 0) stale.delete('rightTrigger');
      }

      hear('keys', keys);
      hear('pad', buttons);
      hear('touch', t.edges);
      for (const { slot, index } of t.picks) {
        const act = mode!.acts.find((a) => a.touch === slot && a.ring.length > 0);
        const choice = act?.ring[index];
        if (act && choice && !dead(act, false)) fire(act, choice[1]);
      }
      if (t.twoTap) page.push('view.next');
      for (const { act: name, value } of queue) {
        const act = mode!.acts.find((a) => a.act === name || a.act === `ring:${name}`);
        if (act && !dead(act, false)) fire(act, value);
      }
      queue = [];
      let holding: HandsFrame['holding'] = null;
      for (const w of [...waiting]) {
        if (now - w.since >= w.need) {
          // (What a press of the same button would have done is not meant any more.)
          waiting = waiting.filter((other) => other !== w && !(w.shared && other.device === w.device && other.code === w.code));
          fire(w.act);
        } else if (w.need < Infinity) holding = { act: w.act.act, share: (now - w.since) / w.need };
      }

      const look = looks(m, t, dt, taken, person);
      for (const c of channels) if (c.def.range === 'flags') c.value = 0;
      for (const b of mode!.binds) {
        const c = channel(b.channel);
        if (!c || c.def.by || b.look) continue;
        if (b.flag !== null) {
          const bit = c.def.flags?.indexOf(b.flag) ?? -1;
          const on: [Device, boolean][] = [['keys', b.keys.some(([code]) => keyDown(code))], ['pad', b.pad !== null && padValue(b.pad) > 0.5], ['touch', glass(b) > 0.5]];
          for (const [, is] of on) if (is && bit >= 0) c.value |= 1 << bit;
        } else if (isLever(c.def)) lever(c, b, dt, t.travel, taken);
        else spring(c, b, dt);
      }
      // What this mode does not bind is let go.
      for (const c of [...channels, ...views.values()]) if (c.def.rest === 'spring' && c.def.range !== 'flags' && !mode!.binds.some((b) => b.channel === c.def.id)) c.value = 0;
      respect(dt);
      settle();
      for (const [key, end] of until) if (end <= now) until.delete(key);
      const view: Record<string, number> = {};
      for (const [id, c] of views) view[id.slice(5)] = c.value;
      return { values: valuesNow(), by: pushedBy(), takes, acts, page, sets, look, view, pointer, device, mode: mode!.id, tick, holding, armed: tapped !== null && armed.has(tapped) ? tapped : null };
    },
    letGo() {
      forget(() => true);
      for (const c of [...channels, ...views.values()]) if (c.def.rest === 'spring') c.value = 0;
      return valuesNow();
    },
    press(act, value) {
      queue.push({ act, value });
    },
    set(id, value) {
      const c = channel(id);
      if (!c) return;
      take(c);
      c.value = c.free = clamp(value, c.def.range === 'signed' ? -1 : 0, 1);
      c.halt = null;
    },
    setMode(id) {
      const i = place?.scheme.modes.findIndex((m) => m.id === id) ?? -1;
      if (i >= 0) turned = i;
    },
    wants: (code) => !away && mode !== null && (mode.meaning.has(code) || code in CAMERA_KEYS),
    get wantsCapture() {
      return !away && !pointerTaken && place!.scheme.capture;
    },
    get now() {
      return away ? { scheme: null, mode: null, device, has } : { scheme: place!.scheme, mode, device, has };
    },
  };
  return hands;
}
