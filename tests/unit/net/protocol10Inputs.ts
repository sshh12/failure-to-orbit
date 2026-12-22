/**
 * The island inputs of the wire corpus (corpus/protocol11.json; ./protocol11Corpus.ts): one `input` operation of every kind
 * the operation carries (every kind `INPUT_REPLICATION` marks 'apply' that no other message carries), as an authoritative
 * island journals it - the account and sequence of its author, stamped at the tick it is applied at - and the message that
 * carries it.
 */
import type { IslandOpMessage } from '@/core/contracts/net';
import { encodeIslandInput, type IslandInput } from '@/sim/island';

export const CORPUS_TICK = 112_588_903_840;

type Unstamped = IslandInput extends infer I ? (I extends IslandInput ? Omit<I, 'tick' | 'accountId' | 'seq'> : never) : never;

/** The inputs of the corpus, by name: the input and its author. */
export const CORPUS_INPUTS: readonly { name: string; input: Unstamped; account: string }[] = [
  { name: 'command lights', input: { kind: 'command', vesselId: 'alpha', command: { kind: 'lights' } }, account: 'ann' },
  { name: 'command abort', input: { kind: 'command', vesselId: 'alpha', command: { kind: 'abort' } }, account: 'ann' },
  { name: 'command armPort', input: { kind: 'command', vesselId: 'alpha', command: { kind: 'armPort', portId: 'alpha/port', armed: true } }, account: 'bob' },
  { name: 'command undock', input: { kind: 'command', vesselId: 'alpha', command: { kind: 'undock', portId: 'alpha/port' } }, account: 'bob' },
  { name: 'command controlPoint', input: { kind: 'command', vesselId: 'alpha', command: { kind: 'controlPoint', partKey: 'alpha/3' } }, account: 'bob' },
  { name: 'seat', input: { kind: 'seat', vesselId: 'beta', aboard: true, craftId: 'beta' }, account: 'bob' },
  { name: 'helm', input: { kind: 'helm', vesselId: 'alpha', pilot: 'bob', craftId: null, controlPartKey: null }, account: 'ann' },
  { name: 'add', input: { kind: 'add', vessel: new Uint8Array([5, 0, 1, 2, 3, 4, 5, 6]), bornTick: CORPUS_TICK - 40, admittedFromHead: 41 }, account: 'directory' },
  { name: 'remove', input: { kind: 'remove', vesselId: 'beta', reason: 'left' }, account: 'directory' },
  { name: 'reservation', input: { kind: 'reservation', vesselId: 'gamma', state: 'committed' }, account: 'directory' },
  { name: 'timer', input: { kind: 'timer', timer: 'socketLost', vesselId: 'alpha' }, account: 'ann' },
  { name: 'rate', input: { kind: 'rate', rate: 10_000 }, account: 'directory' },
  { name: 'mergeAt', input: { kind: 'mergeAt', mergeTick: CORPUS_TICK + 100_000 }, account: 'directory' },
  { name: 'protect', input: { kind: 'protect', vesselId: 'beta', on: true }, account: 'directory' },
  { name: 'settle', input: { kind: 'settle', vesselId: 'beta' }, account: 'directory' },
  { name: 'clearing', input: { kind: 'clearing', a: 'alpha', b: 'beta', on: true, sinceTick: CORPUS_TICK - 400 }, account: 'directory' },
];

/** The vessel an input names on the wire (`IslandOpMessage.vesselId`): its own `vesselId`, or '' for a kind that names none. */
export function wireVesselOf(input: IslandInput): string {
  return 'vesselId' in input ? input.vesselId : '';
}

/**
 * The input of the corpus named `name`, stamped, and the `input` operation that carries it (island 3, epoch 2, seq 4711):
 * from protocol 11 with `ahead` (default 0: taken in the call; protocol11.test.ts's corpus states a route for each).
 */
export function corpusMessage(i: number, ahead = 0): { input: IslandInput; message: IslandOpMessage } {
  const c = CORPUS_INPUTS[i]!;
  const input = { ...c.input, tick: CORPUS_TICK, accountId: c.account, seq: 17 + i } as IslandInput;
  return { input, message: { type: 'islandOp', island: 3, epoch: 2, tick: CORPUS_TICK, seq: 4711 + i, vesselId: wireVesselOf(input), body: { op: 'input', input: encodeIslandInput(input), ahead }, checksum: null } };
}
