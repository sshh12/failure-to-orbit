/** What a server says of a vessel's stations, and a pilot's words as the replica takes them. */
import type { WireSetPoint, WireStation } from '@/core/contracts/wire';
import { packDrivers, packState } from '@/core/controls/pack';
import { v3 } from '@/core/math/vec3';
import type { OwnInput } from '@/client/net';
import { machineLevel, machineOf } from '@/sim/control/machine';
import { lawOf } from '@/sim/control/laws';
import { profileAt, type Profiles } from '@/sim/control/stations';
import type { Island, SeatWord } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';

/** `key`: with the memory of the laws, as a key says it. */
export function stationsOf(vessel: Vessel, profiles: Profiles, key = false): WireStation[] {
  const out: WireStation[] = [];
  let index = 0;
  for (const part of vessel.parts) {
    for (const s of part.stations ?? []) {
      const at = index++;
      const profile = profileAt(part, s.station, profiles);
      if (profile === null) continue;
      const { channels, assist } = profile.def;
      const law = assist ? lawOf(assist.law) : null;
      const bytes = new Uint8Array(256);
      const values = channels.map((c, i) => (c.by === 'act' ? (machineOf(c.id)?.read(vessel, part.craft) ?? s.controls.values[i]!) : s.controls.values[i]!));
      const setPoints = s.setPoints.flatMap((p): WireSetPoint[] => {
        const id = law?.setPoints.indexOf(p.id) ?? -1;
        if (id < 0) return [];
        if (p.kind === 'value') return [{ kind: 'value', id, value: p.value }];
        return p.kind === 'dir' ? [{ kind: 'dir', id, dir: v3.fromTuple(p.dir), frame: 0 }] : [{ kind: 'path', id, frame: 0, points: p.points.map(v3.fromTuple), speeds: p.speeds.slice() }];
      });
      out.push({
        index: at,
        controls: bytes.slice(0, packState(profile.def, values, bytes)),
        drivers: packDrivers(s.drivers),
        level: assist ? Math.max(0, assist.levels.indexOf(machineLevel(vessel, assist, s.level))) : 0,
        setPoints,
        memory: key && law ? law.memory.map((name) => Math.fround(s.memory[name] ?? 0)) : null,
      });
    }
  }
  return out;
}

/** What `accountId` says from their seat in `island`, as their replica is given it. */
export function ownWord(island: Island, accountId: string, word: SeatWord): OwnInput {
  const vesselId = island.seatOf(accountId)?.vesselId;
  const input = island.inputOf(accountId, word, { tick: 0, seq: 0 });
  if (vesselId === undefined) throw new Error(`${accountId} sits nowhere`);
  if (input.kind === 'controls') return { kind: 'controls', vesselId, station: input.station, controls: input.controls };
  if (input.kind === 'act') return { kind: 'act', vesselId, station: input.station, action: input.action, arg: input.arg };
  throw new Error(`a hand makes no input of kind ${input.kind}`);
}
