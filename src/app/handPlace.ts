/**
 * THE PLACE THE HANDS ARE AT, as the snapshot has it: the craft the player flies, the station they sit in, or their own body on
 * its feet, each with its control profile and scheme. Pure: what the keys mean, which views there are and what the HUD reads
 * all follow from it, and nothing of it is ahead of what the session has said.
 */
import type { ControlProfile, Driver } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { looksOn } from '@/camera';
import { numberedProfiles, personRulesOf, profileOf } from '@/core/defs/controls';
import { ACTIONS, isFlown, LEVER_STEPS } from '@/input';
import type { Condition, HandPerson, HandPlace } from '@/input/hands';
import { joinScheme, type Scheme } from '@/input/schemes';

/** What a craft is flown by whose snapshot states no station. */
const CRAFT_PROFILE = 'rocket';
const COMMON = 'common';
const WATCHER = 'observer';

export type SeatKind =
  /** A craft is flown by the page's own commands. */
  | 'craft'
  /** Something else is worked from its seat: a wheel, a helm, a yoke. */
  | 'station'
  /** On their feet, or riding along without anything in the hands. */
  | 'body'
  /** Nobody: a camera that only looks on. */
  | 'watcher'
  /** Nowhere: the picture, the map and the clock are all there is. */
  | 'none';

export interface Seat {
  kind: SeatKind;
  place: HandPlace;
  person: HandPerson | null;
}

export interface SeatState {
  /** Where the craft's lever was left, 0..1. */
  lever: number;
  /** A pilot of the page has the craft. */
  planned: boolean;
  /** Nobody's hands count: the ship is lost, or the flight stands still. */
  idle: boolean;
}

export interface HandPlaces {
  at(s: SimSnapshot, now: SeatState): Seat;
  /** The scheme of a craft that is flown: what the keys are called by before anybody sits anywhere. */
  readonly craft: Scheme;
  /** The number a profile has on the wire. */
  numberOf(profile: ControlProfile): number;
}

/** What only a camera that flies by itself does (lookingOn.ts). */
const CAMERA: ReadonlySet<string> = new Set(['view.focus', 'view.follow', 'view.keep', 'view.back']);

/** Something answers an act at a place: the page, the ship that is flown, or what is sat in. */
export function answers(seat: Seat | null, act: string): boolean {
  if (seat?.kind === 'watcher' && CAMERA.has(act)) return true;
  if (seat === null || seat.kind === 'craft' || act === 'use' || /^(view|time)\./.test(act)) return act in ACTIONS || act === 'ring:holdMode';
  if (act.startsWith('set:')) return true;
  const action = seat.place.profile?.actions.find((a) => a.id === act);
  return action !== undefined && (action.arg === 'none' || action.does === 'assist');
}

export function createHandPlaces(defs: DefLibrary): HandPlaces {
  const common = defs.schemes![COMMON]!;
  // (The hands go by the scheme's own object: the same place has the same one in every frame.)
  const schemes = new Map<string, Scheme>([[COMMON, joinScheme({ ...common, bind: [], acts: [], surfaces: [] }, common)]]);
  const schemeOf = (id: string): Scheme => {
    let scheme = schemes.get(id);
    if (!scheme) schemes.set(id, (scheme = joinScheme(defs.schemes![id]!, common)));
    return scheme;
  };
  const craft = profileOf(defs, CRAFT_PROFILE);
  const numbered = numberedProfiles(defs);

  let was = '';
  let number = 0;
  const numberFor = (id: string): number => (id === was ? number : ((was = id), ++number));

  const groupsOf = (p: ControlProfile): number => new Set(p.channels.map((c) => c.group)).size;

  const flown = (s: SimSnapshot, profile: ControlProfile, { lever, planned }: SeatState): Seat => {
    const has = new Set<Condition>();
    if (s.readouts.legsDeployed !== null) has.add('gear');
    if (s.staging.nextStage < s.staging.stages.length) has.add('stages').add('abortable');
    const driver: Driver = planned ? 'plan' : 'hand';
    const asked = planned ? s.appliedControls.throttle : lever;
    // (By the pilot's own craft: docking and coming apart change the vessel's name, not whose seat it is.)
    const ship = s.vessels.find((v) => v.id === s.activeVesselId)?.helm?.craftId ?? s.activeVesselId;
    return {
      kind: 'craft',
      person: null,
      place: {
        number: numberFor(`craft ${ship}`),
        profile,
        scheme: schemeOf(profile.scheme),
        values: profile.channels.map((c) => (c.id === 'throttle' ? Math.round(asked * LEVER_STEPS) : 0)),
        drivers: new Array<Driver>(groupsOf(profile)).fill(driver),
        level: s.readouts.sasEnabled ? (profile.assist?.default ?? '') : (profile.assist?.levels[0] ?? ''),
        atRest: false,
        has,
      },
    };
  };

  return {
    craft: schemeOf(craft.scheme),
    numberOf: (profile) => numbered.indexOf(profile),
    at(s, now) {
      if (looksOn(s)) return { kind: 'watcher', person: null, place: { number: numberFor('looking on'), profile: null, scheme: schemeOf(WATCHER), values: [], drivers: [], level: '', atRest: false, has: new Set() } };
      const station = s.viewer?.station ?? null;
      const person = s.viewer?.person ?? null;
      if (!now.idle && station !== null) {
        const profile = profileOf(defs, station.profile);
        if (isFlown(profile)) return flown(s, profile, now);
        return {
          kind: 'station',
          person: null,
          place: {
            number: numberFor(`station ${station.key.craft} ${station.key.part} ${station.station}`),
            profile,
            scheme: schemeOf(profile.scheme),
            values: station.controls.values,
            drivers: station.drivers,
            level: station.level,
            atRest: false,
            has: new Set<Condition>(['gear', 'hook', 'fold']),
          },
        };
      }
      if (!now.idle && person !== null) {
        const profile = profileOf(defs, personRulesOf(defs).profile);
        const has = new Set<Condition>(person.body.suit === null ? [] : ['suit', 'boots']);
        return {
          kind: 'body',
          person: { mode: person.mode, pitch: person.pitch },
          // (Who has sat down without controls of their own has still sat down: nothing held walks on.)
          place: { number: numberFor(person.mode === 'station' ? 'riding along' : 'on foot'), profile, scheme: schemeOf(profile.scheme), values: profile.channels.map(() => 0), drivers: [], level: '', atRest: false, has },
        };
      }
      if (!now.idle && s.activeVesselId !== null) return flown(s, craft, now);
      return { kind: 'none', person: null, place: { number: numberFor('nowhere'), profile: null, scheme: schemeOf(COMMON), values: [], drivers: [], level: '', atRest: false, has: new Set() } };
    },
  };
}
