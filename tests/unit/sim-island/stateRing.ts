/**
 * A ROLLBACK RING OVER `Island.saveState` / `restoreState`, as a holder of states must build one
 * (the client's `IslandCopier` of src/client/net/replica.ts is the place it goes): the rule for
 * structural operations as code, used by the proofs of the state copy and by its cost table (tools/sim).
 *
 * A state is of one SHAPE of the island and is not carried across a structural operation. So the ring keeps,
 * for every shape a state of it shows, THE ISLAND'S BYTES taken at the first save of that shape (`encode`: the
 * shape object of a save is another object exactly when the shape changed). A restore puts the state back into
 * the island that is held when that island has the state's shape; else it decodes the bytes of the state's
 * shape and puts the state onto that island (`IslandStateError` 'structure' is the island's word for "not
 * this shape", and it changes nothing).
 */
import { Prng } from '@/core/math/hash';
import { decodeIsland, IslandStateError, sameIslandShape, type Island, type IslandDeps, type IslandShape, type IslandState, type StepMode } from '@/sim/island';

export interface RingCopy {
  state: IslandState;
  /** The island's bytes at the first save of the state's shape. */
  base: Uint8Array;
}

export class StateRing {
  /** The bytes of each shape that a state still names (a shape nobody names is let go with its bytes). */
  private readonly bases = new WeakMap<IslandShape, Uint8Array>();
  private last: IslandShape | null = null;
  /** How the restores went. */
  readonly counts = { saves: 0, bases: 0, inPlace: 0, decoded: 0 };

  constructor(
    private readonly deps: IslandDeps,
    private readonly mode: StepMode,
    /** What a host sets on an island it decodes (not state: `recordOps`, the pair hook). */
    private readonly dress: (island: Island) => Island = (island) => island,
  ) {}

  /** A copy of the island as it stands. `into`: a copy that is no longer needed (its state's arrays are written again). */
  save(island: Island, into?: RingCopy): RingCopy {
    const state = island.saveState(into?.state);
    this.counts.saves++;
    let base = this.bases.get(state.shape);
    if (base === undefined) {
      // Another shape object: the shape changed, or the island is another object (one decoded for a restore).
      const same = this.last !== null && sameIslandShape(state.shape, this.last) ? this.bases.get(this.last) : undefined;
      if (same !== undefined) base = same;
      else {
        // (With the names: a state holds none, and the island decoded for a restore shows them.)
        base = island.encode();
        this.counts.bases++;
      }
      this.bases.set(state.shape, base);
    }
    this.last = state.shape;
    if (into === undefined) return { state, base };
    into.state = state;
    into.base = base;
    return into;
  }

  /** The island as the copy has it: `held` with the state put back, or (the shape differs) an island decoded from the shape's bytes with the state put onto it; `held` is then disposed. */
  restore(copy: RingCopy, held: Island): Island {
    try {
      held.restoreState(copy.state);
      this.counts.inPlace++;
      return held;
    } catch (e) {
      if (!(e instanceof IslandStateError) || e.problem !== 'structure') throw e;
    }
    const island = this.dress(decodeIsland(this.deps, copy.base, { mode: this.mode }));
    island.restoreState(copy.state);
    held.dispose();
    this.counts.decoded++;
    return island;
  }
}

export interface RingProof {
  /** The island at the end (another object when a restore went through the bytes of a shape). */
  island: Island;
  rollbacks: number;
  inPlace: number;
  decoded: number;
  /** Ticks given again beside the decoded island. */
  ticks: number;
  /** What differed (empty: the proof holds). */
  failures: string[];
}

/**
 * THE PROOF OF THE STATE COPY ON ONE FLIGHT: `island` is flown `ticks` ticks by `tick(island, k)` (the inputs and
 * operations of tick k and the step; its return is what the tick reported, as text, with the hash), keeping a
 * state of itself before every tick in a ring of states that are written again. After a tick, with the chance
 * `chance`, it is rolled back up to `depth` ticks (in place, or through the bytes of the state's shape), its
 * bytes are held against the bytes it had there, and it is given the ticks since again BESIDE THE ISLAND DECODED
 * FROM THOSE BYTES: every tick's text is the same on the two. `before(k)` runs once per tick ahead of the
 * island's (a server stepped and its operations recorded for `tick`).
 */
export function ringProof(o: {
  deps: IslandDeps;
  mode: StepMode;
  island: Island;
  ticks: number;
  tick: (island: Island, k: number) => string;
  before?: (k: number) => void;
  dress?: (island: Island) => Island;
  seed: number;
  chance?: number;
  depth?: number;
  /** Rollbacks that are made whatever the seed says: after tick k, this many ticks back. */
  force?: ReadonlyMap<number, number>;
  stop?: (island: Island) => boolean;
}): RingProof {
  const depthMax = o.depth ?? 12;
  const size = depthMax + 4;
  const ring = new StateRing(o.deps, o.mode, o.dress);
  const rng = new Prng(o.seed);
  const copies: RingCopy[] = [];
  const bytes: Uint8Array[] = [];
  const out: RingProof = { island: o.island, rollbacks: 0, inPlace: 0, decoded: 0, ticks: 0, failures: [] };
  const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
  for (let k = 0; k < o.ticks && out.failures.length === 0 && !(o.stop && o.stop(out.island)); k++) {
    o.before?.(k);
    copies[k % size] = ring.save(out.island, copies[k % size]);
    bytes[k % size] = out.island.encode();
    o.tick(out.island, k);
    const forced = o.force?.get(k);
    if (forced === undefined && rng.next() > (o.chance ?? 0.25)) continue;
    const depth = forced !== undefined ? Math.min(forced, depthMax, k + 1) : 1 + Math.floor(rng.next() * Math.min(depthMax, k + 1));
    const m = k + 1 - depth;
    out.island = ring.restore(copies[m % size]!, out.island);
    out.rollbacks++;
    if (!same(out.island.encode(), bytes[m % size]!)) out.failures.push(`tick ${k}: put back to tick ${m}, the island's bytes are not the bytes it had there`);
    const twin = (o.dress ?? ((i: Island) => i))(decodeIsland(o.deps, bytes[m % size]!, { mode: o.mode }));
    for (let j = m; j <= k && out.failures.length === 0; j++) {
      const got = o.tick(out.island, j);
      const want = o.tick(twin, j);
      out.ticks++;
      if (got !== want) out.failures.push(`tick ${k}: put back to tick ${m} and flown again, tick ${j} is\n  ${got}\nwhere the island decoded there has\n  ${want}`);
    }
  }
  out.inPlace = ring.counts.inPlace;
  out.decoded = ring.counts.decoded;
  return out;
}
