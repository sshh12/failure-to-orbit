/**
 * LOADS ARE QUIET. What a latch holds is cargo until it is let go: its engines, thrusters, wheels and ports are off and nobody
 * flies from it. This is read from the links as they are, so there is nothing to switch back.
 */
import type { AssemblyLink } from '@/core/contracts/assembly';
import type { ModuleType } from '@/core/contracts/modules';

/** The kinds of module that are off in a load, beside its docking ports. */
export const OFF_IN_A_LOAD: ReadonlySet<ModuleType> = new Set<ModuleType>(['engine', 'rcs', 'reactionWheel', 'wheels', 'airEngine', 'disc', 'screw', 'rudder']);

const NONE: ReadonlySet<number> = new Set();

/**
 * The craft held as loads, by index: the craft on the held side of a latch (its part `b`), and all that is docked to them by
 * other means. A craft that itself holds something is a load only where something holds it.
 */
export function stowedCrafts(v: { readonly parts: readonly { readonly craft: number }[]; readonly crafts: readonly unknown[]; readonly links: readonly AssemblyLink[] }): ReadonlySet<number> {
  if (!v.links.some((l) => l.join === 'latch')) return NONE;
  const group = v.crafts.map((_, i) => i);
  const of = (part: number): number => group[v.parts[part]!.craft]!;
  for (const l of v.links) {
    if (l.join === 'latch') continue;
    const [to, from] = [of(l.a), of(l.b)];
    if (to !== from) group.forEach((g, i) => g === from && (group[i] = to));
  }
  const held = new Set(v.links.flatMap((l) => (l.join === 'latch' && of(l.a) !== of(l.b) ? [of(l.b)] : [])));
  return new Set(group.flatMap((g, i) => (held.has(g) ? [i] : [])));
}
