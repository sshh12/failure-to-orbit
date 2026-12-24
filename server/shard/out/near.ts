/** Whatever flies near a session's vessel and is not of its island: close by often, further off less often. */
import type { UniverseRules } from '@/core/contracts/net';
import type { ServerMessage } from '@/core/contracts/wire';
import { NEAR_ACC_MAX, toAttitude15, toByte, type Attitude15 } from '@/net';
import type { IslandStream, NearAttitude } from '@/universe/messages';
import type { DirectoryPort } from '@/universe/port';
import { Beat, type Out, type ShardSession } from './out';

const felt = (a: number): number => toByte(a, NEAR_ACC_MAX);
const grid: Attitude15 = { attLargest: 0, qa: 0, qb: 0, qc: 0 };
const attitude: NearAttitude = (q) => {
  toAttitude15(q, grid);
  return [grid.attLargest, grid.qa, grid.qb, grid.qc];
};

export class NearOut implements Out {
  private readonly near: Beat;
  private readonly far: Beat;
  /** The session asked about last has a turn of the far band: with it goes what rests close by. */
  private farDue = false;

  constructor(
    private readonly port: DirectoryPort,
    private readonly stream: IslandStream,
    limits: () => UniverseRules['limits'],
  ) {
    this.near = new Beat((s) => 1000 / Math.min(limits().nearRate, s.rates?.nearHz ?? Infinity));
    this.far = new Beat(() => 1000 / limits().nearFarRate);
  }

  due(s: ShardSession, nowMs: number): boolean {
    if (!this.port.pilots.get(s.accountId)?.vesselId) return false;
    if (!this.near.take(s, nowMs)) return false;
    // (With a turn of the near band, which goes along with every message: else a slow device had more of it than it asked for.)
    this.farDue = this.far.take(s, nowMs);
    return true;
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const tier = this.stream.near(s.accountId, { attitude, felt, far: this.farDue });
    // (Who it is and the orbit a sample is told against go before the sample.)
    if (tier.set) out.push(tier.set);
    out.push(...tier.origins);
    if (tier.near) out.push(tier.near);
    if (tier.far) out.push(tier.far);
  }
}
