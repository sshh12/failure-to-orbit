/**
 * Inputs of a pilot in a pilot's words, for tests that drive an island by hand: what a page of protocol 15 says, as the input of the one
 * station its pilot sits at. `number` 1: the first station of an account.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ControlProfile } from '@/core/contracts/control';
import type { ControlInputs } from '@/core/contracts/controls';
import type { Vec3 } from '@/core/math/vec3';
import { actOf, commandOf, handOf, holdOf, type IslandInput, leversOf, needsHelm, type SeatCommand, type SeatWord } from '@/sim/island';

const DIR = path.resolve(import.meta.dirname, '../../data/defs/controls');
const ALL = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')) as ControlProfile).sort((a, b) => (a.id < b.id ? -1 : 1));
/** What every command part of today's vehicles is flown by. */
const ROCKET = ALL.findIndex((p) => p.id === 'rocket');

interface Stamp {
  tick: number;
  accountId: string;
  seq: number;
}
export type Said =
  | { kind: 'controls'; vesselId: string; controls: ControlInputs; sasHold: Vec3 | null }
  | { kind: 'reference'; vesselId: string; reference: 'surface' | 'orbit' }
  | { kind: 'command'; vesselId: string; command: SeatCommand }
  | { kind: 'seat'; vesselId: string; aboard: boolean; craftId?: string | null };

export type Unstamped = IslandInput extends infer I ? (I extends IslandInput ? Omit<I, keyof Stamp> : never) : never;
/** An input as a test writes it: a pilot's words, or the island's own. */
export type Say = Unstamped | Said;

const inWords = (s: Say): s is Said => s.kind === 'reference' || s.kind === 'command' || s.kind === 'seat' || (s.kind === 'controls' && 'vesselId' in s);

function meant(s: Said, account: string): Unstamped {
  const profile = ALL[ROCKET]!;
  if (s.kind === 'controls') return { kind: 'controls', station: 1, controls: { profile: ROCKET, values: handOf(profile, s.controls, s.sasHold) } };
  if (s.kind !== 'seat') return { kind: 'act', station: 1, ...actOf(profile, s.kind === 'reference' ? s : s.command)! };
  return s.aboard ? { kind: 'station', account, vesselId: s.vesselId, craftId: s.craftId ?? null, key: null, item: null, number: 1 } : { kind: 'exit', account };
}

/** The island's input that a test's words are. */
export function said(s: Say & Stamp): IslandInput {
  return inWords(s) ? { ...meant(s, s.accountId), tick: s.tick, accountId: s.accountId, seq: s.seq } : (s as IslandInput);
}

/** What a pilot said with an input; null for one that is no hand's. */
export function heard(input: IslandInput): SeatWord | null {
  const profile = ALL[ROCKET]!;
  if (input.kind === 'controls') return { kind: 'controls', controls: leversOf(profile, input.controls.values), sasHold: holdOf(profile, input.controls.values) };
  const command = input.kind === 'act' ? commandOf(profile, input) : null;
  if (command === null) return null;
  return command.kind === 'reference' ? command : { kind: 'command', command };
}

/** An input by a short name, for counts and for the words of a failed test. */
export function called(input: IslandInput): string {
  const word = heard(input);
  return word === null ? input.kind : word.kind === 'command' ? `command ${word.command.kind}` : word.kind;
}

/** Only acts that move the whole vessel are the helm's alone. */
export const helmAlone = (command: SeatCommand): boolean => needsHelm(ALL[ROCKET]!.actions[actOf(ALL[ROCKET]!, command)!.action]!, true);
