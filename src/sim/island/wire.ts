/**
 * THE CONTROL STATE OF A HELM ON THE WIRE, AND BACK: the one rule a server and a
 * client must make alike. A server states the control state of a member in the wire's units (`wireControlsOf`:
 * in keys, deltas and control frames); a replica turns the state of another pilot's vessel back into the inputs
 * of that vessel's helm (`inputsOfControlState`) and an island's stage or legs event back into the helm's
 * command (`inputOfCommandEvent`); both take a pilot's levers from wire units with `controlsOfWire`.
 *
 * They read the island, its members and the wire's types, and nothing of a universe's directory: they stand
 * here so that src/client (which may import src/core, src/sim and src/net, and never src/universe) and
 * src/universe import ONE set (they were stated in src/universe/messages.ts and
 * again in src/client/net/wire.ts, with a test that held the two equal). src/universe/messages.ts re-exports
 * them under the same names.
 */
import type { ActionArg } from '@/core/contracts/control';
import type { ControlInputs } from '@/core/contracts/controls';
import { TICKS_PER_SECOND, type WireControls, type WireControlState } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { readControls } from '@/core/controls/pack';
import type { Vec3 } from '@/core/math/vec3';
import { placesOf, type Profile, profileAt } from '../control/stations';
import { actOf, commandOf, handOf, holdOf, leversOf, type SeatCommand } from '../control/words';
import { legsDeployed } from '../vessel';
import { nameOfPart, samePart } from '../vessel/ids';
import type { Island, IslandInput, IslandMember } from './api';
import type { IslandImpl } from './island';
import { profilesOf, type Seat, seatFor, seatOfPrincipal } from './seats';

const TPS = TICKS_PER_SECOND;
const f32 = Math.fround;
const axis = (x: number): number => Math.max(-127, Math.min(127, Math.round(x * 127)));

/**
 * The applied control state of a member as island frames carry it: the helm's latched controls, SAS and RCS.
 * The hold direction of a vessel with a helm is the SEAT's (what its pilot gave; null when it gave none: the
 * island computes the direction of a prograde, normal or radial hold from the state on both sides), so a
 * replica that gives the helm this state as inputs has the server's seat to the bit.
 */
export function wireControlsOf(island: Island, m: IslandMember): WireControlState {
  const v = m.vessel;
  const seat = steererOf(island, v.id);
  const c = seat?.controls ?? v.appliedControls;
  const hold = seat ? seat.sasHold : v.sas.holdDir;
  return {
    throttle: Math.max(0, Math.min(255, Math.round(c.throttle * 255))),
    pitch: axis(c.pitch),
    yaw: axis(c.yaw),
    roll: axis(c.roll),
    tx: axis(c.translate.x),
    ty: axis(c.translate.y),
    tz: axis(c.translate.z),
    sasEnabled: v.sas.enabled,
    rcsEnabled: v.rcsEnabled,
    fineControl: v.fineControl,
    sasMode: v.sas.mode,
    sasHold: hold ? { x: f32(hold.x), y: f32(hold.y), z: f32(hold.z) } : null,
    velocityReference: seat?.reference ?? 'orbit',
  };
}

/** Who steers a member, a person or a plan. */
function steererOf(island: Island, vesselId: string): Seat | null {
  const own = island as IslandImpl;
  const rec = own.rec(vesselId);
  return rec === null ? null : seatFor(own, rec);
}

/** A pilot's levers as the island latches them, from wire units: the one conversion a gateway and a replica both make. */
export function controlsOfWire(c: WireControls): ControlInputs {
  return { pitch: c.pitch / 127, yaw: c.yaw / 127, roll: c.roll / 127, translate: { x: c.tx / 127, y: c.ty / 127, z: c.tz / 127 }, throttle: c.throttle / 255 };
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
 * For a replica: the inputs of the helm of `vesselId` that make the control state a key or a delta reports for that member at `tick`
 * (the levers and the hold direction always, the switches where the replica's member differs). It applies them, in this order, when it
 * stands at `tick`, after the operations of that stamp; a state it holds already changes nothing. Empty for a member nobody steers.
 * What a plan has is said as the plan's, so that no hand of the replica takes it over.
 */
export function inputsOfControlState(island: Island, vesselId: string, state: WireControlState, tick: number): IslandInput[] {
  const m = island.member(vesselId);
  const seat = steererOf(island, vesselId);
  const station = seat?.station ?? null;
  const profile = seat?.flown ?? null;
  if (!m || seat === null || station === null || profile === null) return [];
  const v = m.vessel;
  const words: SeatWord[] = [];
  const say = (command: SeatCommand): void => void words.push({ kind: 'command', command });
  if (v.sas.enabled !== state.sasEnabled) say({ kind: 'sas', on: state.sasEnabled });
  if (v.sas.mode !== state.sasMode) say({ kind: 'sasMode', mode: state.sasMode });
  if (v.rcsEnabled !== state.rcsEnabled) say({ kind: 'rcs', on: state.rcsEnabled });
  if (v.fineControl !== state.fineControl) say({ kind: 'fineControl', on: state.fineControl });
  if (seat.reference !== state.velocityReference) words.push({ kind: 'reference', reference: state.velocityReference });
  const out = words.map((word) => island.inputOf(seat.accountId, word, { tick, seq: 0 }));
  const asked = handOf(profile.def, controlsOfWire(state), state.sasHold);
  const sample = (accountId: string, number: number, values: number[]): void => void out.push({ kind: 'controls', tick, accountId, seq: 0, station: number, controls: { profile: profile.number, values } });
  if (station.goal !== null) sample(station.goal, 0, asked);
  if (station.goal !== seat.accountId) sample(seat.accountId, seat.number, asked.map((x, i) => (station.drivers[profile.groupOf[i]!] === 'plan' ? station.hand[i]! : x)));
  return out;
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
