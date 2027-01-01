/** Whatever is about the place a session looks at and not of its island: close by often, further off less often, what rests once. */
import type { UniverseRules } from '@/core/contracts/net';
import type { ServerMessage } from '@/core/contracts/wire';
import { NEAR_ACC_MAX, NEAR_TURN_MAX, toAttitude15, toByte, type Attitude15 } from '@/net';
import type { IslandStream, NearAttitude } from '@/universe/messages';
import type { WantedOut } from './documents';
import { Beat, type Out, type ShardSession } from './out';

const felt = (a: number): number => toByte(a, NEAR_ACC_MAX);
const turn = (w: number): number => toByte(w, NEAR_TURN_MAX);
const grid: Attitude15 = { attLargest: 0, qa: 0, qb: 0, qc: 0 };
const attitude: NearAttitude = (q) => {
  toAttitude15(q, grid);
  return [grid.attLargest, grid.qa, grid.qb, grid.qc];
};

export class NearOut implements Out {
  private readonly near: Beat;
  private readonly far: Beat;
  /** The session asked about last has a slow turn, and when it was asked. */
  private farDue = false;
  private pass = 0;

  constructor(
    private readonly stream: IslandStream,
    private readonly limits: () => UniverseRules['limits'],
    /** Who is told of the changes of a town: whoever has it in sight. */
    private readonly towns: Pick<WantedOut, 'holds' | 'letsGo'>,
  ) {
    this.near = new Beat((s) => 1000 / Math.min(limits().nearRate, s.rates?.nearHz ?? Infinity));
    this.far = new Beat(() => 1000 / limits().nearFarRate);
  }

  due(s: ShardSession, nowMs: number): boolean {
    if (!this.stream.looks(s.accountId)) return false;
    if (!this.near.take(s, nowMs)) return false;
    // (With a turn of the near band, which goes along with every message: else a slow device had more of it than it asked for.)
    this.farDue = this.far.take(s, nowMs);
    this.pass = nowMs;
    return true;
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const budget = Math.min(this.limits().downstreamBytesPerSecond, s.rates?.budget ?? Infinity);
    const tier = this.stream.near(s.accountId, { attitude, felt, turn, far: this.farDue, budget, pass: this.pass });
    // (Who it is, the frame it stands in and the orbit a sample is told against go before what uses them.)
    if (tier.frames) out.push(tier.frames);
    if (tier.set) out.push(tier.set);
    for (const e of tier.set?.entries ?? []) {
      if (e.is === 'came' && e.what === 'settlement') this.towns.holds(s, e.id);
      else if (e.is === 'gone') this.towns.letsGo(s, e.id);
    }
    out.push(...tier.origins);
    if (tier.near) out.push(tier.near);
    if (tier.far) out.push(tier.far);
  }
}
