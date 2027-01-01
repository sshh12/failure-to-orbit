/**
 * THE STATIONS OF A MEMBER AHEAD OF ITS ISLAND: what the inputs that wait will leave them at, tried on a copy. So everybody else is told
 * of an input when it is given, and not when it is applied. Nothing of the island changes.
 */
import { v3 } from '@/core/math/vec3';
import { CONTROL_TICKS, TICKS_PER_SECOND } from '../clock';
import { type ActionContext, actionOf } from '../control/actions';
import { handOverAll, profileAt, sample, showSwitches, stationOn } from '../control/stations';
import { cloneVessel } from '../vessel/assemble';
import { findPart } from '../vessel/ids';
import { cloneStation } from '../vessel/stationState';
import type { StationRuntime, Vessel } from '../vessel/types';
import type { Island, IslandInput } from './api';
import { mayPress, oxygenAt, steers } from './commands';
import { builtPart } from './fixtures';
import type { IslandImpl } from './island';
import { profilesOf, type Seat, seatOfPrincipal } from './seats';

/** Said by a button that divides the craft or turns its helm over: none of it is a lever, and only the island can do it. */
const ISLAND_ONLY = 'Not on a copy';
const never = (): string => ISLAND_ONLY;

export class StationsAhead {
  /** The member with stations of its own; the rest of it is the island's until a button is pressed. */
  private vessel: Vessel;
  private copied = false;
  private tick: number;
  private readonly island: IslandImpl;

  /** Of a vessel the island holds. */
  constructor(island: Island, private readonly vesselId: string) {
    this.island = island as IslandImpl;
    this.tick = island.tick;
    const v = this.island.rec(vesselId)!.vessel;
    this.vessel = { ...v, parts: v.parts.map((p) => (p.stations === undefined ? p : { ...p, stations: p.stations.map(cloneStation) })) };
  }

  /** The vessel as far as its stations go. */
  get stations(): Pick<Vessel, 'parts'> {
    return this.vessel;
  }

  /** The station of the account's seat in the copy. */
  stationOf(accountId: string): StationRuntime | null {
    const seat = seatOfPrincipal(this.island, accountId);
    return seat === null || seat.vesselId !== this.vesselId ? null : this.at(seat);
  }

  private at(seat: Seat): StationRuntime | null {
    const part = seat.part === null ? undefined : this.vessel.parts[findPart(this.vessel, seat.part)];
    return part === undefined || seat.item === null ? null : stationOn(part, seat.item);
  }

  /** An input, in the order the island will apply them, at the tick it is stamped for. False: these hands are not at that station, or it says nothing there. */
  give(input: IslandInput): boolean {
    this.comeTo(input.tick);
    const { island } = this;
    const rec = island.rec(this.vesselId)!;
    if (input.kind !== 'controls' && input.kind !== 'act') return false;
    const seat = seatOfPrincipal(island, input.accountId);
    const profile = seat?.flown ?? null;
    if (seat === null || profile === null || seat.vesselId !== this.vesselId || seat.number !== input.station) return false;
    if (input.kind === 'controls') {
      const station = this.at(seat);
      if (station === null || input.controls.profile !== profile.number || (rec.controllable === false && steers(island, rec, seat))) return false;
      sample(station, profile, input.controls.values, station.goal === input.accountId);
      return true;
    }
    if (mayPress(island, rec, seat, input.action, input.arg) !== null) return false;
    const def = profile.def.actions[input.action]!;
    this.copyAll();
    const v = this.vessel;
    const station = this.at(seat);
    const craft = seat.craftId === null ? v.helm.craft : v.crafts.findIndex((c) => c.craftId === seat.craftId);
    if (station === null || craft < 0) return false;
    const ctx: ActionContext = {
      vessel: v,
      craft,
      station,
      profile,
      ut: input.tick / TICKS_PER_SECOND,
      oxygen: () => oxygenAt(island, this.vesselId),
      emit: () => undefined,
      find: (key) => {
        for (const r of island.recs) {
          const of = r === rec ? v : r.vessel;
          const i = findPart(of, key);
          // (Never the island's own part: a button may write into what it finds.)
          if (i >= 0) return of === v ? v.parts[i]! : { ...of.parts[i]! };
        }
        return builtPart(island, key);
      },
      // (A catapult leaves the levers as they are: nothing of it has to be told ahead.)
      devices: () => [],
      shield: () => undefined,
      someoneNear: () => false,
      gravity: () => 0,
      air: () => v3.zero(),
      stage: never,
      abort: never,
      undock: never,
      controlPoint: never,
      cannot: () => null,
    };
    const handler = actionOf(def.does);
    if (handler.check(ctx, def, input.arg) !== null || handler.run(ctx, def, input.arg) !== null) return false;
    showSwitches(v, profilesOf(island));
    return true;
  }

  /** Who drives by then: a hand that has just moved takes over on the way. */
  private comeTo(tick: number): void {
    const profiles = profilesOf(this.island);
    for (; this.tick < tick; this.tick++) {
      if (this.tick % CONTROL_TICKS !== 0) continue;
      for (const part of this.vessel.parts) {
        for (const s of part.stations ?? []) {
          const profile = profileAt(part, s.station, profiles);
          if (profile !== null) handOverAll(s, profile, CONTROL_TICKS / TICKS_PER_SECOND);
        }
      }
    }
  }

  /** A button writes into the machine: from here on all of the vessel is a copy. */
  private copyAll(): void {
    if (this.copied) return;
    this.copied = true;
    const whole = cloneVessel(this.island.rec(this.vesselId)!.vessel);
    whole.parts.forEach((p, i) => {
      const { stations } = this.vessel.parts[i]!;
      if (stations !== undefined) p.stations = stations;
    });
    this.vessel = whole;
  }
}
