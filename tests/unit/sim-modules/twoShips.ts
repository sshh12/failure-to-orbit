/** The open sea of the game with its swell, two of its great ships under way on it, each with somebody at her helm, and its jets on their decks. */
import type { ActionArg, ControlProfile } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Person } from '@/core/contracts/person';
import { stepsOf } from '@/core/controls/bind';
import { personRulesOf } from '@/core/defs/controls';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { controlProfiles } from '@/sim/control/stations';
import type { Island, StepMode } from '@/sim/island';
import { encodePerson } from '@/sim/person/codec';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { standsAt } from '../../../tools/plan/ground';
import { type Cockpit, type Deck, type Seen, look } from './deckPilot';
import { act, board, type Harbour, harbour, type Lie, run, say, SEA, seaAt, ship, waves } from './harbour';
import { TICK0 } from '../sim-island/helpers';

export const SHIP = 'fleet-carrier';
export const JET = 'carrier-jet';

export interface Course extends Lie {
  heading: number;
  speed: number;
}

/** The sea of the game as it is, or with waves of a height, m. */
export function openSea(defs: DefLibrary, height?: number): Harbour {
  const h = harbour(defs, height === undefined ? 1 : height / waves(defs), 4000, false);
  return { ...h, deps: { ...h.deps, rules: { ...h.deps.rules, person: personRulesOf(defs) } } };
}

/** The ships go their ways, each kept to her course and speed by her helmsman, long enough to lie in the swell as they will. */
export function underWay(h: Harbour, ships: Readonly<Record<string, Course>>, mode: StepMode = 'authoritative', settles = 20): Island {
  const island = seaAt(h, mode, false);
  for (const [id, lie] of Object.entries(ships)) {
    island.add(ship(h, SHIP, id, lie));
    board(island, id, `helm-${id}`);
    act(h, island, `helm-${id}`, 'heading', lie.heading);
    act(h, island, `helm-${id}`, 'cruise', lie.speed);
  }
  run(island, settles);
  return island;
}

/** One of the ships as she lies at a tick. */
export function shipAt(h: Harbour, id: string, course: Course, tick: number): Vessel {
  const v = ship(h, SHIP, id, course);
  const turn = quat.normalize(quat.mul(h.system.orientation(SEA, utOfTick(tick)), quat.conj(h.system.orientation(SEA, utOfTick(TICK0)))));
  v.r = quat.rotate(turn, v.r);
  v.v = quat.rotate(turn, v.v);
  v.q = quat.normalize(quat.mul(turn, v.q));
  return v;
}

/** What a pilot knows of the deck of these ships: `cat`, the catapult to go to. */
export function deckOf(defs: DefLibrary, cat = 1): Deck {
  const { form, modules } = defs.parts['carrier-hull']!;
  const strip = form!.drive.find((d) => d.role === 'landing')!;
  const [a, b] = strip.axis!.map(v3.fromTuple) as [Vec3, Vec3];
  const along = v3.normalize(v3.sub(b, a));
  const def = modules.filter((m) => m.type === 'catapult')[cat - 1]!;
  const [from, to] = [def.from, def.to].map((id) => v3.fromTuple(form!.marks.find((m) => m.id === id)!.at)) as [Vec3, Vec3];
  return { aim: v3.addScaled(a, along, strip.aim!), along, glide: strip.glide! * DEG, shuttle: from, track: v3.normalize(v3.sub(to, from)) };
}

/** Of the flight deck over the origin of the ship, m. */
const deckTop = (defs: DefLibrary): number => defs.parts['carrier-hull']!.form!.marks.find((m) => m.id === 'c1-from')!.at[2];

/** A jet on its wheels on a deck, `heading` off the bow, its tanks so full. */
export function standing(h: Harbour, island: Island, id: string, on: string, x: number, y: number, heading = 0, fuel = 1): Vessel {
  const deck = island.member(on)!.vessel;
  const v = assembleVessel(h.defs, JET, { stagesAlreadyFired: 0, craft: { craftId: id, ownerId: `o-${id}`, joinedTick: TICK0, ids: seededCraftIds() } });
  v.id = id;
  for (const p of v.parts) for (let i = 0; i < p.resources.length; i++) p.resources[i]! *= fuel;
  computeMassProps(v);
  v.surface = 'none';
  v.hold = null;
  const at = { x, y, z: deckTop(h.defs) + standsAt(h.defs, JET) };
  v.q = quat.normalize(quat.mul(deck.q, quat.fromAxisAngle(v3.unitZ(), -heading)));
  v.w = quat.rotateInv(v.q, quat.rotate(deck.q, deck.w));
  v.r = v3.add(deck.r, quat.rotate(deck.q, at));
  v.v = v3.add(deck.v, quat.rotate(deck.q, v3.cross(deck.w, at)));
  return v;
}

/** The places on the deck of these ships where craft stand, and the way each stands there, in the axes of the ship. */
export const spotsOf = (defs: DefLibrary): { id: string; x: number; y: number; heading: number }[] =>
  defs.parts['carrier-hull']!.form!.drive.filter((d) => d.role === 'parking').map(({ id, axis }) => {
    const [a, b] = axis!.map(v3.fromTuple) as [Vec3, Vec3];
    return { id, x: a.x, y: a.y + 4, heading: Math.atan2(b.x - a.x, b.y - a.y) };
  });

/** Somebody comes to stand on the deck of a ship. */
export function onFoot(h: Harbour, island: Island, who: string, on: string, x: number, y: number): void {
  const person: Person = {
    id: who, account: who, frame: { kind: 'part', craft: on, part: 'hull' }, mode: 'stand', p: { x, y, z: deckTop(h.defs) }, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
    timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
    body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [],
  };
  const r = say(island, { kind: 'enter', person: encodePerson(person) }, who);
  if (!r.accepted) throw new Error(r.reason ?? 'nobody comes to stand there');
}

/** A sample of the channels: what is not named of them is let go, or stays as it `stands`. */
export function handsOn(def: ControlProfile, levers: Readonly<Record<string, number>>, stands: readonly number[] = []): number[] {
  return def.channels.map((c, i) => {
    if (c.by !== undefined) return 0;
    const hand = levers[c.id];
    return hand !== undefined ? stepsOf(c, hand) : c.rest === 'latched' ? (stands[i] ?? 0) : 0;
  });
}

/** The seat of a pilot in an island. */
export function seatIn(h: Harbour, island: Island, who: string): Cockpit & { profile: ControlProfile } {
  const { number, def } = [...controlProfiles(h.defs).values()].find((p) => p.def.id === 'aircraft')!;
  return {
    profile: def,
    hands(levers) {
      const values = handsOn(def, levers, island.seatOf(who)?.station?.controls.values);
      const r = say(island, { kind: 'controls', station: 1, controls: { profile: number, values } }, who);
      if (!r.accepted) throw new Error(r.reason ?? 'the hands are not heard');
    },
    press(key, arg: ActionArg = { kind: 'none' }) {
      const r = say(island, { kind: 'act', station: 1, action: def.actions.findIndex((a) => a.id === key), arg }, who);
      return r.accepted && r.outcome?.ok !== false ? null : (r.outcome?.reason ?? r.reason ?? 'refused');
    },
  };
}

/** What the pilot of `jet` sees now. */
export function seenIn(h: Harbour, island: Island, jet: string, decks: Readonly<Record<string, Deck>>): Seen {
  const ships = Object.fromEntries(Object.keys(decks).map((id) => [id, island.member(id)!.vessel]));
  return look((island.tick - TICK0) / 120, island.member(jet)!.vessel, ships, decks, h.system.spin(SEA), h.radius);
}
