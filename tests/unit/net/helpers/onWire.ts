/** What an island reports and how its members stand, as the servers send it. */
import type * as Net from '@/core/contracts/net';
import type { IslandDeltaMessage, IslandKeyMessage, IslandOpMessage, WireStation } from '@/core/contracts/wire';
import { isStateOutcome } from '@/sim/island';

export const blobOf = (bytes: Uint8Array): Net.WireBlob => ({ encoding: 'raw', rawLength: bytes.length, bytes });

export const opOnWire = (m: Net.IslandOpMessage): IslandOpMessage =>
  m.body.op === 'outcome' ? { ...m, body: { ...m.body, whole: !isStateOutcome(m.body.member), member: blobOf(m.body.member) } } : { ...m, body: m.body };

/** What the island takes of an operation that came. */
export const bodyOf = (m: IslandOpMessage): Net.IslandOpBody => (m.body.op === 'outcome' ? { op: 'outcome', slot: m.body.slot, outcomes: m.body.outcomes, member: m.body.member.bytes } : m.body);

/** A helm with everything at rest but the throttle; `memory`: a list in a key and nowhere else. */
export const helm = (throttle: number, memory: number[] | null = null): WireStation => ({ index: 0, controls: new Uint8Array([1, throttle]), drivers: 0, level: 0, setPoints: [], memory });

export const keyOnWire = (k: Net.IslandKeyMessage): IslandKeyMessage => ({
  ...k,
  vessels: k.vessels.map(({ controls, ...v }) => ({ ...v, frame: null, stations: [helm(controls.throttle, [])] })),
});

export const deltaOnWire = (d: Net.IslandDeltaMessage): IslandDeltaMessage => ({
  ...d,
  vessels: d.vessels.map((v) => ({ slot: v.slot, pose: v.pose, supported: null, stations: v.controls ? [helm(v.controls.throttle)] : null, fast: null })),
});
