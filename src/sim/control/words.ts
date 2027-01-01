/**
 * A PILOT'S WORDS AND A STATION'S NUMBERS. Pages, bots and the practice session speak of a throttle of a half and of the stage
 * button; a station holds integers by its profile. Every such word goes through here, so all of them mean the same act.
 */
import type { ActionArg, ControlProfile } from '@/core/contracts/control';
import type { ControlInputs, SasMode } from '@/core/contracts/controls';
import { directionOf, directionSteps, stepsOf, valueOf } from '@/core/controls/bind';
import type { PartKey } from '@/core/contracts/ids';
import type { Vec3 } from '@/core/math/vec3';
import { partKey } from '../vessel/ids';
import { HOLD_MODES } from './machine';

/** What a seat commands besides its levers. A `portId` or `partKey` is a part key (`craftId/instanceId`). */
export type SeatCommand =
  | { kind: 'stage' }
  | { kind: 'abort' }
  | { kind: 'sas'; on: boolean }
  | { kind: 'sasMode'; mode: SasMode }
  | { kind: 'rcs'; on: boolean }
  | { kind: 'legs' }
  | { kind: 'lights' }
  | { kind: 'fineControl'; on: boolean }
  /** Whether the escape tower fires by itself. */
  | { kind: 'tower'; on: boolean }
  | { kind: 'armPort'; portId: string; armed: boolean }
  | { kind: 'undock'; portId: string }
  /** "Control from here"; null = the craft's own command part. */
  | { kind: 'controlPoint'; partKey: string | null }
  /** What prograde, normal and radial are relative to: the turning surface, or the stars. */
  | { kind: 'reference'; reference: 'surface' | 'orbit' };

export interface StationAct {
  /** Place in the profile's actions. */
  action: number;
  arg: ActionArg;
}

const keyOf = (word: string): PartKey => ({ craft: word.slice(0, word.indexOf('/')), part: word.slice(word.indexOf('/') + 1) });

const LEVERS = ['throttle', 'pitch', 'yaw', 'roll', 'slideX', 'slideY', 'slideZ'] as const;
type Lever = (typeof LEVERS)[number];

const readLever = (c: ControlInputs, lever: Lever): number => {
  if (lever === 'slideX') return c.translate.x;
  if (lever === 'slideY') return c.translate.y;
  if (lever === 'slideZ') return c.translate.z;
  return c[lever];
};

/** The hand of a station from a pilot's levers and the way their instruments hold to. Channels the words have no name for are at rest. */
export function handOf(profile: ControlProfile, levers: ControlInputs, hold: Vec3 | null): number[] {
  return profile.channels.map((c) => {
    if (c.by !== undefined) return 0;
    if (c.range === 'dir') return hold === null ? 0 : directionSteps(hold);
    const lever = LEVERS.find((id) => id === c.id);
    return lever === undefined ? 0 : stepsOf(c, Number.isFinite(readLever(levers, lever)) ? readLever(levers, lever) : 0);
  });
}

const places = new WeakMap<ControlProfile, Readonly<Record<Lever, number>>>();
/** Which channel of a profile is which lever; -1: none. */
function placesIn(profile: ControlProfile): Readonly<Record<Lever, number>> {
  let known = places.get(profile);
  if (known === undefined) {
    const at = (lever: Lever): number => profile.channels.findIndex((c) => c.id === lever);
    places.set(profile, (known = { throttle: at('throttle'), pitch: at('pitch'), yaw: at('yaw'), roll: at('roll'), slideX: at('slideX'), slideY: at('slideY'), slideZ: at('slideZ') }));
  }
  return known;
}

/** The levers a station's numbers stand for. */
export function leversOf(profile: ControlProfile, values: readonly number[]): ControlInputs {
  const place = placesIn(profile);
  const at = (lever: Lever): number => {
    const i = place[lever];
    return i < 0 ? 0 : valueOf(profile.channels[i]!, values[i]!);
  };
  return { pitch: at('pitch'), yaw: at('yaw'), roll: at('roll'), translate: { x: at('slideX'), y: at('slideY'), z: at('slideZ') }, throttle: at('throttle') };
}

/** The way a station's instruments hold to; null = they name none. */
export function holdOf(profile: ControlProfile, values: readonly number[]): Vec3 | null {
  const i = profile.channels.findIndex((c) => c.range === 'dir');
  const out = { x: 0, y: 0, z: 0 };
  return i >= 0 && directionOf(values[i]!, out) ? out : null;
}

/** By word: the handler, and the channel where one handler has several. */
const WORDS: { readonly [K in SeatCommand['kind']]: readonly [does: string, channel?: string] } = {
  stage: ['stage'],
  abort: ['abort'],
  sas: ['assist'],
  sasMode: ['switch', 'mode'],
  rcs: ['switch', 'rcs'],
  legs: ['switch', 'gear'],
  lights: ['switch', 'lights'],
  fineControl: ['switch', 'fine'],
  tower: ['switch', 'tower'],
  armPort: ['armPort'],
  undock: ['undock'],
  controlPoint: ['controlPoint'],
  reference: ['switch', 'reference'],
};

function argOf(profile: ControlProfile, c: SeatCommand): ActionArg {
  const number = (value: number): ActionArg => ({ kind: 'number', value });
  switch (c.kind) {
    case 'sas':
      return number(c.on && profile.assist ? profile.assist.levels.indexOf(profile.assist.default) : 0);
    case 'sasMode':
      return number(HOLD_MODES.indexOf(c.mode));
    case 'rcs':
    case 'fineControl':
    case 'tower':
      return number(c.on ? 1 : 0);
    case 'reference':
      return number(c.reference === 'orbit' ? 1 : 0);
    case 'armPort':
      return { kind: 'partNumber', key: keyOf(c.portId), value: c.armed ? 1 : 0 };
    case 'undock':
      return { kind: 'part', key: keyOf(c.portId) };
    case 'controlPoint':
      return c.partKey === null ? { kind: 'none' } : { kind: 'part', key: keyOf(c.partKey) };
    default:
      return { kind: 'none' };
  }
}

/** The button of a profile that a word means; null when the profile has none. */
export function actOf(profile: ControlProfile, command: SeatCommand): StationAct | null {
  const [does, channel] = WORDS[command.kind];
  const action = profile.actions.findIndex((a) => a.does === does && a.params?.['channel'] === channel);
  return action < 0 ? null : { action, arg: argOf(profile, command) };
}

/** The word for a button that was pressed; null for one the words do not have. */
export function commandOf(profile: ControlProfile, act: StationAct): SeatCommand | null {
  const def = profile.actions[act.action];
  if (def === undefined) return null;
  const kind = (Object.keys(WORDS) as SeatCommand['kind'][]).find((k) => WORDS[k][0] === def.does && WORDS[k][1] === def.params?.['channel']);
  const { arg } = act;
  const value = arg.kind === 'number' || arg.kind === 'partNumber' ? arg.value : 0;
  const key = arg.kind === 'part' || arg.kind === 'partNumber' ? partKey(arg.key.craft, arg.key.part) : '';
  switch (kind) {
    case undefined:
      return null;
    case 'sas':
      return { kind, on: value !== 0 };
    case 'sasMode': {
      const mode = HOLD_MODES[value];
      return mode === undefined ? null : { kind, mode };
    }
    case 'rcs':
    case 'fineControl':
    case 'tower':
      return arg.kind === 'number' ? { kind, on: value !== 0 } : null;
    case 'reference':
      return { kind, reference: value !== 0 ? 'orbit' : 'surface' };
    case 'armPort':
      return { kind, portId: key, armed: value !== 0 };
    case 'undock':
      return { kind, portId: key };
    case 'controlPoint':
      return { kind, partKey: arg.kind === 'none' ? null : key };
    case 'stage':
    case 'abort':
    case 'legs':
    case 'lights':
      return { kind };
  }
}
