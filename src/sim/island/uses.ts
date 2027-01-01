/**
 * WHAT SOMEBODY'S HANDS CAN REACH IN AN ISLAND, and what comes of a press of the Use button. The authoritative island judges it and
 * does it. A replica does at once only what moves nobody but the one who pressed (a ladder, a rail): a seat and a door wait for the
 * server's word. A journal does neither: what came of the press is in it.
 */
import type { ActionDef, Offer } from '@/core/contracts/control';
import type { FrameRef } from '@/core/contracts/frames';
import type { PartKey } from '@/core/contracts/ids';
import type { Person } from '@/core/contracts/person';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS } from '../clock';
import { atmosphereAt } from '../bodies/atmosphere';
import { type ActionHandler, actionOf, NOT_YET, type OwnHands } from '../control/actions';
import { eyeOf } from '../person/afloat';
import { passing } from '../person/frames';
import { facing } from '../person/heading';
import { begin, ladderOf, letGo, partFrame, stationOf } from '../person/hold';
import { onLadder, onRail } from '../person/modes/ladder';
import { judge, offersOf, type Shown } from '../person/offers';
import { sinCos, TURN } from '../person/turns';
import { useOf, type NearForm, type UseContext } from '../person/uses';
import { samePart } from '../vessel/ids';
import type { InputReceipt, IslandInput } from './api';
import { type Way, wayFromStation, wayToStation } from './boarding';
import { LAST_STATION } from './inputs';
import { fetchedTo } from './fetched';
import type { IslandImpl } from './island';
import { around, bodyProfile, carryOut, type Somebody, somebody, swing, takeHold } from './persons';
import { emptyReport } from './report';
import type { Surroundings } from './surroundings';
import { upsetOf } from './upset';

/** What a hand can touch is no farther from the eye than this beyond its reach: the form it is of, m. */
const BEYOND = 0.5;
/** A station has another number each time it is taken: of so many. */
const NUMBERS = 255;

/** The parts of these keys as somebody in a frame sees them. */
export function formsOf(at: Surroundings, frame: FrameRef, keys: readonly PartKey[]): NearForm[] {
  const me = at.now(frame);
  return keys.flatMap((key) => {
    const f = at.find(key);
    const part = at.now(partFrame(key));
    const form = f?.part.def.form;
    if (me === null || f === null || part === null || !form) return [];
    const turn = quat.conj(me.r);
    return [{ key, craft: key.craft, name: f.part.def.name, form, channels: at.channelsNow(f), pose: { p: quat.rotate(turn, v3.sub(part.o, me.o)), q: quat.normalize(quat.mul(turn, part.r)) } }];
  });
}

/** Pa of the air about a place. */
export function airAbout(island: IslandImpl, at: Surroundings, ref: FrameRef, p: Vec3): number {
  const x = at.onBody(ref, p);
  const { def, info } = island.frames.base(island.bodyId);
  return x === null ? 0 : atmosphereAt(def, v3.len(x) - info.radius).pressure;
}

/** Nobody asks where no rights are kept: then everybody may. */
export const mayUse = (island: IslandImpl, account: string): UseContext['mayUse'] => (craft, act) => island.deps.rights?.(account, craft, act) ?? true;

function lookOf(p: Person): Vec3 {
  const tilt = sinCos(Math.round((p.pitch / 32767) * (TURN / 4)), { s: 0, c: 1 });
  return v3.addScaled(v3.scale(facing(p), tilt.c), p.up, tilt.s);
}

/** What they see and may do, as the island stands between two steps. */
function reachOf(island: IslandImpl, s: Somebody): UseContext {
  const rules = island.deps.rules.person!;
  const { person: p } = s;
  const at = around(island);
  const seat = p.mode === 'station' && p.hold !== null ? stationOf(at.thing(p.hold.key)?.form ?? null, p.hold.item) : null;
  const eye = seat === null ? eyeOf(p, rules) : v3.fromTuple(seat.eye);
  const near = formsOf(at, p.frame, at.formsNear(p.frame, eye, rules.reach.hand + rules.reach.slack + BEYOND));
  const [me, ground] = [at.now(p.frame), at.now({ kind: 'body', body: island.bodyId })];
  let solids = false;
  const upset = upsetOf(island, p.account);
  const ways = new Map<string, Way | string>();
  const into = (key: PartKey, item: string): Way | string => {
    const name = `${key.craft}\n${key.part}\n${item}`;
    let way = ways.get(name);
    if (way === undefined) {
      const rec = at.find(key)?.rec ?? null;
      const number = 1 + (Math.floor(island.tick / CONTROL_TICKS) % NUMBERS);
      ways.set(name, (way = wayToStation(island, s, rec, { craftId: key.craft, key, item, number })));
    }
    return way;
  };
  let out: Way | string | null = null;
  const leave = (): Way | string => (out ??= wayFromStation(island, s));
  const go = (way: Way | string): void => {
    if (typeof way !== 'string') carryOut(island, s, way);
  };
  return {
    person: p,
    rules,
    eye,
    look: lookOf(p),
    near,
    outside: airAbout(island, at, p.frame, eye),
    speed: me === null || ground === null ? 0 : v3.len(passing(ground, me, p.p).v),
    drive: (key, joint) => {
      const f = at.find(key);
      return f === null ? null : at.drive(f, joint);
    },
    clear: (to) => {
      if (!solids) {
        at.people = [p];
        at.begin();
        solids = true;
      }
      return at.sees(p.frame, eye, to);
    },
    taken: (key, item) => island.persons.find(({ person: o }) => o !== p && o.hold !== null && samePart(o.hold.key, key) && (o.mode === 'station' ? o.hold.item === item : o.hold.then?.do === 'station' && o.hold.then.item === item))?.person.account ?? null,
    mayUse: mayUse(island, p.account),
    way: {
      into: (key, item) => {
        const way = into(key, item);
        return typeof way === 'string' ? way : null;
      },
      out: () => {
        const way = leave();
        return typeof way === 'string' ? way : null;
      },
    },
    upset: {
      ...upset,
      why: (key) => {
        // (It looks for room about the vehicle, with the solids that are there.)
        solids = false;
        return upset.why(key);
      },
    },
    do: {
      sit: (key, item) => go(into(key, item)),
      leave: () => go(leave()),
      path: (to, on) => takeHold(island, s, partFrame(to.key, on), (q) => begin(q, to)),
      hold: (key, item, along, on) =>
        takeHold(island, s, partFrame(key, on), (q) => {
          const form = at.thing(key)!.form!;
          if (ladderOf(form, item) !== null) onLadder(q, form, key, item, along, rules);
          else onRail(q, form, key, item, along, rules);
        }),
      letGo: () => letGo(p),
      joint: (key, joint, to) => {
        const f = at.find(key);
        const d = f === null ? null : at.drive(f, joint);
        const want = typeof to === 'number' ? to : d?.def.presets?.[to];
        return want === undefined ? 'Nothing moves that' : swing(island, p.account, { key, joint, to: want });
      },
    },
  };
}

/** What the Use button of somebody offers now, the best first; `shown`: what it said last. */
export function offersFor(island: IslandImpl, account: string, shown: Shown | null): Offer[] {
  const s = somebody(island, account);
  return s === null || island.deps.rules.person === undefined ? [] : offersOf(reachOf(island, s), shown);
}

type Act = Extract<IslandInput, { kind: 'act' }>;
export interface Press {
  s: Somebody;
  /** The number of the station they are at; 0 on foot. */
  number: number;
  def: ActionDef | null;
  handler: ActionHandler | null;
}

/** An act that is somebody's own hands': all those of who is on foot or a passenger, and of who is at a station those that need no craft. Null = one of the station. */
export function pressOf(island: IslandImpl, input: Act): Press | null {
  const s = somebody(island, input.accountId);
  if (s === null) return null;
  const seat = island.seats.get(input.accountId) ?? null;
  const def = (seat?.profile ?? bodyProfile(island)?.def)?.actions[input.action] ?? null;
  const handler = def === null ? null : actionOf(def.does);
  return seat !== null && seat.profile !== null && handler?.byHand === undefined ? null : { s, number: seat?.number ?? 0, def, handler };
}

/** Their hands do what is judged to be possible. */
function handsOf(island: IslandImpl, s: Somebody): OwnHands {
  return {
    use: (key, verb, item) => {
      const c = reachOf(island, s);
      const why = judge(c, key, verb, item);
      return why ?? useOf(verb)!.run(c, key, item) ?? null;
    },
    rescue: () => {
      const way = fetchedTo(island, s);
      if (typeof way === 'string') return way;
      carryOut(island, s, way);
      return null;
    },
  };
}

/** The press is judged and done. */
export function pressByHand(island: IslandImpl, { s, number, def, handler }: Press, input: Act): InputReceipt {
  const appliedTick = island.tick;
  const refuse = (reason: string): InputReceipt => ({ appliedTick, accepted: false, reason });
  if (input.station !== number) return refuse(LAST_STATION);
  if (def === null || handler === null) return refuse('No such button here');
  if (input.arg.kind !== def.arg && !(def.optional === true && input.arg.kind === 'none')) return refuse('Not what this button takes');
  if (island.replays || island.deps.rules.person === undefined) return { appliedTick, accepted: true };
  if (island.mode !== 'authoritative') {
    if (input.arg.kind === 'use' && useOf(input.arg.verb)?.predict === 'now') handler.byHand?.(handsOf(island, s), def, input.arg);
    return { appliedTick, accepted: true };
  }
  const { frame } = s.person;
  const saved = island.report;
  const report = (island.report = emptyReport());
  const reason = handler.byHand === undefined ? NOT_YET : handler.byHand(handsOf(island, s), def, input.arg);
  island.report = saved;
  const vesselId = frame.kind === 'part' ? (around(island).find(frame)?.rec?.vessel.id ?? '') : '';
  return { appliedTick, accepted: true, outcome: { accountId: input.accountId, seq: input.seq, vesselId, tick: appliedTick, ok: reason === null, ...(reason === null ? {} : { reason }) }, report };
}
