/**
 * WHAT A PILOT SAYS, AS INPUTS OF THE STATION THEY SIT AT, AND BACK: the one rule a server and a client must make alike (`inputOfWord`,
 * `wordOf`), and an island's stage or legs event as the helm's command, for a replica (`inputOfCommandEvent`).
 */
import type { ActionArg } from '@/core/contracts/control';
import type { ControlInputs } from '@/core/contracts/controls';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { PersonHold } from '@/core/contracts/person';
import type { SimEvent } from '@/core/contracts/sim';
import { readControls } from '@/core/controls/pack';
import type { Vec3 } from '@/core/math/vec3';
import { placesOf, type Profile, profileAt } from '../control/stations';
import { actOf, commandOf, handOf, holdOf, leversOf, type SeatCommand } from '../control/words';
import { legsDeployed } from '../vessel';
import { findPart, nameOfPart, samePart } from '../vessel/ids';
import type { Island, IslandInput } from './api';
import type { IslandImpl } from './island';
import { bodyProfile, onFoot } from './persons';
import { profilesOf, type Seat, seatFor, seatOfPrincipal } from './seats';

const TPS = TICKS_PER_SECOND;

/** Who steers a member, a person or a plan. */
function steererOf(island: Island, vesselId: string): Seat | null {
  const own = island as IslandImpl;
  const rec = own.rec(vesselId);
  return rec === null ? null : seatFor(own, rec);
}

/** What a socket brings of a pilot: a sample, or a button, of the station whose number it names. */
export type StationWord = { kind: 'sample'; station: number; controls: Uint8Array } | { kind: 'act'; station: number; action: number; arg: ActionArg };

/** What a pilot says from their seat, in words: the levers, what their holds refer to, a button. */
export type SeatWord =
  | { kind: 'controls'; controls: ControlInputs; sasHold: Vec3 | null }
  | { kind: 'reference'; reference: 'surface' | 'orbit' }
  | { kind: 'command'; command: SeatCommand };

/** The station of an account now, or the one it takes by an input that waits in the queue: its number and what hands may do there. `asked`: the one they name, when they still hold it. */
function handOfAccount(island: IslandImpl, accountId: string, asked?: number): { number: number; profile: Profile | null } {
  const walks = onFoot(island, accountId);
  if (walks !== null) return asked !== undefined && asked !== 0 && walks.person.hold?.then?.do === 'station' ? handAt(island, walks.person.hold) : { number: 0, profile: bodyProfile(island) };
  let waits: Extract<IslandInput, { kind: 'station' }> | null = null;
  for (const i of island.queue) if (i.kind === 'station' && i.account === accountId && (waits === null || i.tick >= waits.tick)) waits = i;
  const seat = seatOfPrincipal(island, accountId);
  if (waits === null || (seat !== null && seat.number === asked)) return { number: seat?.number ?? 0, profile: seat?.flown ?? null };
  const vessel = island.rec(waits.vesselId)?.vessel;
  for (const part of vessel?.parts ?? []) {
    if (waits.key !== null && !samePart(nameOfPart(vessel!, vessel!.parts.indexOf(part)), waits.key)) continue;
    for (const place of placesOf(part.def)) {
      if (waits.item !== null && place.item !== waits.item) continue;
      const profile = place.helm ? profileAt(part, place.item, profilesOf(island)) : null;
      if (profile !== null) return { number: waits.number, profile };
    }
  }
  return { number: waits.number, profile: seat?.flown ?? null };
}

/** What hands will do at the station a timed way leads to. */
function handAt(island: IslandImpl, { key, then }: PersonHold): { number: number; profile: Profile | null } {
  for (const { vessel } of island.recs) {
    const i = findPart(vessel, key);
    if (i >= 0) return { number: then!.number, profile: profileAt(vessel.parts[i]!, then!.item, profilesOf(island)) };
  }
  return { number: then!.number, profile: null };
}

/** A pilot's word as an input of the station they sit at (or will, by the queue). One who sits nowhere gets an input the island refuses. */
export function inputOfWord(island: IslandImpl, accountId: string, word: SeatWord | StationWord, at: { tick: number; seq: number }): IslandInput {
  if (word.kind === 'act') return { kind: 'act', tick: at.tick, accountId, seq: at.seq, station: word.station, action: word.action, arg: word.arg };
  if (word.kind === 'sample') {
    const { profile } = handOfAccount(island, accountId, word.station);
    const values: number[] = [];
    // (What cannot be read is no hand of this station: the island refuses it, and nothing moves.)
    const read = profile !== null && readControls(profile.def, word.controls, values);
    return { kind: 'controls', tick: at.tick, accountId, seq: at.seq, station: word.station, controls: read ? { profile: profile.number, values } : { profile: NO_PROFILE, values: [] } };
  }
  const { number: station, profile } = handOfAccount(island, accountId);
  const base = { tick: at.tick, accountId, seq: at.seq, station };
  if (word.kind === 'controls') return { ...base, kind: 'controls', controls: { profile: profile?.number ?? 0, values: profile === null ? [] : handOf(profile.def, word.controls, word.sasHold) } };
  const act = profile === null ? null : actOf(profile.def, word.kind === 'reference' ? word : word.command);
  return { ...base, kind: 'act', ...(act ?? { action: NO_ACTION, arg: { kind: 'none' } }) };
}

/** A button no profile has, and a profile nobody has: a sample of it could not be read. */
const NO_ACTION = 255;
export const NO_PROFILE = 255;

/** What a pilot said with an input: `inputOfWord` read backwards. Null for any other input, and for a button the words do not have. */
export function wordOf(island: IslandImpl, input: IslandInput): SeatWord | null {
  if (input.kind === 'controls') {
    const profile = [...profilesOf(island).values()].find((p) => p.number === input.controls.profile)?.def;
    return profile === undefined || input.controls.values.length !== profile.channels.length ? null : { kind: 'controls', controls: leversOf(profile, input.controls.values), sasHold: holdOf(profile, input.controls.values) };
  }
  if (input.kind !== 'act') return null;
  const { profile } = handOfAccount(island, input.accountId);
  const command = profile === null ? null : commandOf(profile.def, input);
  return command === null ? null : command.kind === 'reference' ? command : { kind: 'command', command };
}

/**
 * For a replica: the button of a member's helm that an island event tells of, or null. `stageFired` is its stage button and `legsToggled`
 * its legs (nothing else makes either event); each is applied at the event's instant, once: null when the replica's member has fired that
 * stage, or has its legs as the event says.
 */
export function inputOfCommandEvent(island: Island, event: SimEvent): IslandInput | null {
  if (event.type !== 'stageFired' && event.type !== 'legsToggled') return null;
  const m = island.member(event.vesselId);
  const pilot = steererOf(island, event.vesselId)?.accountId;
  if (!m || pilot === undefined) return null;
  const v = m.vessel;
  const at = { tick: Math.round(event.ut * TPS), seq: 0 };
  if (event.type === 'stageFired') {
    const craft = v.crafts[v.helm.craft];
    return !craft || craft.nextStage > event.stageIndex ? null : island.inputOf(pilot, { kind: 'command', command: { kind: 'stage' } }, at);
  }
  return legsDeployed(v) === event.deployed ? null : island.inputOf(pilot, { kind: 'command', command: { kind: 'legs' } }, at);
}
