/**
 * A player for the tests of the hands: places as a scheme file would describe them, and a run of time in which keys go
 * down, thumbs land and sticks move. Every frame is 1/60 s, as in the page.
 */
import type { ChannelDef, ControlProfile, ControlScheme, Driver } from '@/core/contracts/control';
import { createKeyboard, type Keyboard } from '@/input/devices/keyboard';
import { createMouse, type Mouse } from '@/input/devices/mouse';
import { createPad, type Pad, type PadReading } from '@/input/devices/pad';
import { createTouch, type Touch, type TouchControl } from '@/input/devices/touch';
import { createHands, type Condition, type HandPerson, type HandPlace, type Hands, type HandsFrame } from '@/input/hands';
import { glassOf, joinScheme, type Scheme } from '@/input/schemes';

const signed = (id: string, group: string, rest: ChannelDef['rest'] = 'spring'): ChannelDef => ({ id, range: 'signed', bits: 8, rest, unmanned: 'neutral', group });
const profile = (id: string, channels: ChannelDef[], actions: Record<string, [does: string, arg: 'none' | 'number' | 'use']>, assist: ControlProfile['assist'] = null): ControlProfile => ({
  id,
  scheme: id,
  channels,
  actions: Object.entries(actions).map(([name, [does, arg]]) => ({ id: name, does, arg, authority: 'station', predict: 'now' })),
  assist,
});

export const COMMON: ControlScheme = {
  id: 'common',
  modes: [{ id: 'all' }],
  bind: [],
  acts: [
    { act: 'view.menu', key: 'Escape', pad: 'start', touch: 'menu', icon: 'menu', label: 'Menu' },
    { act: 'view.sheet', pad: 'start:hold', touch: 'strip', icon: 'more', label: 'More' },
    { act: 'view.map', key: 'KeyM', pad: 'select', touch: 'map', icon: 'map', label: 'Map' },
    { act: 'time.faster', key: 'Period', touch: 'sheet', icon: 'faster', label: 'Faster' },
  ],
  surfaces: [{ slot: 'strip', kind: 'strip', label: '' }],
  strip: [],
  dial: null,
  views: [],
};
const USE = { act: 'use', key: 'KeyF', pad: 'west', touch: 'use', icon: 'use', label: 'Use' } as const;

const rocket: [ControlProfile, ControlScheme] = [
  profile(
    'rocket',
    [
      { id: 'throttle', range: 'unsigned', bits: 16, rest: 'latched', unmanned: 'hold', group: 'power' },
      signed('pitch', 'attitude'),
      signed('yaw', 'attitude'),
      signed('roll', 'attitude'),
      signed('slideX', 'slide'),
      signed('slideY', 'slide'),
      { id: 'hold', range: 'dir', bits: 32, rest: 'latched', unmanned: 'hold', group: 'attitude' },
      { id: 'gear', range: 'unsigned', bits: 8, by: 'act', rest: 'latched', unmanned: 'hold', group: 'switch' },
    ],
    { use: ['use', 'use'], stage: ['stage', 'none'], abort: ['abort', 'none'], assist: ['assist', 'number'], holdMode: ['switch', 'number'], gear: ['switch', 'none'] },
    { law: 'attitude', levels: ['direct', 'hold', 'velocity'], default: 'hold' },
  ),
  {
    id: 'rocket',
    modes: [{ id: 'turn' }, { id: 'slide' }],
    bind: [
      { channel: 'pitch', keys: [['KeyS', 1], ['KeyW', -1]], pad: { turn: 'leftY' }, touch: { turn: 'stick.y' } },
      { channel: 'yaw', keys: [['KeyD', 1], ['KeyA', -1]], pad: { turn: 'leftX' }, touch: { turn: 'stick.x' } },
      { channel: 'roll', keys: [['KeyE', 1], ['KeyQ', -1]], pad: 'bumpers', touch: 'dial.twist' },
      { channel: 'throttle', keys: [['ShiftLeft', 1], ['KeyZ', -1]], rate: 0.5, pad: { turn: 'triggers' }, touch: { turn: 'lever' } },
      { channel: 'slideX', keys: [['KeyL', 1], ['KeyJ', -1]], pad: { slide: 'leftX' }, touch: { slide: 'stick.x' } },
      { channel: 'slideY', keys: [['KeyI', 1], ['KeyK', -1]], pad: { slide: 'triggers' }, touch: { slide: 'lever' } },
    ],
    acts: [
      USE,
      { act: 'stage', key: 'Space', pad: { turn: 'south' }, touch: { turn: 'main' }, on: 'release', icon: 'stage', label: 'Stage' },
      { act: 'abort', key: 'Backspace', pad: 'east:hold', touch: 'd', on: 'hold', icon: 'abort', label: 'Abort', show: 'abortable' },
      { act: 'assist', key: 'KeyT', pad: 'north', touch: 'steady', icon: 'steady', label: 'Steady' },
      { act: 'set:throttle=0', key: 'KeyX', pad: 'east', touch: 'lever.bottom', icon: 'cut', label: 'Cut' },
      { act: 'set:throttle=1', key: 'KeyC', touch: 'lever.top', icon: 'full', label: 'Full' },
      { act: 'still', key: 'KeyP', pad: { slide: 'south' }, touch: { slide: 'main' }, icon: 'stop', label: 'Stop' },
      { act: 'mode.next', key: 'Insert', pad: 'leftStickClick', touch: 'b', icon: 'slide', label: 'Slide' },
      { act: 'ring:holdMode', key: 'Digit1', touch: { turn: 'a' }, icon: 'hold', label: 'Hold', ring: [['Digit1', 0, 'Steady'], ['Digit2', 1, 'Pro'], ['Digit3', 2, 'Retro'], ['Digit4', 3, 'Normal']] },
      { act: 'gear', key: 'KeyG', pad: 'dpadDown', touch: { turn: 'c', slide: 'sheet' }, icon: 'gear', label: 'Legs', show: 'gear' },
    ],
    surfaces: [
      { slot: 'stick', kind: 'stick', label: { turn: 'Turn', slide: 'Slide' } },
      { slot: 'lever', kind: { turn: 'lever', slide: 'springLever' }, label: { turn: 'Thr', slide: 'Push' } },
      { slot: 'dial', kind: 'dial', label: 'Ball' },
    ],
    strip: ['altitude'],
    dial: 'navball',
    views: [{ id: 'chase', rig: 'chase' }],
  },
];

const body: [ControlProfile, ControlScheme] = [
  profile(
    'body',
    [
      signed('moveX', 'move'),
      signed('moveY', 'move'),
      signed('moveZ', 'move'),
      { id: 'turn', range: 'angle', bits: 16, rest: 'latched', unmanned: 'hold', group: 'look' },
      { id: 'tilt', range: 'angle', bits: 16, rest: 'latched', unmanned: 'hold', group: 'look' },
      { id: 'buttons', range: 'flags', bits: 8, flags: ['jump', 'run'], rest: 'spring', unmanned: 'neutral', group: 'move' },
    ],
    { use: ['use', 'use'] },
  ),
  {
    id: 'body',
    modes: [{ id: 'foot', while: ['stand', 'air', 'ladder'] }, { id: 'float', while: ['float', 'swim'] }],
    pointer: 'capture',
    bind: [
      { channel: 'moveX', keys: [['KeyD', 1], ['KeyA', -1]], ramp: [0.08, 0.05], pad: 'leftX', touch: 'stick.x' },
      { channel: 'moveY', keys: [['KeyW', 1], ['KeyS', -1]], ramp: [0.08, 0.05], pad: 'leftY', touch: 'stick.y' },
      { channel: 'moveZ', keys: { float: [['Space', 1], ['KeyC', -1]] }, pad: { float: 'triggers' }, touch: { float: 'edge3-edge2' } },
      { channel: 'turn', look: 'x', pad: 'rightX', touch: 'look.x' },
      { channel: 'tilt', look: 'y', pad: 'rightY', touch: 'look.y' },
      { channel: 'buttons.jump', keys: { foot: [['Space', 1]] }, pad: { foot: 'south' }, touch: { foot: 'main' } },
      { channel: 'buttons.run', keys: [['ShiftLeft', 1]], pad: { foot: 'rightTrigger' }, touch: 'stick.rim' },
    ],
    acts: [USE],
    surfaces: [
      { slot: 'stick', kind: 'stick', label: { foot: 'Walk', float: 'Move' } },
      { slot: 'main', kind: 'button', mode: 'foot', label: 'Jump' },
      { slot: 'edge2', kind: 'button', mode: 'float', label: 'Down' },
      { slot: 'edge3', kind: 'button', mode: 'float', label: 'Up' },
    ],
    strip: [],
    dial: null,
    views: [{ id: 'eyes', rig: 'walk' }],
  },
];

const jeep: [ControlProfile, ControlScheme] = [
  profile('jeep', [signed('steer', 'steer'), signed('drive', 'drive'), { id: 'brake', range: 'unsigned', bits: 8, rest: 'spring', unmanned: 'full', group: 'drive' }], { use: ['use', 'use'] }),
  {
    id: 'jeep',
    modes: [{ id: 'drive' }],
    bind: [
      { channel: 'steer', keys: [['KeyD', 1], ['KeyA', -1]], ramp: [0.35, 0.2], pad: 'leftX', touch: 'stick.x' },
      { channel: 'drive', keys: [['KeyW', 1], ['KeyS', -1]], ramp: [0.2, 0.1], pad: 'triggers', touch: ['lever', 'stick.y'], cone: 20 },
      { channel: 'brake', keys: [['Space', 1]], pad: 'south', touch: 'main' },
    ],
    acts: [USE],
    surfaces: [
      { slot: 'stick', kind: 'stick', label: 'Drive' },
      { slot: 'lever', kind: 'springLever', label: 'Pedal' },
    ],
    strip: [],
    dial: null,
    views: [{ id: 'chase', rig: 'chase' }],
  },
];

const ship: [ControlProfile, ControlScheme] = [
  profile('ship', [signed('rudder', 'course', 'latched'), signed('bells', 'way', 'latched')], { heading: ['setPoint', 'number'] }),
  {
    id: 'ship',
    modes: [{ id: 'steer' }],
    bind: [
      { channel: 'rudder', keys: [['KeyD', 1], ['KeyA', -1]], rate: 0.43, stops: [-1, -0.857, -0.429, 0, 0.429, 0.857, 1], pad: 'leftX', padRate: 0.43, touch: 'rudder' },
      { channel: 'bells', keys: [['KeyW', 1], ['KeyS', -1]], detents: [-1, -0.65, -0.33, 0, 0.17, 0.33, 0.5, 0.65, 1], pad: 'triggers', touch: 'lever' },
    ],
    acts: [
      { act: 'set:bells=0', key: 'KeyX', pad: 'south', touch: 'main', icon: 'stop', label: 'Stop' },
      { act: 'set:rudder=0', key: 'KeyC', pad: 'east', touch: 'rudder.centre', icon: 'centre', label: 'Midship' },
      { act: 'heading', key: 'KeyT', pad: 'north', touch: 'left2', icon: 'steady', label: 'Heading' },
    ],
    surfaces: [
      { slot: 'rudder', kind: 'slider', label: 'Rudder' },
      { slot: 'lever', kind: 'bells', label: 'Bells' },
    ],
    strip: [],
    dial: null,
    views: [{ id: 'eyes', rig: 'eyes' }],
  },
];

const jet: [ControlProfile, ControlScheme] = [
  profile('jet', [signed('power', 'power', 'latched')], {}),
  {
    id: 'jet',
    modes: [{ id: 'fly' }],
    bind: [{ channel: 'power', keys: [['ShiftLeft', 1], ['KeyZ', -1]], rate: 0.5, stops: [0], pad: 'triggers', touch: 'lever' }],
    acts: [],
    surfaces: [{ slot: 'lever', kind: 'lever', label: 'Pwr' }],
    strip: [],
    dial: null,
    views: [{ id: 'chase', rig: 'chase' }],
  },
];

const watcher: ControlScheme = {
  id: 'watcher',
  modes: [{ id: 'fly' }],
  bind: [
    { channel: 'view.x', keys: [['KeyD', 1], ['KeyA', -1]], pad: 'leftX', touch: 'stick.x' },
    { channel: 'view.speed', keys: [['ShiftLeft', 1], ['KeyZ', -1]], rate: 0.25, pad: 'triggers', touch: 'lever' },
  ],
  acts: [{ act: 'view.focus', key: 'KeyF', pad: 'west', touch: 'use', icon: 'focus', label: 'Focus' }],
  surfaces: [{ slot: 'stick', kind: 'stick', label: 'Fly' }],
  strip: [],
  dial: null,
  views: [{ id: 'free', rig: 'free' }],
};

const PLACES = { rocket, body, jeep, ship, jet } satisfies Record<string, [ControlProfile, ControlScheme]>;
export type PlaceName = keyof typeof PLACES | 'watcher';
const SCHEMES = new Map<PlaceName, Scheme>([...Object.entries(PLACES).map(([name, [, s]]) => [name as PlaceName, joinScheme(s, COMMON)] as const), ['watcher', joinScheme(watcher, COMMON)]]);

/** A phone held level: 852 x 393 points. */
export const GLASS = { width: 852, height: 393 };
const SLOTS: Record<string, [x: number, y: number, w: number, h: number]> = {
  stick: [187, 268, 112, 112],
  rudder: [187, 324, 212, 56],
  left2: [187, 260, 128, 44],
  lever: [751, 212, 56, 212],
  main: [667, 310, 96, 96],
  use: [579, 322, 68, 68],
  a: [675, 220, 64, 64],
  b: [601, 240, 64, 64],
  c: [679, 150, 64, 64],
  d: [605, 168, 64, 64],
  edge2: [751, 254, 64, 64],
  edge3: [751, 186, 64, 64],
  dial: [418, 300, 116, 116],
  strip: [426, 28, 300, 40],
  menu: [761, 28, 48, 48],
  map: [705, 28, 48, 48],
  steady: [97, 30, 64, 44],
};
/** Points from the middle of a lever that springs back to a whole push. */
export const REACH = 76;
const ROUND = new Set(['main', 'use', 'a', 'b', 'c', 'd', 'edge2', 'edge3', 'menu', 'map', 'dial']);
export const middle = (slot: string): { x: number; y: number } => ({ x: SLOTS[slot]![0], y: SLOTS[slot]![1] });

export class Player {
  readonly keyboard: Keyboard;
  readonly mouse: Mouse = createMouse();
  readonly pad: Pad = createPad();
  readonly touch: Touch = createTouch();
  readonly hands: Hands;
  now = 100;
  place: HandPlace | null = null;
  person: HandPerson | null = null;
  pointerTaken = false;
  frame: HandsFrame;
  /** Everything fired since the last `fresh()`. */
  acts: string[] = [];
  page: string[] = [];
  ticks = 0;
  /** What the pad's sticks and buttons are at; null: not plugged in. */
  stick: { axes: number[]; buttons: number[] } | null = null;

  private readonly fingers = new Map<number, { x: number; y: number }>();
  private seated = 0;

  constructor(first: 'keys' | 'pad' | 'touch' = 'keys') {
    let hands: Hands | null = null;
    this.keyboard = createKeyboard((code) => hands?.wants(code) ?? false);
    this.hands = hands = createHands({ keyboard: this.keyboard, mouse: this.mouse, pad: this.pad, touch: this.touch }, first);
    this.frame = this.hands.update(this.now, null, null);
  }

  /** Sits down (or stands up) somewhere. The page lays out the glass for it. */
  go(name: PlaceName, over: Partial<Omit<HandPlace, 'drivers'>> & { drivers?: Driver[] } = {}): this {
    const scheme = SCHEMES.get(name)!;
    const p = name === 'watcher' ? null : PLACES[name][0];
    this.place = { number: ++this.seated, profile: p, scheme, values: (p?.channels ?? []).map(() => 0), drivers: [], level: p?.assist?.default ?? '', atRest: false, has: new Set<Condition>(), ...over };
    this.person = name === 'body' ? { mode: 'stand', pitch: 0 } : null;
    this.wait(0);
    this.lay();
    return this;
  }

  /** The controls of the present mode where a phone has them. */
  lay(): void {
    const mode = this.hands.now.mode;
    if (!mode || !this.place) return;
    const controls = glassOf(mode, this.place.has).map((c): TouchControl => {
      const [x, y, w, h] = SLOTS[c.slot]!;
      return { slot: c.slot, kind: c.kind, x, y, w, h, round: ROUND.has(c.slot), sectors: c.sectors.length, ...(c.kind === 'stick' ? { zone: { x: 59, y: 56, w: 324, h: 316 } } : {}), ...(c.kind === 'springLever' ? { reach: REACH } : {}) };
    });
    this.touch.layout(GLASS.width, GLASS.height, controls);
  }

  /** Time goes by, a frame at a time (0: one frame of no length). `each` is called before every frame. */
  wait(seconds: number, each?: () => void): this {
    const frames = Math.max(1, Math.round(seconds * 60));
    for (let i = 0; i < frames; i++) {
      if (seconds > 0) this.now += 1 / 60;
      each?.();
      this.pad.read(this.stick ? [this.reading(this.stick)] : []);
      this.frame = this.hands.update(this.now, this.place, this.person, this.pointerTaken);
      for (const a of this.frame.acts) this.acts.push(a.arg?.kind === 'number' ? `${a.action} ${a.arg.value}` : a.action);
      this.page.push(...this.frame.page);
      if (this.frame.tick) this.ticks++;
    }
    return this;
  }

  /** A channel as the vehicle gets it: -1..1. */
  value(channel: string): number {
    const i = this.place!.profile!.channels.findIndex((c) => c.id === channel);
    const c = this.place!.profile!.channels[i]!;
    const n = this.frame.values[i]!;
    return c.range === 'flags' || c.range === 'angle' ? n : n / (c.range === 'signed' ? 127 : c.bits === 8 ? 255 : 65535);
  }

  fired(): string[] {
    const out = this.acts;
    this.acts = [];
    return out;
  }

  // ---- hands
  keyDown(...codes: string[]): this {
    for (const code of codes) this.keyboard.down(code, false, { shift: false, ctrl: false, alt: false, meta: false });
    return this;
  }
  keyUp(...codes: string[]): this {
    for (const code of codes) this.keyboard.up(code);
    return this;
  }
  tapKey(code: string): this {
    return this.keyDown(code).wait(1 / 60).keyUp(code).wait(1 / 60);
  }
  finger(id: number, at: string | { x: number; y: number }): this {
    const p = typeof at === 'string' ? middle(at) : at;
    this.fingers.set(id, { ...p });
    this.touch.down(id, p.x, p.y, this.now);
    return this;
  }
  /** To the right and up, in points. */
  drag(id: number, right: number, up: number): this {
    const p = this.fingers.get(id)!;
    p.x += right;
    p.y -= up;
    this.touch.move(id, p.x, p.y);
    return this;
  }
  lift(id: number): this {
    const p = this.fingers.get(id)!;
    this.touch.up(id, p.x, p.y, this.now);
    return this;
  }
  tap(at: string | { x: number; y: number }, id = 9): this {
    return this.finger(id, at).wait(0.05).lift(id).wait(1 / 60);
  }
  /** The pad as it stands: axes left x, y, right x, y with down positive, and the numbers of the buttons that are down (6, 7: triggers). */
  hold(axes: number[], ...buttons: number[]): this {
    this.stick = { axes: [...axes, 0, 0, 0, 0].slice(0, 4), buttons };
    return this;
  }
  private reading(s: { axes: number[]; buttons: number[] }): PadReading {
    return { index: 0, id: 'Xbox Wireless Controller', connected: true, mapping: 'standard', axes: s.axes, buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: s.buttons.includes(i), value: s.buttons.includes(i) ? 1 : 0 })) };
  }
}
