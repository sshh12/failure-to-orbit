/** What an island reports, as the servers send it. */
import type * as Net from '@/core/contracts/net';
import type { IslandOpMessage } from '@/core/contracts/wire';
import { isStateOutcome } from '@/sim/island';

export const blobOf = (bytes: Uint8Array): Net.WireBlob => ({ encoding: 'raw', rawLength: bytes.length, bytes });

export const opOnWire = (m: Net.IslandOpMessage): IslandOpMessage =>
  m.body.op === 'outcome' ? { ...m, body: { ...m.body, whole: !isStateOutcome(m.body.member), member: blobOf(m.body.member) } } : { ...m, body: m.body };

/** What the island takes of an operation that came. */
export const bodyOf = (m: IslandOpMessage): Net.IslandOpBody => (m.body.op === 'outcome' ? { op: 'outcome', slot: m.body.slot, outcomes: m.body.outcomes, member: m.body.member.bytes } : m.body);
