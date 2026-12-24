/** What a server says of the stations of a ship, laid over the same ship on another island: a key's worth, or a delta's. */
import type { FrameRef } from '@/core/contracts/frames';
import { adoptStations } from '@/client/net/stations';
import { decodeFrame, encodeFrame } from '@/net/codec/framing';
import { HandleTableIn } from '@/net/codec/handles';
import { controlProfiles } from '@/sim/control/stations';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Island } from '@/sim/island';
import { stationsOf, wireStations } from '@/universe/stations';

export function tellStations(defs: DefLibrary, from: Island, to: Island, vesselId: string): void {
  const profiles = controlProfiles(defs);
  const frames: FrameRef[] = [];
  const said = wireStations(stationsOf(from.member(vesselId)!.vessel, profiles), (ref) => frames.push(ref) - 1, false);
  const message = { type: 'islandDelta' as const, island: 1, tick: from.tick, keyTick: from.tick, vessels: [{ slot: 0, pose: null, supported: null, stations: said, fast: null }] };
  const got = decodeFrame(encodeFrame([message]), { source: 'server', handles: new HandleTableIn() });
  if (!got.ok) throw new Error(`the wire refused the stations: ${JSON.stringify(got.error)}`);
  const [delta] = got.messages as (typeof message)[];
  adoptStations(to.member(vesselId)!.vessel, delta!.vessels[0]!.stations, { profiles, ut: to.ut, frameOf: (i) => frames[i] ?? null, own: null, switches: true });
}
