/**
 * WHERE A CRAFT IS: the one thing that carries it now. Derived and never stored: whatever carries crafts enters and leaves the
 * ones it has (the rows of the vessels by `UniverseCore.indexOwners`), at a restart as in a running universe.
 */
import type { Carrier } from '@/core/contracts/assembly';
import type { CraftId } from '@/core/contracts/ids';

const keyOf = (c: Carrier): string => (c.kind === 'vessel' ? `vessel/${c.vesselId}` : c.kind === 'settlement' ? `settlement/${c.settlement}` : `home/${c.entry}/${c.k}`);
const nameOf = (c: Carrier | null): string => (c ? keyOf(c) : 'nowhere');

export class Carriers {
  /** (Of a craft in a vessel the vessel's id alone: tens of thousands of these are resident.) */
  private readonly at = new Map<CraftId, string | Exclude<Carrier, { kind: 'vessel' }>>();
  /** The crafts of what is no vessel; a vessel's own row lists its. */
  private readonly has = new Map<string, Set<CraftId>>();

  /** `fault`: two carriers named one craft. The one that said so last keeps it, and the operator is told. */
  constructor(
    private readonly craftsOfVessel: (vesselId: string) => readonly CraftId[],
    private readonly fault: (text: string) => void,
  ) {}

  /** Null: it is nowhere any more. */
  of(craft: CraftId): Carrier | null {
    const at = this.at.get(craft);
    return at === undefined ? null : typeof at === 'string' ? { kind: 'vessel', vesselId: at } : at;
  }

  /** The crafts of a carrier, by id. */
  crafts(c: Carrier): readonly CraftId[] {
    return [...(c.kind === 'vessel' ? this.craftsOfVessel(c.vesselId) : (this.has.get(keyOf(c)) ?? []))].sort();
  }

  /** Every craft that is somewhere. */
  all(): IterableIterator<CraftId> {
    return this.at.keys();
  }

  /** The one act that moves a craft. `from` is where the caller has it from: what is somewhere else is not the caller's to move. */
  move(craft: CraftId, from: Carrier | null, to: Carrier | null): void {
    const was = this.of(craft);
    if (nameOf(was) !== nameOf(from)) throw new Error(`universe: the craft "${craft}" is at ${nameOf(was)}, not at ${nameOf(from)}`);
    this.put(craft, was, to);
  }

  /** The row of a vessel says that it carries a craft. */
  enterVessel(craft: CraftId, vesselId: string): void {
    const was = this.at.get(craft);
    if (was === vesselId) return;
    const to: Carrier = { kind: 'vessel', vesselId };
    if (was !== undefined) this.fault(`the craft ${craft} was at ${nameOf(this.of(craft))} and is at ${nameOf(to)}`);
    this.put(craft, this.of(craft), to);
  }

  /** The row of a vessel carries a craft no longer. (Another one may have said already that it does.) */
  leaveVessel(craft: CraftId, vesselId: string): void {
    if (this.at.get(craft) === vesselId) this.put(craft, { kind: 'vessel', vesselId }, null);
  }

  private put(craft: CraftId, was: Carrier | null, to: Carrier | null): void {
    if (was && was.kind !== 'vessel') {
      const has = this.has.get(keyOf(was));
      has?.delete(craft);
      if (has?.size === 0) this.has.delete(keyOf(was));
    }
    if (!to) this.at.delete(craft);
    else if (to.kind === 'vessel') this.at.set(craft, to.vesselId);
    else {
      this.at.set(craft, to);
      const has = this.has.get(keyOf(to));
      if (has) has.add(craft);
      else this.has.set(keyOf(to), new Set([craft]));
    }
  }
}
