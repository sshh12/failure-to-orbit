/**
 * What the acts of a control scheme are to the page, and what the player presses for them. Which key does what is the
 * scheme's (data/defs/schemes): here are only the page's words for it, read from the scheme, so that no text names a key
 * that does something else.
 */
import { SAS_MODES, SAS_TARGET_MODES, type ButtonAction, type SasMode, type SasTargetMode, type StickAxis } from '@/core/contracts/controls';
import { keyCap } from './labels';
import type { BoundAct, Scheme } from './schemes';

/** What the page does besides the commands of the craft: read from `FlightInputFrame.ui`. */
export type UiAction = 'ui:keyHelp' | 'ui:resetCamera' | 'ui:guide' | 'ui:autopilot' | 'ui:use';
export type PageAction = ButtonAction | UiAction;

/** The acts of the schemes by the page's own actions. */
export const ACTIONS: Readonly<Record<string, PageAction>> = {
  use: 'ui:use',
  stage: 'stage',
  abort: 'abort',
  assist: 'toggleSas',
  auto: 'ui:autopilot',
  rcs: 'toggleRcs',
  fine: 'toggleFineControl',
  gear: 'toggleLegs',
  lights: 'toggleLights',
  reference: 'toggleNavballMode',
  'set:throttle=1': 'throttleFull',
  'set:throttle=0': 'throttleCut',
  'view.map': 'toggleMap',
  'view.menu': 'flightMenu',
  'view.next': 'cycleCamera',
  'view.centre': 'ui:resetCamera',
  'view.hud': 'toggleHud',
  'view.keys': 'ui:keyHelp',
  'view.talk': 'openQuickComms',
  'view.people': 'toggleRoster',
  'view.accept': 'acceptPrompt',
  'view.target': 'cycleTarget',
  'view.guide': 'ui:guide',
  'view.screen1': 'mfdCycle:0',
  'view.screen2': 'mfdCycle:1',
  'view.screen3': 'mfdCycle:2',
  'time.slower': 'warpDown',
  'time.faster': 'warpUp',
  'time.live': 'warpStop',
};

/** The attitude holds in the order of a scheme's ring. */
export const HOLDS: readonly SasMode[] = [...SAS_MODES, ...SAS_TARGET_MODES];
const HOLD_RING = 'ring:holdMode';

/** What a hand pushes. */
export type PushAxis = StickAxis | 'throttle';

/** The channels of a rocket by the axes of its controls. */
export const AXES: readonly (readonly [channel: string, axis: StickAxis])[] = [
  ['pitch', 'pitch'],
  ['yaw', 'yaw'],
  ['roll', 'roll'],
  ['slideX', 'translateX'],
  ['slideY', 'translateY'],
  ['slideZ', 'translateZ'],
];
/** Its lever. */
export const LEVER = 'throttle';

/** What the player presses for something, in the words of what is in their hands. Null: there is nothing for it. */
export interface ControlNames {
  key(action: PageAction): string | null;
  axis(axis: PushAxis, sign: 1 | -1): string | null;
}

const actsOf = (scheme: Scheme): BoundAct[] => scheme.modes.flatMap((m, i) => m.acts.filter((a) => scheme.modes.findIndex((x) => x.acts.some((b) => b.act === a.act)) === i));

/** The keys of a scheme, by what they do. */
export function keyNames(scheme: Scheme): ControlNames {
  const keys = new Map<string, string>();
  for (const a of actsOf(scheme)) {
    const action = ACTIONS[a.act];
    if (action && a.key) keys.set(action, keyCap(a.key));
    if (a.act === HOLD_RING) for (const [code, value] of a.ring) keys.set(`sas:${HOLDS[value]}`, keyCap(code));
  }
  for (const [channel, axis] of [[LEVER, LEVER] as const, ...AXES])
    for (const b of scheme.modes.flatMap((m) => m.binds)) {
      if (b.channel !== channel) continue;
      for (const [code, value] of b.keys) {
        const what = `${axis}${value > 0 ? '+' : '-'}`;
        if (!keys.has(what)) keys.set(what, keyCap(code));
      }
    }
  return { key: (action) => keys.get(action) ?? null, axis: (axis, sign) => keys.get(`${axis}${sign > 0 ? '+' : '-'}`) ?? null };
}

/** The codes of the keys of an act. */
export const keyCodesOf = (scheme: Scheme, act: string): string[] => actsOf(scheme).flatMap((a) => (a.act === act && a.key ? [a.key] : []));

// --------------------------------------------------------------------------------------------- the reference card

/** One line of it. */
export interface KeyHelpEntry {
  group: string;
  text: string;
  keys: string[];
  /** A hold against a target: the line is for as long as the session has one to hold against (`Readouts.sasModesAvailable`). */
  sasMode?: SasTargetMode;
}

const MOVING = 'Moving';
const POWER = 'Throttle & staging';
const SYSTEMS = 'Systems';
const TIME = 'Time & navigation';
const PILOTS = 'Other pilots';
const VIEWS = 'Views';
const SCREENS = 'Cockpit displays';
const GROUPS = [MOVING, POWER, 'SAS', 'Translation', SYSTEMS, TIME, PILOTS, VIEWS, SCREENS];

/** What a push of a channel does, one way and the other. One that is not here is called by its own name. */
const PUSHES: Readonly<Record<string, readonly [group: string, up: string, down: string]>> = {
  pitch: [MOVING, 'Pitch up', 'Pitch down'],
  yaw: [MOVING, 'Yaw right', 'Yaw left'],
  roll: [MOVING, 'Roll right', 'Roll left'],
  slideX: ['Translation', 'Translate right', 'Translate left'],
  slideY: ['Translation', 'Translate forward', 'Translate back'],
  slideZ: ['Translation', 'Translate up', 'Translate down'],
  throttle: [POWER, 'Throttle up', 'Throttle down'],
  power: [MOVING, 'More power', 'Less power'],
  moveX: [MOVING, 'To the right', 'To the left'],
  moveY: [MOVING, 'Forward', 'Back'],
  moveZ: [MOVING, 'Up', 'Down'],
  steer: [MOVING, 'Steer right', 'Steer left'],
  drive: [MOVING, 'Forward', 'Back'],
  rudder: [MOVING, 'Rudder right', 'Rudder left'],
  bells: [MOVING, 'Faster', 'Slower'],
  sway: [MOVING, 'Sideways right', 'Sideways left'],
  'view.x': [MOVING, 'To the right', 'To the left'],
  'view.y': [MOVING, 'Forward', 'Back'],
  'view.z': [MOVING, 'Up', 'Down'],
  'view.speed': [MOVING, 'Faster', 'Slower'],
};

const TEXTS: Readonly<Record<string, readonly [group: string, text: string]>> = {
  use: [SYSTEMS, 'Use, sit down, get up, dock'],
  stage: [POWER, 'Fire next stage'],
  abort: [POWER, 'Abort (hold, or press twice)'],
  'set:throttle=1': [POWER, 'Full throttle'],
  'set:throttle=0': [POWER, 'Cut throttle'],
  auto: [SYSTEMS, 'Autopilot'],
  rcs: [SYSTEMS, 'RCS on / off'],
  fine: [MOVING, 'Fine control'],
  gear: [SYSTEMS, 'Landing gear'],
  lights: [SYSTEMS, 'Lights'],
  lamp: [SYSTEMS, 'Lamp'],
  helmet: [SYSTEMS, 'Helmet on / off'],
  boots: [SYSTEMS, 'Magnetic boots on / off'],
  help: [SYSTEMS, 'Ask for rescue (hold)'],
  still: [MOVING, 'Let go of every control'],
  reference: [TIME, 'Navball surface / orbit / target'],
  'view.target': [PILOTS, 'Target the next ship'],
  'view.guide': [VIEWS, 'Launch guide'],
  'view.screen1': [SCREENS, 'Left display page'],
  'view.screen2': [SCREENS, 'Centre display page'],
  'view.screen3': [SCREENS, 'Right display page'],
  'view.menu': [TIME, 'Flight menu'],
  'view.map': [VIEWS, 'Map view'],
  'view.next': [VIEWS, 'Next view'],
  'view.centre': [VIEWS, 'Reset camera'],
  'view.hud': [VIEWS, 'Hide / show HUD'],
  'view.keys': [VIEWS, 'Key help'],
  'view.talk': [PILOTS, 'Say something'],
  'view.people': [PILOTS, 'Who is online'],
  'view.accept': [PILOTS, 'Accept an invitation'],
  'time.slower': [TIME, 'Slower time warp'],
  'time.faster': [TIME, 'Faster time warp'],
  'time.live': [TIME, 'Stop time warp'],
};

const SAS_LABEL: Readonly<Record<SasMode, string>> = {
  stability: 'Stability',
  prograde: 'Prograde',
  retrograde: 'Retrograde',
  normal: 'Normal',
  antinormal: 'Anti-normal',
  radialOut: 'Radial out',
  radialIn: 'Radial in',
  maneuver: 'Maneuver',
  target: 'Target',
  antiTarget: 'Anti-target',
  portAlign: 'Port alignment',
};

const upper = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

export interface KeyHelpOptions {
  /** The page has a flight menu; without one its key is a pause. */
  menu: boolean;
  /** Acts of the scheme whose work is there; absent: all of them. */
  does?(act: string): boolean;
}

/** The reference card of a scheme: every key it has and what it does. */
export function keyHelpEntries(scheme: Scheme, o: KeyHelpOptions): KeyHelpEntry[] {
  const lines = new Map<string, KeyHelpEntry>();
  const line = (group: string, text: string, code: string, sasMode?: SasTargetMode): void => {
    const known = lines.get(`${group}/${text}`);
    if (!known) lines.set(`${group}/${text}`, { group, text, keys: [keyCap(code)], ...(sasMode ? { sasMode } : {}) });
    else if (!known.keys.includes(keyCap(code))) known.keys.push(keyCap(code));
  };
  for (const b of scheme.modes.flatMap((m) => m.binds)) {
    const [group, up, down] = PUSHES[b.channel] ?? [MOVING, upper(b.flag === null || b.flag === 'on' ? b.channel : b.flag), ''];
    for (const [code, value] of b.keys) line(group, value > 0 || down === '' ? up : down, code);
  }
  const acts = actsOf(scheme);
  const holds = acts.some((a) => a.act === HOLD_RING);
  for (const a of acts) {
    // (Another mode is for thumbs and pads: the keys have everything at once.)
    if (a.act === 'mode.next' || (o.does && !o.does(a.act))) continue;
    if (a.act === HOLD_RING) {
      for (const [code, value] of a.ring) {
        const mode = HOLDS[value]!;
        line('SAS', `Hold ${SAS_LABEL[mode]}`, code, SAS_TARGET_MODES.find((m) => m === mode));
      }
    } else if (a.key) {
      // (What steadies a craft without holds has the scheme's own word.)
      const [group, text] = a.act === 'assist' && holds ? ['SAS', 'SAS on / off'] : (TEXTS[a.act] ?? [SYSTEMS, a.label]);
      line(group, a.act === 'view.menu' && !o.menu ? 'Pause' : text, a.key);
    }
  }
  return [...lines.values()].sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group));
}
