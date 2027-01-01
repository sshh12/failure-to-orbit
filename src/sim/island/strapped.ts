/**
 * WHO SITS STRAPPED IN A CRAFT. The part carries them: they meet nothing and look for no floor, no ground and nobody else, so nothing of
 * that is made for them (./surroundings.ts). Their step leaves them, to the last bit, as the whole one would (./persons.ts).
 */
import type { FrameState } from '@/core/contracts/frames';
import type { PersonRules } from '@/core/contracts/person';
import { CONTROL_TICKS, TICKS_PER_SECOND } from '../clock';
import type { Profile } from '../control/stations';
import { type Head, headOf } from '../person/hands';
import { stationOf } from '../person/hold';
import { stepSeated } from '../person/step';
import { findPart, samePart } from '../vessel/ids';
import type { PartRuntime } from '../vessel/types';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { giveGroundBack, seenNow, type Somebody, stepsOf } from './persons';
import { aboard, pullAt } from './surroundings';

/** The member and its part they are strapped into. */
export interface Strapped {
  rec: Rec;
  part: PartRuntime;
}

const head: Head = { turn: 0, tilt: 0 };

/**
 * Null: they are not in the seat of a craft, or something about it is to be settled first: the craft came apart, the seat is another one.
 * Looked up at every step and never kept, so there is nothing to go stale.
 */
export function strappedIn(island: IslandImpl, { person: { account, mode, hold, frame } }: Somebody): Strapped | null {
  if (mode !== 'station' || hold === null || frame.kind !== 'part' || frame.joint !== undefined || !samePart(hold.key, frame)) return null;
  const seat = island.seats.get(account);
  if (seat === undefined || seat.item !== hold.item || !samePart(seat.part, hold.key)) return null;
  const rec = island.rec(seat.vesselId);
  const i = rec === null || !rec.attended ? -1 : findPart(rec.vessel, hold.key);
  return i < 0 ? null : { rec: rec!, part: rec!.vessel.parts[i]! };
}

export const seatNow = (island: IslandImpl, { rec, part }: Strapped): FrameState => aboard(island, rec, { p: part.pos, q: part.rot });

/** The step of everybody here. False: one of them is not strapped in and still, or the clock ran on without them, and nobody was stepped. */
export function stepStrapped(island: IslandImpl, rules: PersonRules, profile: Profile): boolean {
  if (island.replays) return false;
  const { persons, page, tick: now } = island;
  const ins: Strapped[] = [];
  for (const s of persons) {
    const seen = seenNow(island, s);
    const { body, v } = s.person;
    const at = seen === null || now - seen.tick > CONTROL_TICKS || body.hurt >= 1 || v.x !== 0 || v.y !== 0 || v.z !== 0 ? null : strappedIn(island, s);
    if (at === null) return false;
    ins.push(at);
  }
  for (let i = 0; i < persons.length; i++) {
    const s = persons[i]!;
    const { person: p } = s;
    // (A page is told of the others.)
    if (stepsOf(island, s) <= 0 || (page !== null && p.account !== page)) continue;
    const { state, tick } = s.seen!;
    const at = ins[i]!;
    // (They need no ground but their craft's.)
    giveGroundBack(island, p.account);
    stepSeated(p, headOf(profile.def, p.values, head), stationOf(at.part.def.form ?? null, p.hold!.item), state, seatNow(island, at), (x, end) => pullAt(island, x, end ? now : tick), rules, (now - tick) / TICKS_PER_SECOND);
    s.seen = null;
  }
  return true;
}
