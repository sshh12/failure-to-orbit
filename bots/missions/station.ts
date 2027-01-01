/**
 * A station in orbit, built by goals alone: its owner founds it on a plan, says for each piece what its launch is to do,
 * and closes the page. The server launches, meets, docks and brings down the tugs; now and then the owner looks in, and
 * sets again what went wrong.
 */
import type { TownPlan } from '@/core/contracts/townPlan';
import type { ShipRecord } from '@/core/contracts/net';
import type { GoalRecord } from '@/core/contracts/plan';
import type { Player } from '../player';
import type { Crew, Mission } from './mission';

export interface StationChoice {
  plan: string;
  site: string;
}

/** What each slot of a plan is filled with. */
const PIECES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'plain-station': { core: 'module-node', hab: 'module-hab', ops: 'module-ops', 'node-2': 'module-node', store: 'module-store' },
};
/** What brings a piece, and where it carries it. */
const TUG = 'tug-medium';
const BAY = 'nose';

/** A ship that got no further is given its goal again this often, and a piece is launched so often at most. */
const GOES = 2;
const LAUNCHES = 3;
/** A tug whose way leads into the air is down within an hour or so; after this many looks it is scrapped where it is. */
const FALLS = 24;
/**
 * Between two looks, s: while something flies; while all of it waits and nobody can say for how long; at the most. A look wakes a server
 * that sleeps, and keeps it up for a while: with a time to wait for, the next one comes when the first piece has gone on.
 */
const FLYING_S = 300;
const WAITING_S = 1800;
const LONGEST_S = 6 * 3600;
/** After a look that came to nothing, s; and so many of them in a row with a server that answers are the end of the run. */
const AWAY_S = 60;
const TROUBLES = 10;
/** The server's word on a change, on goals that were given before, and on the ships that are left, s. */
const TOLD_S = 60;
const SETTLED_S = 5;
const SHIPS_S = 20;

const isOver = (g: GoalRecord): boolean => g.state === 'done' || g.state === 'failed';
/** The piece is in its place: what is left to do is the tug's own way out. */
const isPlaced = (g: GoalRecord): boolean => g.state === 'done' || g.task > 0;
/** The step of a run whose result is the goal that brought the piece of a slot. */
const inPlace = (slot: string): string => `${slot} is in its place`;
const doing = (g: GoalRecord): string => (g.state === 'flying' ? (g.leg?.say ?? 'on its way') : [g.state, ...(g.reason === null ? [] : [g.reason])].join(': '));

/** What another look cannot mend. */
class InVain extends Error {}

/** The slots of a plan, each behind those it comes after. */
function inOrder({ slots }: TownPlan): TownPlan['slots'] {
  const out: TownPlan['slots'] = [];
  while (out.length < slots.length) out.push(...slots.filter((s) => !out.includes(s) && s.after.every((a) => out.some((x) => x.id === a))));
  return out;
}

export function station({ plan: planId, site }: StationChoice): Mission {
  const pieces = PIECES[planId];
  if (!pieces) throw new Error(`nobody has said what the plan "${planId}" is filled with (${Object.keys(PIECES).join(', ')})`);

  const planOf = ({ defs }: Pick<Player, 'defs'>): TownPlan => {
    const plan = defs.plans?.[planId];
    if (!plan) throw new Error(`the server knows no plan "${planId}"`);
    return plan;
  };

  async function fly({ players, clock, journal }: Crew): Promise<void> {
    const [owner] = players as [Player];
    const plan = planOf(owner);
    const settlement = await journal.step('founded', async () => {
      const r = await owner.page.orders.settle(null, { op: 'found', plan: planId, at: null, name: `${plan.name} of ${owner.callsign}`, owner: owner.link.accountId });
      if (!r.ok || r.founded === undefined) throw new Error(`the station is not founded: ${r.reason ?? 'the server names none'}`);
      return r.founded;
    });
    const said = new Map<string, string>();
    /** The ships that were given their goal once more. */
    const again = new Set<string>();
    let falling = 0;
    await journal.step('ordered', async () => {
      // (A run that was broken off in the middle of this is told first what it has ordered already.)
      await clock.pause(SETTLED_S);
      await looksIn();
    });
    for (let troubles = 0, trouble = ''; ; ) {
      const rest = await looksAgain().then(
        (r) => {
          if (trouble !== '') journal.note('the looks come through again');
          [troubles, trouble] = [0, ''];
          return r;
        },
        (e: Error) => {
          // (A server that is away comes back, however long it takes. Whatever else goes wrong may be the moment's: a page that is opened anew begins afresh.)
          const isAway = !owner.online && owner.link.stuck === null;
          if (e instanceof InVain || (!isAway && ++troubles >= TROUBLES)) throw e;
          if (e.message !== trouble) journal.note(`this look came to nothing: ${e.message}`);
          trouble = e.message;
          return AWAY_S;
        },
      );
      if (rest === null) return;
      if (rest > WAITING_S) journal.note(`all of it waits: the next look is in ${(rest / 3600).toFixed(1)} h`);
      owner.page.close();
      await clock.pause(rest);
    }

    async function looksAgain(): Promise<number | null> {
      await owner.page.open();
      await owner.arrived();
      // (Of none at all the server says nothing: then all of it was in its place long ago.)
      await owner.until('told of the goals', () => owner.goals.length > 0 || plan.slots.every((s) => journal.result(inPlace(s.id)) !== undefined), TOLD_S);
      return looksIn();
    }

    /** One look: what is missing or has failed is set again. Returns when to look again, s; null: everything is done. */
    async function looksIn(): Promise<number | null> {
      const by = new Map<string, GoalRecord>();
      const first = new Set(plan.slots.filter((s) => s.join.length === 0).map((s) => s.id));
      for (const slot of inOrder(plan)) {
        // (They go up together and wait up there for the piece they come to. Only where the station is has to be known first.)
        const goal = await tended(slot.id, slot.join.length === 0 ? [] : [...by].flatMap(([id, g]) => (first.has(id) ? [g] : [])));
        by.set(slot.id, goal);
        const word = `${slot.id}: ${doing(goal)}`;
        if (said.get(slot.id) !== word) journal.note(word, { goal: goal.id, craft: goal.craft });
        said.set(slot.id, word);
      }
      const all = [...by.values()];
      if (all.every((g) => isOver(g) && isPlaced(g))) return (await allDown(all)) ? null : FLYING_S;
      // (One that was just given can have failed already.)
      if (all.some((g) => g.state === 'flying' || g.state === 'failed')) return FLYING_S;
      // (One that waits for another goal goes when that one is through.)
      const due = all.filter((g) => !isOver(g) && g.after.length === 0);
      // (A piece that waits up there for one that is still to be launched goes on when that has come.)
      const launches = due.filter((g) => g.craft === null);
      const waiting = launches.length > 0 ? launches : due;
      const now = owner.page.orders.upNow();
      const next = Math.min(...waiting.map((g) => g.dueUpMs ?? -Infinity));
      return now === null || !Number.isFinite(next) ? WAITING_S : Math.min(LONGEST_S, FLYING_S + Math.max(0, (next - now) / 1000));
    }

    /** The goal that brings the piece of a slot: the one there is, or a new one when that has failed or waits for one that has. */
    async function tended(slot: string, before: readonly GoalRecord[]): Promise<GoalRecord> {
      const tried = owner.goals.filter(({ tasks: [first] }) => first?.goal.kind === 'place' && first.goal.slot.kind === 'slot' && first.goal.slot.settlement === settlement && first.goal.slot.slot === slot);
      // (The server's list drops what has been over for some days: what this run has seen in its place is not launched again.)
      const seen = journal.result<GoalRecord>(inPlace(slot));
      const last = tried.findLast(isPlaced) ?? (seen && { ...seen, state: 'done' as const }) ?? tried.at(-1);
      if (last !== undefined && isPlaced(last)) {
        if (seen === undefined) await journal.step(inPlace(slot), () => Promise.resolve(last));
        // (Its tug is still there: nobody needs it any more.)
        if (last.state === 'failed') await scrapped(last);
        return last;
      }
      if (last !== undefined && !isOver(last)) {
        if (last.after.every((id) => before.some((g) => g.id === id))) return last;
        await owner.order({ kind: 'cancel', id: last.id });
      }
      const after = before.filter((g) => g.state !== 'done').map((g) => g.id);
      if (last?.state === 'failed') {
        const mine = tried.filter((g) => g.craft === last.craft && g.state === 'failed');
        const ship = await left(last);
        journal.note(`${slot}: ${last.reason ?? 'it failed'}`, { goal: last.id, craft: last.craft });
        if (ship !== undefined && ship.surface === null && mine.length < GOES && !again.has(ship.craftId)) {
          again.add(ship.craftId);
          const goal = await given(() => owner.order({ kind: 'set', id: null, enter: null, tasks: last.tasks, after, coast: 'soon' }));
          const taken = (): GoalRecord | undefined => owner.goals.find((g) => g.id === goal?.id);
          // (While its way is looked for the list has it.)
          if (goal !== null) await told('whether there is a way', () => taken()?.state !== 'waiting');
          const going = taken();
          if (going !== undefined) return going;
          journal.note(`${slot}: the server sees no way on for its ship`, { craft: last.craft });
        }
        if (new Set(tried.map((g) => g.craft ?? g.id)).size >= LAUNCHES) throw new InVain(`${slot}: ${LAUNCHES} launches in vain, the last one because: ${last.reason ?? 'nobody knows'}`);
        await scrapped(last);
      }
      const goal = await given(() =>
        owner.order({
          kind: 'set',
          id: null,
          enter: { kind: 'craft', vehicle: TUG, site, pad: null, slot: { kind: 'live' }, name: `${plan.name} ${slot}`, load: [{ bay: BAY, vehicle: pieces![slot]! }] },
          tasks: [
            { craft: 'mine', goal: { kind: 'place', craft: { load: [BAY] }, slot: { kind: 'slot', settlement, slot }, join: true } },
            { craft: 'mine', goal: { kind: 'dispose' } },
          ],
          after,
          coast: 'soon',
        }),
      );
      if (goal === null) throw new Error(`${owner.callsign} is not told of the goal for ${slot}`);
      return goal;
    }

    /** The goal that comes of an order; null: none does. (One for a ship that is up is dropped at once when there is no way from where it is, and then no list ever has it.) */
    async function given(ask: () => Promise<void>): Promise<GoalRecord | null> {
      const had = new Set(owner.goals.map((g) => g.id));
      const fresh = (): GoalRecord | undefined => owner.goals.find((g) => !had.has(g.id));
      await ask();
      await told('of a new goal', () => fresh() !== undefined);
      return fresh() ?? null;
    }

    /** Until the server has said it, or has had its time to: silence is an answer too, of a server that is there. */
    async function told(what: string, test: () => boolean): Promise<void> {
      await owner.until(`told ${what}`, test, TOLD_S).catch((e: Error) => {
        if (!owner.online) throw e;
      });
    }

    /** Whether every tug has come down that was on its way there when its goal was done. */
    async function allDown(goals: readonly GoalRecord[]): Promise<boolean> {
      const up: GoalRecord[] = [];
      for (const g of goals) if ((await left(g)) !== undefined) up.push(g);
      if (up.length === 0) return true;
      if (++falling <= FALLS) return false;
      for (const g of up) await scrapped(g);
      return true;
    }

    /** The ship of a goal, while there is one. */
    async function left({ craft }: GoalRecord): Promise<ShipRecord | undefined> {
      if (craft === null) return undefined;
      // (A page that was just opened is told of all of them at once. None at all: there may be none.)
      await owner.until('told of its ships', () => owner.fleet.length > 0, SHIPS_S).catch(() => undefined);
      return owner.shipOf(craft);
    }

    async function scrapped(goal: GoalRecord): Promise<void> {
      const ship = await left(goal);
      if (ship === undefined) return;
      const r = await owner.link.universe.abandon(ship.craftId);
      if (!r.ok) throw new Error(`${owner.callsign} cannot scrap a tug: ${r.reason}`);
      // (A piece cannot be scrapped up there, and what holds it goes nowhere without it.)
      if (!isPlaced(goal) && ship.isAssembly) journal.note(`${ship.name} is given up, and the piece it carries stays up there with it`, { craft: ship.craftId });
    }
  }

  return {
    about: 'by goals alone, the page closed, a station is launched and put together piece by piece (--plan=<plan>, --site=<site>); it stays',
    players: { least: 1, usual: 1 },
    chosen: { plan: planId, site },
    stays: true,
    byGoals: true,
    fly,
    missing([owner], seen) {
      const { accountId, defs } = owner!.link;
      const { slots } = planOf({ defs });
      const theirs = seen.filter((s) => s.ownerIds.includes(accountId));
      const one = theirs.find((s) => s.craftIds.length === slots.length && s.ownerIds.every((o) => o === accountId));
      // (One that was given up with its piece on it is nobody's, and only the piece is still theirs.)
      const tugs = theirs.filter((s) => s !== one && (s.kind === 'ship' || s.kind === 'assembly') && s.vehicleId === TUG && s.ownerIds.every((o) => o === accountId));
      return [
        ...(one ? [] : [`no vessel of ${slots.length} crafts belongs to ${owner!.callsign}`]),
        ...(one && !(one.orbit && one.orbit.low > (defs.bodies[one.bodyId]!.atmosphere?.simTop ?? 0)) ? ['the station is in no orbit that stays up'] : []),
        ...(one?.attended ? ['somebody still flies the station'] : []),
        ...tugs.map((s) => `the tug ${s.vesselId} is still there`),
      ];
    },
  };
}
