/**
 * WHOSE THE TERRAIN HOLDS OF A REPLICA ARE (review 1 of netcode-client, finding 3).
 *
 * An island pins its ground at the terrain authority through its policy, under slots that are named by what
 * they hold and not by the island object: `body:<island id>`, `vessel:<vessel id>`, `impact:<vessel id>`
 * (src/sim/island/terrainPolicy.ts). A replica holds ONE island over time and many island OBJECTS: the live
 * one, the one a restore across a structural operation decodes in its place, the one `islandSlow` is compared
 * with, the one whose bytes the suites hash, the twin that foresees the own craft's outcome. All of them are
 * made with the session's one policy and all of them name the same slots, and `Island.dispose` drops the slots
 * of its members: so the island read for `islandSlow` twice a second let go of the pilot's ground under the
 * live island (the review counted 18 releases and re-requests of the craft's disc in a 16 s landing with no
 * restore at all), and an island that had taken over its body's slot from the policy at its making
 * (`Island`'s constructor) and was then told nothing of the drop would never ask for it again.
 *
 * THE RULE: the holds are the LIVE island's. Every other island object of the replica is SCRATCH: whatever it
 * asks of the policy while it is made, read, stepped or disposed (`hold`, `request`, `track`, `follow`, `drop`, `retry`)
 * is LEFT OUT, and what it reads (`stateOf`, `bodyOf`, `holds`, `isFinalAt`, `refusals`, `pending`) is the live
 * island's, by the same names. The replica says which is which by where the call stands: scratch work runs
 * inside `SlotGuard.scratch`, and nothing in it is asynchronous. An island that a restore or an `islandEnter`
 * REPLACES is disposed as scratch too (its successor holds the same slots under the same names), and what the
 * successor does not hold of it is let go by the replica once the replay stands again (`PredictingReplica`).
 */
import type { IslandDeps } from '@/sim/island';
import { TerrainPolicy } from '@/sim/island';

/** What an island asks of its policy that changes what the authority holds. */
const ASKS: ReadonlySet<string> = new Set(['hold', 'request', 'track', 'follow', 'book', 'unbook', 'seen', 'drop', 'retry']);

export interface SlotGuard {
  /** The deps every island of the replica is made with: the given ones (read live: a rules document that is replaced is seen), their policy behind the guard. */
  readonly deps: IslandDeps;
  /** The policy itself: what the replica lets go of by name goes through it. */
  readonly policy: TerrainPolicy;
  /** Run `work` as scratch: nothing an island asks of the policy inside it reaches the authority. */
  scratch<T>(work: () => T): T;
  /** How many asks of scratch islands were left out (the proof's count). */
  readonly leftOut: number;
}

/** The guard of a replica's islands over `deps` (a policy of the replica's own when the deps name none). */
export function slotGuard(deps: IslandDeps): SlotGuard {
  const policy = deps.policy ?? new TerrainPolicy(deps.terrain);
  let depth = 0;
  let leftOut = 0;
  const bound = new Map<string | symbol, unknown>();
  const guarded = new Proxy(policy, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      let f = bound.get(prop);
      if (f === undefined) {
        const call = value as (...args: unknown[]) => unknown;
        f =
          typeof prop === 'string' && ASKS.has(prop)
            ? (...args: unknown[]): unknown => {
                if (depth === 0) return call.apply(target, args);
                leftOut++;
                // (`request` answers with the authority's result: a scratch island is told its disc is in, which the live island's is or will be.)
                return prop === 'request' ? Promise.resolve({ ok: true }) : undefined;
              }
            : call.bind(target);
        bound.set(prop, f);
      }
      return f;
    },
  });
  const guardedDeps = Object.create(deps, { policy: { value: guarded, enumerable: true } }) as IslandDeps;
  return {
    deps: guardedDeps,
    policy,
    scratch<T>(work: () => T): T {
      depth++;
      try {
        return work();
      } finally {
        depth--;
      }
    },
    get leftOut(): number {
      return leftOut;
    },
  };
}
