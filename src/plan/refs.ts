/**
 * WHICH CRAFT IS MEANT. A goal is given before its craft exist: it says 'mine', 'the load in that bay', 'a truck of the town', 'what that
 * other goal flies'. Each is settled once, by whoever keeps the goal, and its id takes its place in the record; plans and bookings hold ids only.
 *
 * `mine` and this launch's own loads are settled when the launch is answered (`settleEntered`), the rest when the task that names them
 * begins (`settleTask`). A carrier is settled for all tasks at once: the truck that takes a load up is the one that sets it down.
 */
import type { CraftId, GoalId, SettlementId } from '@/core/contracts/ids';
import type { CraftRef, Goal, PartRef, PlaceRef, Task } from '@/core/contracts/plan';

/** Who knows the craft of a goal. Null: not yet. */
export interface Crafts {
  /** The craft this goal flies. */
  mine: CraftId | null;
  /** The craft another goal flies. */
  of(goal: GoalId): CraftId | null;
  /** What was launched in these bays, from the launched vehicle inward: by this goal (null) or by that one. */
  load(bays: readonly string[], of: GoalId | null): CraftId | null;
  /** A free craft of the settlement's owner near it with a latch that takes the load (null: it need take nothing). */
  carrier(settlement: SettlementId, load: CraftId | null): CraftId | null;
}

export type Settled = { tasks: Task[]; waits: null } | { tasks: Task[]; waits: string };

type Swap = (ref: CraftRef) => CraftRef;

export const isCraftId = (ref: CraftRef): boolean => typeof ref === 'string' && ref !== 'mine' && !ref.startsWith('@');

const inPart = (part: PartRef, swap: Swap): PartRef => ({ ...part, craft: swap(part.craft) });

function inPlace(at: PlaceRef, swap: Swap): PlaceRef {
  if (at.kind === 'port') return { ...at, key: inPart(at.key, swap) };
  return at.kind === 'craft' ? { ...at, craft: swap(at.craft) } : at;
}

function inGoal(goal: Goal, swap: Swap): Goal {
  switch (goal.kind) {
    case 'orbit':
      return typeof goal.plane === 'object' && 'of' in goal.plane ? { ...goal, plane: { of: swap(goal.plane.of) } } : goal;
    case 'reach':
      return { ...goal, at: inPlace(goal.at, swap) };
    case 'meet':
      return { ...goal, with: swap(goal.with) };
    case 'dock':
      return { ...goal, with: inPlace(goal.with, swap), ...(goal.own && { own: inPart(goal.own, swap) }) };
    case 'undock':
      return { ...goal, own: inPart(goal.own, swap) };
    case 'load':
      return { ...goal, craft: swap(goal.craft) };
    case 'place':
      return { ...goal, craft: swap(goal.craft), slot: inPlace(goal.slot, swap) };
    case 'pump':
      return { ...goal, from: swap(goal.from), to: swap(goal.to) };
    default:
      return goal;
  }
}

const inTask = (task: Task, swap: Swap): Task => ({ craft: swap(task.craft), goal: inGoal(task.goal, swap) });

/** Every craft a task names, itself first. */
export function craftsOf(task: Task): CraftRef[] {
  const named: CraftRef[] = [];
  inTask(task, (ref) => {
    named.push(ref);
    return ref;
  });
  return named;
}

/** The launch has been answered: its craft and what rides in it have ids. */
export function settleEntered(tasks: readonly Task[], crafts: Crafts): Settled {
  let waits: string | null = null;
  const settled = tasks.map((task) =>
    inTask(task, (ref) => {
      const own = ref === 'mine' ? crafts.mine : typeof ref === 'object' && 'load' in ref && ref.of === undefined ? crafts.load(ref.load, null) : undefined;
      if (own === undefined) return ref;
      if (own === null) waits = ref === 'mine' ? 'It has not been launched yet.' : 'That bay of the launch is empty.';
      return own ?? ref;
    }),
  );
  return { tasks: settled, waits };
}

/** What a carrier of the settlement will have to take, in any task that sends it. */
function loadFor(tasks: readonly Task[], settlement: SettlementId): CraftRef | null {
  for (const { craft, goal } of tasks) {
    if (typeof craft === 'object' && 'any' in craft && craft.of === settlement && (goal.kind === 'load' || goal.kind === 'place')) return goal.craft;
  }
  return null;
}

/** Task `index` begins: every craft it names gets its id, a carrier in all tasks that name it. */
export function settleTask(tasks: readonly Task[], index: number, crafts: Crafts): Settled {
  let waits: string | null = null;
  const wait = (ref: CraftRef, why: string): CraftRef => {
    waits ??= why;
    return ref;
  };
  const named = (ref: CraftRef): CraftRef => {
    if (isCraftId(ref) || (typeof ref === 'object' && 'any' in ref)) return ref;
    if (ref === 'mine') return crafts.mine ?? wait(ref, 'It has not been launched yet.');
    if (typeof ref === 'string') return crafts.of(ref.slice(1)) ?? wait(ref, 'The craft it waits for has not been launched yet.');
    return crafts.load(ref.load, ref.of ?? null) ?? wait(ref, 'The load it waits for has not been launched yet.');
  };
  let settled = tasks.map((task, i) => (i === index ? inTask(task, named) : task));
  for (const ref of craftsOf(settled[index]!)) {
    if (typeof ref === 'string' || !('any' in ref)) continue;
    const load = loadFor(settled, ref.of);
    const id = load === null ? null : named(load);
    const carrier = id !== null && !isCraftId(id) ? null : crafts.carrier(ref.of, id as CraftId | null);
    if (carrier === null) {
      wait(ref, 'No vehicle there is free to carry it.');
      continue;
    }
    settled = settled.map((task) => inTask(task, (r) => (typeof r === 'object' && 'any' in r && r.of === ref.of ? carrier : r)));
  }
  return { tasks: settled, waits };
}
