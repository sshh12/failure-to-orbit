/**
 * STATIONS: what the hands at a wheel, a stick or a console ask of the craft, and what its modules get of it.
 *
 * A seat of a part names a control profile; whoever sits there has a `StationRuntime` on that part. Samples write what is asked;
 * between them and the modules stands the profile's law, stepped thirty times a second on both sides. Each group of channels has
 * one driver: a hand, the assist, or a plan (a goal that flies). A hand takes a group by moving it and gives it back by letting
 * go; a plan gets one only by engaging.
 */
import type { ChannelDef, ControlProfile, Driver } from '@/core/contracts/control';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { fullSteps, valueOf } from '@/core/controls/bind';
import { numberedProfiles } from '@/core/defs/controls';
import type { ChannelSource } from '../modules';
import { nameOfPart } from '../vessel/ids';
import { nameStations } from '../vessel/stationState';
import type { PartRuntime, StationRuntime, Vessel } from '../vessel/types';
import { lawOf } from './laws';
import { machineLevel, machineOf } from './machine';
import { assistView, type Frames } from './view';

/** A channel is moved when it is this far from its rest: less is a worn stick. */
const EDGE = 0.05;
/** Seconds past the edge until the hand has the group, and seconds at rest until the assist has it again. */
const TAKE = 0.15;
const LET_GO = 0.25;
/** Seconds in which the second press must come where a plan asks for one. */
const SECOND_PRESS = 5;
/** Sums of thirtieths are held against these. */
const TINY = 1e-9;
/** `touch` of a group whose first press was heard and is still held: it counts again once it was let go. */
const HEARD = Infinity;
/** `touch` of a plan's group of whose levers these hands have said nothing yet: wherever they say first is rest, and no move. */
const UNSEEN = -Infinity;

export interface Profile {
  readonly def: ControlProfile;
  /** `Controls.profile`. */
  readonly number: number;
  readonly groups: readonly string[];
  /** By channel: its group. */
  readonly groupOf: readonly number[];
  /** The channel that is the way its instruments hold to; -1: none. */
  readonly direction: number;
}
export type Profiles = ReadonlyMap<string, Profile>;

const profilesOf = new WeakMap<object, Profiles>();
const NONE: Profiles = new Map();

/** The profiles of a library with their numbers, worked out once. */
export function controlProfiles(defs: DefLibrary): Profiles {
  if (!defs.controls) return NONE;
  let known = profilesOf.get(defs.controls);
  if (known === undefined) {
    known = new Map(
      numberedProfiles(defs).map((def, number) => {
        const groups = [...new Set(def.channels.map((c) => c.group))];
        return [def.id, { def, number, groups, groupOf: def.channels.map((c) => groups.indexOf(c.group)), direction: def.channels.findIndex((c) => c.range === 'dir') }];
      }),
    );
    profilesOf.set(defs.controls, known);
  }
  return known;
}

/** A place to sit. */
export interface Place {
  readonly item: string;
  /** Null: a passenger's. */
  readonly profile: string | null;
  /** The whole vessel is steered from here. */
  readonly helm: boolean;
}

/** The one place of a command module without seats: whoever flies it is not aboard. */
const REMOTE = 'command';
const places = new WeakMap<PartDef, readonly Place[]>();

/** Where one can sit in a part: the stations of its form, else the seats of its command module. */
export function placesOf(def: PartDef): readonly Place[] {
  let known = places.get(def);
  if (known === undefined) {
    known = (def.form?.stations ?? []).map((s) => ({ item: s.id, profile: s.profile, helm: s.helm }));
    if (known.length === 0) {
      for (const m of def.modules) {
        if (m.type !== 'command') continue;
        const items = m.seats.length > 0 ? m.seats.map((s) => s.id) : [REMOTE];
        known = items.map((item) => ({ item, profile: m.profile ?? null, helm: true }));
        break;
      }
    }
    places.set(def, known);
  }
  return known;
}

/** Somebody sits in the part itself: who flies a craft without a seat does it from elsewhere. */
export const isAboard = (part: PartRuntime): boolean => part.stations?.some((s) => s.manned && s.station !== REMOTE) === true;

/** The profile a station is flown by; null for a passenger's place, or none of that name. */
export function profileAt(part: PartRuntime, item: string, profiles: Profiles): Profile | null {
  const id = placesOf(part.def).find((p) => p.item === item)?.profile ?? null;
  return id === null ? null : (profiles.get(id) ?? null);
}

export function stationOn(part: PartRuntime, item: string): StationRuntime | null {
  const all = part.stations;
  if (all === undefined) return null;
  for (let i = 0; i < all.length; i++) if (all[i]!.station === item) return all[i]!;
  return null;
}

const zeros = (n: number): number[] => new Array<number>(n).fill(0);

/** The integer a channel stands at where nobody is: some brake. */
const alone = (c: ChannelDef): number => (c.unmanned === 'full' ? fullSteps(c) : 0);

/** Somebody sits down: the station as it was left, or a new one with everything at rest. */
export function man(vessel: Vessel, part: PartRuntime, item: string, profile: Profile): StationRuntime {
  const had = stationOn(part, item);
  if (had !== null) return seated(vessel, part, had, profile);
  const n = profile.def.channels.length;
  const { assist } = profile.def;
  const s: StationRuntime = {
    key: nameOfPart(vessel, vessel.parts.indexOf(part)),
    station: item,
    controls: { profile: profile.number, values: zeros(n) },
    applied: profile.def.channels.map(alone),
    level: assist?.default ?? '',
    drivers: profile.groups.map((): Driver => 'assist'),
    setPoints: [],
    memory: Object.fromEntries((assist ? lawOf(assist.law).memory : []).map((name) => [name, 0])),
    touch: zeros(profile.groups.length),
    goal: null,
    confirm: false,
    hand: zeros(n),
    still: zeros(n),
    warned: 0,
    manned: true,
  };
  part.stations = [...(part.stations ?? []), s].sort((a, b) => (a.station < b.station ? -1 : 1));
  return seated(vessel, part, s, profile);
}

function seated(vessel: Vessel, part: PartRuntime, s: StationRuntime, profile: Profile): StationRuntime {
  s.manned = true;
  // New hands find the levers as they stand and have moved none.
  profile.def.channels.forEach((c, i) => {
    if (c.by === undefined) s.hand[i] = s.still[i] = c.rest === 'latched' ? s.controls.values[i]! : 0;
  });
  s.drivers.forEach((driver, g) => void (s.touch[g] = driver === 'plan' ? UNSEEN : 0));
  shown(vessel, part, s, profile);
  answer(s, profile);
  return s;
}

/** A station nobody sits at holds something: a plan flies it, or it was left set. */
const holds = (s: StationRuntime): boolean => s.goal !== null || s.setPoints.length > 0;

/**
 * Somebody gets up, and each channel does what its profile says of a station without hands. `closed`: they leave the craft for good, and
 * what they would have left as it was goes to rest too. A plan flies on either way.
 */
export function leave(part: PartRuntime, s: StationRuntime, profile: Profile, closed: boolean): void {
  s.manned = false;
  s.warned = 0;
  let kept = holds(s);
  profile.def.channels.forEach((c, i) => {
    const g = profile.groupOf[i]!;
    s.hand[i] = 0;
    s.touch[g] = 0;
    if (c.by !== undefined || s.drivers[g] === 'plan') return;
    s.drivers[g] = 'assist';
    if (closed || c.unmanned !== 'hold') s.controls.values[i] = alone(c);
    s.still[i] = s.controls.values[i]!;
    if (s.controls.values[i] !== alone(c)) kept = true;
  });
  answer(s, profile);
  if (kept) return;
  const left = part.stations!.filter((x) => x !== s);
  if (left.length > 0) part.stations = left;
  else delete part.stations;
}

/** A vessel comes in from where nobody sat in it: what hands held is let go, what a plan holds stays. */
export function unman(vessel: Vessel, profiles: Profiles): void {
  for (const part of vessel.parts) {
    for (const s of part.stations ?? []) {
      const profile = profileAt(part, s.station, profiles);
      // (A profile that is another one now has other channels: nothing of what was set means anything in it.)
      if (profile === null || profile.def.channels.length !== s.controls.values.length || profile.number !== s.controls.profile) part.stations = part.stations!.filter((x) => x !== s);
      else if (s.manned) leave(part, s, profile, true);
    }
    if (part.stations?.length === 0) delete part.stations;
  }
}

/** The integers of a sample as a channel can hold them; what is no number is neutral. */
function within(profile: Profile, i: number, x: number | undefined): number {
  const c = profile.def.channels[i]!;
  const full = fullSteps(c);
  const n = Number.isFinite(x) ? Math.round(x!) : 0;
  return Math.min(full, Math.max(c.range === 'signed' ? -full : 0, n)) || 0;
}

/**
 * A sample of the hands, or of the plan. Hands write every group a plan does not have, and what they ask of the others waits for
 * the take-over; a plan writes its own groups only. Neither reaches a switch.
 */
export function sample(s: StationRuntime, profile: Profile, values: readonly number[], byPlan: boolean): void {
  profile.def.channels.forEach((c, i) => {
    if (c.by !== undefined) return;
    const planned = s.drivers[profile.groupOf[i]!] === 'plan';
    const n = within(profile, i, values[i]);
    if (!byPlan) s.hand[i] = n;
    if (planned === byPlan) s.controls.values[i] = n;
  });
  if (!byPlan)
    for (let g = 0; g < s.touch.length; g++) {
      if (s.touch[g] !== UNSEEN) continue;
      s.touch[g] = 0;
      settleLevers(s, profile, g);
    }
  answer(s, profile);
}

/** What the hands themselves ask: what is asked, but where they stand themselves of a group a plan has. As a sample it changes nothing. */
export const handsAt = (s: StationRuntime, profile: Profile): number[] => s.controls.values.map((asked, i) => (s.drivers[profile.groupOf[i]!] === 'plan' ? s.hand[i]! : asked));

/**
 * Nobody has been heard for a while: the sticks are let go, or the levers closed. What a plan has it flies on, and whoever is heard
 * again takes nothing from it by where their levers stand.
 */
export function handsOff(s: StationRuntime, profile: Profile, rest: 'spring' | 'latched'): void {
  const planned = (i: number): boolean => s.drivers[profile.groupOf[i]!] === 'plan';
  const values = handsAt(s, profile).map((x, i) => {
    const c = profile.def.channels[i]!;
    return c.rest === rest && c.range !== 'dir' && !(rest === 'latched' && planned(i)) ? 0 : x;
  });
  sample(s, profile, values, false);
  s.drivers.forEach((driver, g) => {
    if (driver === 'plan') s.touch[g] = UNSEEN;
  });
}

/** A goal takes the groups named (bits, in the profile's order), or lets go of all it has (`goal` null). What the assist was to keep is of whoever flew it: it goes with them. */
export function engage(s: StationRuntime, profile: Profile, goal: string | null, groups: number, confirm: boolean): void {
  if (s.goal !== goal) s.setPoints = [];
  s.goal = goal;
  s.confirm = goal !== null && confirm;
  s.warned = 0;
  profile.groups.forEach((_, g) => {
    const wanted = goal !== null && Math.floor(groups / 2 ** g) % 2 === 1;
    if (!wanted && s.drivers[g] !== 'plan') return;
    if (!wanted || s.touch[g] !== UNSEEN) s.touch[g] = 0;
    s.drivers[g] = wanted ? 'plan' : 'assist';
    profile.def.channels.forEach((c, i) => {
      if (profile.groupOf[i] !== g || c.by !== undefined) return;
      // A lever is where the plan left it, or where a hand that was just taking it has put it; a stick is where the hand is.
      if (!wanted && (c.rest === 'spring' || (c.range !== 'dir' && offRest(s, c, i, EDGE)))) s.controls.values[i] = s.hand[i]!;
      else if (!wanted) s.hand[i] = s.controls.values[i]!;
      s.still[i] = c.rest === 'latched' ? s.hand[i]! : 0;
    });
  });
  answer(s, profile);
}

const offRest = (s: StationRuntime, c: ChannelDef, i: number, by: number): boolean => Math.abs(valueOf(c, s.hand[i]!) - valueOf(c, s.still[i]!)) > by;

/** Some channel of the group is off its rest. A direction is no lever: it takes nothing over. */
function moved(s: StationRuntime, profile: Profile, g: number, latched: boolean): boolean {
  const { channels } = profile.def;
  for (let i = 0; i < channels.length; i++) {
    const c = channels[i]!;
    if (profile.groupOf[i] !== g || c.range === 'dir' || c.by !== undefined || (c.rest === 'latched' && !latched)) continue;
    if (offRest(s, c, i, latched ? EDGE : 0)) return true;
  }
  return false;
}

function settleLevers(s: StationRuntime, profile: Profile, g: number): void {
  profile.def.channels.forEach((c, i) => {
    if (profile.groupOf[i] === g && c.rest === 'latched') s.still[i] = s.hand[i]!;
  });
}

/** Taking over and letting go, one group. */
function handOver(s: StationRuntime, profile: Profile, g: number, dt: number): void {
  if (s.touch[g] === UNSEEN) return;
  if (s.drivers[g] === 'hand') {
    if (moved(s, profile, g, true)) {
      s.touch[g] = 0;
      settleLevers(s, profile, g);
      return;
    }
    // Without its law there is no assist to give it back to.
    if (moved(s, profile, g, false) || machineDirect(s, profile)) {
      s.touch[g] = 0;
      return;
    }
    s.touch[g] = s.touch[g]! - dt;
    if (s.touch[g]! > -LET_GO + TINY) return;
    s.touch[g] = 0;
    s.drivers[g] = 'assist';
    settleLevers(s, profile, g);
    return;
  }
  if (!moved(s, profile, g, true)) {
    s.touch[g] = 0;
    return;
  }
  if (s.touch[g] === HEARD) return;
  s.touch[g] = s.touch[g]! + dt;
  if (s.touch[g]! < TAKE - TINY) return;
  if (s.drivers[g] === 'plan' && s.confirm && s.warned <= 0) {
    s.warned = SECOND_PRESS;
    s.touch[g] = HEARD;
    settleLevers(s, profile, g);
    return;
  }
  s.touch[g] = 0;
  s.warned = 0;
  s.drivers[g] = 'hand';
  profile.def.channels.forEach((c, i) => {
    if (profile.groupOf[i] === g && c.by === undefined) s.controls.values[i] = s.hand[i]!;
  });
  settleLevers(s, profile, g);
}

const machineDirect = (s: StationRuntime, profile: Profile): boolean => profile.def.assist === null || s.level === profile.def.assist.levels[0];

/** A switch of the machine is shown at every station as the machine has it, whoever threw it. */
function shown(vessel: Vessel, part: PartRuntime, s: StationRuntime, profile: Profile): void {
  profile.def.channels.forEach((c, i) => {
    if (c.by === 'act') s.controls.values[i] = machineOf(c.id)?.read(vessel, part.craft, fullSteps(c)) ?? s.controls.values[i]!;
  });
  const { assist } = profile.def;
  if (assist) s.level = machineLevel(vessel, assist, s.level);
}

/** Every station of a vessel shows the machine as it is now (after an act). */
export function showSwitches(vessel: Vessel, profiles: Profiles): void {
  for (const part of vessel.parts) {
    if (part.stations === undefined) continue;
    for (const s of part.stations) {
      const profile = profileAt(part, s.station, profiles);
      if (profile === null) continue;
      shown(vessel, part, s, profile);
      answer(s, profile);
    }
  }
}

/** The law of the station adds to what is asked, and answers at the control tick only. */
function answersLater(s: StationRuntime, { def: { assist } }: Profile): boolean {
  const law = assist && lawOf(assist.law);
  return law !== null && law.memory.length > 0 && !(law.plain?.includes(s.level) ?? false);
}

/** Somebody holds a stick or a pedal off its rest where that is answered later. */
export function awaitsLaw(vessel: Vessel, profiles: Profiles): boolean {
  for (const part of vessel.parts) {
    if (part.stations === undefined) continue;
    for (const s of part.stations) {
      const profile = s.manned || s.goal !== null ? profileAt(part, s.station, profiles) : null;
      if (profile !== null && answersLater(s, profile) && profile.def.channels.some((c, i) => c.rest === 'spring' && c.by === undefined && s.controls.values[i] !== 0)) return true;
    }
  }
  return false;
}

/**
 * What is asked is answered at once where the law adds nothing to it; elsewhere it is stepped at the control tick only. A switch of the
 * machine is never a law's: what a module listens to changes with it, or the module would set it back until then.
 */
function answer(s: StationRuntime, profile: Profile): void {
  const { channels } = profile.def;
  const stepped = answersLater(s, profile);
  for (let i = 0; i < channels.length; i++) if (!stepped || machineOf(channels[i]!.id) !== null) s.applied[i] = s.controls.values[i]!;
}

/** Once a control tick: a hand that has moved long enough takes over, one that has let go long enough gives back. */
export function handOverAll(s: StationRuntime, profile: Profile, dt: number): void {
  if (s.warned > 0) s.warned = Math.max(0, s.warned - dt);
  if (s.manned) for (let g = 0; g < profile.groups.length; g++) handOver(s, profile, g, dt);
}

/** A lever that the assist has put elsewhere is where the next hand finds it. One that a hand is taking just now is that hand's. */
function follow(s: StationRuntime, profile: Profile, stood: readonly number[]): void {
  profile.def.channels.forEach((c, i) => {
    const g = profile.groupOf[i]!;
    if (c.rest !== 'latched' || c.by !== undefined || s.controls.values[i] === stood[i] || s.drivers[g] !== 'assist' || s.touch[g] !== 0) return;
    s.hand[i] = s.still[i] = s.controls.values[i]!;
  });
}

/** Once a control tick, before the vessel is stepped: who drives, then what the modules get. */
export function stepStations(vessel: Vessel, env: () => VesselEnvironment, profiles: Profiles, frames: Frames, dt: number): void {
  nameStations(vessel);
  for (let i = 0; i < vessel.parts.length; i++) {
    const part = vessel.parts[i]!;
    if (part.stations === undefined) continue;
    for (const s of part.stations) {
      const profile = profileAt(part, s.station, profiles);
      if (profile === null) continue;
      handOverAll(s, profile, dt);
      shown(vessel, part, s, profile);
      const { assist } = profile.def;
      const law = assist ? lawOf(assist.law) : null;
      if (law === null) answer(s, profile);
      else {
        const stood = s.controls.values.slice();
        law.step(s, assistView(vessel, part.craft, profile.def, env, frames, dt), s.applied);
        follow(s, profile, stood);
      }
    }
  }
}

/** Its law flies the craft by itself: it remembers, and the station has no direction for the vessel's own attitude hold, which would add to it else. */
const answersItself = ({ def, direction }: Profile): boolean => def.assist !== null && lawOf(def.assist.law).memory.length > 0 && direction < 0;

/** Where a channel of a craft stands at whose stations nobody is. */
function restOf(vessel: Vessel, profiles: Profiles, craft: number, channel: string): number {
  for (const { craft: of, def } of vessel.parts) {
    if (of !== craft) continue;
    for (const { profile } of placesOf(def)) {
      const c = profile === null ? undefined : profiles.get(profile)?.def.channels.find(({ id }) => id === channel);
      if (c !== undefined) return valueOf(c, alone(c));
    }
  }
  return 0;
}

/**
 * WHERE A MODULE'S CHANNEL STANDS, of the stations that have it: at the helm when that is of the module's own craft, else at a manned
 * one of the craft, else at the helm of another craft, else at one of the craft that was left set, else as where nobody is. `helm`: the
 * station that steers; `lever`: what the vessel's own steering makes of a channel of the helm (its attitude hold among it), undefined
 * for any other. Not asked of a helm whose law flies by itself.
 */
export function channelsAt(vessel: Vessel, profiles: Profiles, helm: StationRuntime | null, lever: (channel: string) => number | undefined): ChannelSource {
  return (at, channel) => {
    let left: number | null = null;
    let mate: number | null = null;
    let steer: number | null = null;
    for (const part of vessel.parts) {
      if (part.stations === undefined) continue;
      for (const s of part.stations) {
        const profile = profileAt(part, s.station, profiles);
        const i = profile === null ? -1 : profile.def.channels.findIndex((c) => c.id === channel);
        if (i < 0) continue;
        const c = profile!.def.channels[i]!;
        // (A car left with its lamps on stands on its brakes like any other. A plan has them itself.)
        const value = valueOf(c, s.manned || s.goal !== null ? s.applied[i]! : alone(c) || s.applied[i]!);
        const own = part.craft === at.craft;
        if (s === helm) {
          steer = (answersItself(profile!) ? undefined : lever(channel)) ?? value;
          if (own) return steer;
        } else if (own && s.manned) mate ??= value;
        else if (own) left ??= value;
      }
    }
    return mate ?? steer ?? left ?? lever(channel) ?? restOf(vessel, profiles, at.craft, channel);
  };
}
