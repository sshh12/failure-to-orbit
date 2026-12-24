/**
 * A scheme made ready for the hands: its own acts and those every scheme has, taken apart by mode, with the codes of the
 * glass read once. What a scheme may say is `ControlScheme`; whether a file says it rightly is the loader's to judge.
 */
import type { Act, Bind, ByMode, ControlScheme, PadAxis, PadButton, Surface } from '@/core/contracts/control';
import type { TouchKind } from './devices/touch';

/** A place on the glass and what of it is meant: `stick.x`, `lever`, `a.slide`; `edge3-edge2` is one button against another. */
export interface GlassCode {
  slot: string;
  part: string | null;
  against: string | null;
}

export interface BoundChannel {
  channel: string;
  /** Name of the bit when the bind moves one of a `flags` channel. */
  flag: string | null;
  keys: readonly (readonly [code: string, value: number])[];
  pad: PadAxis | null;
  touch: readonly GlassCode[];
  /** Seconds to full and back. */
  ramp: readonly [number, number];
  rate: number | null;
  padRate: number | null;
  stops: readonly number[];
  detents: readonly number[] | null;
  look: 'x' | 'y' | null;
  /** Radians about the other axis in which this one is 0. */
  cone: number;
}

export interface BoundAct {
  act: string;
  key: string | null;
  ring: readonly (readonly [code: string, value: number, label: string])[];
  pad: PadButton | null;
  /** The pad's button has another act for a press: this one is for holding it. */
  padHeld: boolean;
  /** Slot (with its part, as written) or 'sheet'. */
  touch: string | null;
  on: NonNullable<Act['on']>;
  icon: string;
  label: string;
  show: string | null;
}

export interface SchemeMode {
  id: string;
  while: readonly string[] | null;
  binds: readonly BoundChannel[];
  acts: readonly BoundAct[];
  surfaces: readonly { slot: string; kind: TouchKind; label: string }[];
  /** What each key, pad button or axis and slot is for. Where two modes say the same, what is held goes on. */
  meaning: ReadonlyMap<string, string>;
}

export interface Scheme {
  id: string;
  capture: boolean;
  modes: readonly SchemeMode[];
  strip: readonly string[];
  dial: string | null;
  views: ControlScheme['views'];
}

/** A control that stands on the glass now. Where its slot lies is the page's. */
export interface GlassControl {
  slot: string;
  kind: TouchKind;
  label: string;
  icon: string | null;
  /** The act a press of it is; null when it moves channels. */
  act: string | null;
  sectors: readonly string[];
}

const isByMode = <T>(v: ByMode<T>): v is Record<string, T> => typeof v === 'object' && v !== null && !Array.isArray(v);
const at = <T>(v: ByMode<T> | undefined, mode: string): T | null => (v === undefined ? null : isByMode(v) ? (v[mode] ?? null) : v);

export function glassCode(code: string): GlassCode {
  const [plus, minus] = code.split('-');
  if (minus !== undefined) return { slot: plus!, part: null, against: minus };
  const [slot, part] = code.split('.');
  return { slot: slot!, part: part ?? null, against: null };
}

/** The buttons and sticks of a pad behind the name of an axis. */
const PARTS: Readonly<Record<string, readonly string[]>> = { triggers: ['leftTrigger', 'rightTrigger'], bumpers: ['leftBumper', 'rightBumper'] };
export const padParts = (axis: PadAxis): readonly string[] => PARTS[axis] ?? [axis];

function bindOf(b: Bind, mode: string): BoundChannel {
  const [channel, flag] = b.channel.startsWith('view.') ? [b.channel, null] : (b.channel.split('.') as [string, string?]);
  const touch = at<string | string[]>(b.touch, mode);
  return {
    channel,
    flag: flag ?? null,
    keys: at(b.keys, mode) ?? [],
    pad: at(b.pad, mode),
    touch: touch === null ? [] : [touch].flat().map(glassCode),
    ramp: b.ramp ?? [0, 0],
    rate: b.rate ?? null,
    padRate: b.padRate ?? null,
    stops: b.stops ?? [],
    detents: b.detents ?? null,
    look: b.look ?? null,
    cone: ((b.cone ?? 0) * Math.PI) / 180,
  };
}

function actOf(a: Act, mode: string): BoundAct {
  const [pad, held] = (at(a.pad, mode)?.split(':') ?? [null]) as [PadButton | null, string?];
  return { act: a.act, key: a.key ?? null, ring: a.ring ?? [], pad, padHeld: held === 'hold', touch: at(a.touch, mode), on: a.on ?? 'press', icon: a.icon, label: a.label, show: a.show ?? null };
}

function surfacesOf(surfaces: readonly Surface[], mode: string): SchemeMode['surfaces'][number][] {
  return surfaces.flatMap((s) => {
    const kind = at(s.kind, mode);
    return kind && (s.mode === undefined || s.mode === mode) ? [{ slot: s.slot, kind, label: at(s.label, mode) ?? '' }] : [];
  });
}

const word = (id: string): string => (id.charAt(0).toUpperCase() + id.slice(1)).slice(0, 7);
/** The places a bind uses. The free screen is none. */
const slotsOf = (b: BoundChannel): string[] => b.touch.flatMap((t) => [t.slot, t.against]).filter((s): s is string => s !== null && s !== 'look');

/** `common`: what every scheme has besides its own (map, menu, time ...). */
export function joinScheme(scheme: ControlScheme, common: ControlScheme): Scheme {
  const everywhere = common.modes[0]?.id ?? '';
  return {
    id: scheme.id,
    capture: scheme.pointer === 'capture',
    strip: scheme.strip,
    dial: scheme.dial,
    views: scheme.views,
    modes: scheme.modes.map((m): SchemeMode => {
      const binds = [...scheme.bind.map((b) => bindOf(b, m.id)), ...common.bind.map((b) => bindOf(b, everywhere))];
      const acts = [...scheme.acts.map((a) => actOf(a, m.id)), ...common.acts.map((a) => actOf(a, everywhere))];
      const surfaces = [...surfacesOf(scheme.surfaces, m.id), ...surfacesOf(common.surfaces, everywhere)];
      // A place that only a bind names is a button with the channel's own word. (A bit called 'on' says less than its channel.)
      for (const b of binds) for (const slot of slotsOf(b)) if (!surfaces.some((s) => s.slot === slot) && !acts.some((a) => a.touch === slot)) surfaces.push({ slot, kind: 'button', label: word(b.flag === null || b.flag === 'on' ? b.channel : b.flag) });
      const meaning = new Map<string, string>();
      for (const b of binds) {
        const what = b.flag ? `${b.channel}.${b.flag}` : b.channel;
        for (const [code] of b.keys) meaning.set(code, what);
        if (b.pad) for (const part of padParts(b.pad)) meaning.set(part, what);
        for (const t of b.touch) for (const slot of [t.slot, t.against]) if (slot) meaning.set(slot, `${meaning.get(slot) ?? ''} ${t.part ?? ''}=${what}`);
      }
      for (const a of acts) {
        if (a.key) meaning.set(a.key, a.act);
        for (const [code] of a.ring) meaning.set(code, a.act);
        if (a.pad && !a.padHeld) meaning.set(a.pad, a.act);
        if (a.touch && a.touch !== 'sheet' && !a.touch.includes('.')) meaning.set(a.touch, a.act);
      }
      return { id: m.id, while: m.while ?? null, binds, acts, surfaces, meaning };
    }),
  };
}

/**
 * What stands on the glass: the surfaces of the mode and a button for every act and bind with a slot of its own. `has`:
 * conditions an act may ask for with `show`. `moves`: channels that move something on this craft; a control whose channels all
 * move nothing is left out.
 */
export function glassOf(mode: SchemeMode, has: ReadonlySet<string>, moves: (channel: string) => boolean = () => true): GlassControl[] {
  const out = new Map<string, GlassControl>();
  const use = new Map<string, boolean>();
  for (const b of mode.binds) for (const slot of slotsOf(b)) use.set(slot, (use.get(slot) ?? false) || moves(b.channel));
  for (const s of mode.surfaces) if (use.get(s.slot) !== false) out.set(s.slot, { ...s, icon: null, act: null, sectors: [] });
  for (const a of mode.acts) {
    if (!a.touch || a.touch === 'sheet' || a.touch.includes('.') || (a.show && !has.has(a.show))) continue;
    // The scheme's own word for the place, and what stands there, are above the act's.
    const surface = out.get(a.touch);
    out.set(a.touch, { slot: a.touch, kind: a.ring.length > 0 ? 'ring' : (surface?.kind ?? 'button'), label: surface?.label || a.label, icon: a.icon, act: a.act, sectors: a.ring.map(([, , label]) => label) });
  }
  return [...out.values()];
}
