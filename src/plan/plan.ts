/**
 * THE PLANNER: from the state a craft is in now to a list of legs that leads to its goal, with what it costs and how likely it is, or to
 * whole sentences why not. It keeps nothing. Engaging again after a hand, a failure or a restart is this same call from another state.
 */
import type { Capabilities, FlightPlan, Goal, Leg, Plan, PlanAnswer, PlanState, PlanWorld } from '@/core/contracts/plan';
import { bodyAt, bodyOf, lowOf } from './body';
import { LADDERS, nextLeg, type LadderTable } from './ladder';
import { LEGS, type LegTable } from './legs';
import { reckon } from './odds';
import { cannot, craftOf } from './requirements';
import { kilograms, some } from './say';
import { capsAfter, digestOf, dvLeft } from './state';

/** Legs of the longest journey there is, and some: a ladder that needs more goes in circles. */
const MOST_LEGS = 24;
/** How near a ship is brought that cannot dock, m. */
const BESIDE = 100;
/** Under this share of what it had, the tanks are as good as empty on arrival. */
const NEARLY_DRY = 0.02;

type Refusal = Extract<PlanAnswer, { ok: false }>;

const refuse = (reasons: string[], instead: Goal | null = null): Refusal => ({ ok: false, reason: reasons[0]!, missing: reasons, instead });

/** The next thing down from a goal that cannot be: worth offering, if it can. */
function oneStepDown(goal: Goal, s: PlanState, caps: Capabilities, w: PlanWorld): Goal | null {
  if (goal.kind === 'dock' && (goal.with.kind === 'port' || goal.with.kind === 'craft')) {
    const host = craftOf(goal.with.kind === 'port' ? goal.with.key.craft : goal.with.craft, s);
    return 'id' in host && host.id !== s.craft ? { kind: 'meet', with: host.id, distance: BESIDE } : null;
  }
  if (goal.kind === 'reach' && caps.space && !caps.ground && !caps.sea) {
    const id = bodyAt(w, goal.at, s.tick);
    const body = id === null ? null : bodyOf(w, id);
    return body === null ? null : { kind: 'orbit', body: body.id, pe: lowOf(body.def), ap: lowOf(body.def), plane: 'any' };
  }
  if (goal.kind === 'orbit') {
    const body = bodyOf(w, goal.body);
    if (body === null || goal.pe >= lowOf(body.def)) return null;
    return { ...goal, pe: lowOf(body.def), ap: Math.max(goal.ap, lowOf(body.def)) };
  }
  return null;
}

/** What it takes to give `dv` more at the end: propellant of the last stage that burns. */
function moreFor(dv: number, s: PlanState): string {
  let end = s.kg;
  let last: { exhaust: number; mass: number } | null = null;
  for (const stage of s.stages) {
    end -= stage.left;
    if (stage.left > 0) last = { exhaust: stage.exhaust, mass: end };
    end -= stage.dry;
  }
  return last === null ? 'Its engines have nothing to burn.' : `Needs ${kilograms(last.mass * (Math.exp(dv / last.exhaust) - 1))} more propellant.`;
}

/** What the legs ask for against what is aboard: propellant for the engines, kilograms by name, starts of the engine. */
function lacking(s: PlanState, legs: readonly Leg[], lacks: number, w: PlanWorld): string[] {
  const out = lacks > 0 ? [moreFor(lacks, s)] : [];
  const kg: Record<string, number> = {};
  for (const leg of legs) for (const [resource, n] of Object.entries(leg.need.kg)) kg[resource] = (kg[resource] ?? 0) + n;
  for (const [resource, n] of Object.entries(kg)) {
    const have = s.resources[resource] ?? 0;
    const name = (w.system as { defs: { resources: Record<string, { name: string }> } } | null)?.defs.resources[resource]?.name ?? resource;
    if (n > have) out.push(`Needs ${kilograms(n - have)} more ${name}.`);
  }
  const starts = s.stages.reduce((sum, stage) => sum + (stage.left > 0 ? (stage.ignitions ?? Infinity) : 0), 0);
  const asked = legs.reduce((sum, leg) => sum + leg.need.ignitions, 0);
  if (asked > starts) out.push(`Its engines have ${some(starts, 'start')} left; this needs ${some(asked, 'start')}.`);
  return out;
}

/** The planner over a table of legs and one of ladders: a test proves the loop with its own. */
export function planner(legs: LegTable, ladders: LadderTable): Plan {
  const next = nextLeg(ladders);

  function attempt(s0: PlanState, caps0: Capabilities, w: PlanWorld, goal: Goal, now: number): PlanAnswer {
    const no = cannot(goal, s0, caps0, w);
    if (no.length > 0) return refuse(no);
    const flown: Leg[] = [];
    const books: FlightPlan['books'] = [];
    let s = s0;
    for (let i = 0; i <= MOST_LEGS; i++) {
      const caps = capsAfter(caps0, s0.stages.length - s.stages.length);
      const draft = next(s, caps, w, goal, s0.tick);
      if (draft === 'done') return finish(s0, caps0, w, goal, now, flown, books);
      if (draft === null || i === MOST_LEGS) break;
      if ('no' in draft) return refuse([draft.no, ...(draft.missing ?? []).filter((x) => x !== draft.no)], draft.instead ?? null);
      const model = legs.get(draft.kind);
      if (model === undefined) break;
      const why = model.applies(s, caps, w);
      if (why !== null) return refuse([why]);
      const { book, ...rest } = draft;
      const leg: Leg = { ...rest, need: { dv: { mean: 0, sigma: 0 }, time: 0, ignitions: 0, kg: {} }, odds: 0 };
      const { after, need } = model.predict(s, leg, w);
      if (book) books.push({ ...book, leg: flown.length });
      flown.push({ ...leg, need });
      s = after;
    }
    return refuse(['I find no way from here.']);
  }

  function finish(s0: PlanState, caps: Capabilities, w: PlanWorld, goal: Goal, now: number, flown: Leg[], books: FlightPlan['books']): PlanAnswer {
    const { legs: weighed, odds, total, lacks } = reckon(s0, flown, w, caps.vehicle);
    const short = lacking(s0, flown, lacks, w);
    if (short.length > 0) return refuse(short);
    const warnings = total.dv > 0 && total.reserve < NEARLY_DRY * dvLeft(s0) ? ['It arrives with almost nothing left to burn.'] : [];
    return { ok: true, plan: { goal, madeAt: now, from: digestOf(s0), legs: weighed, total, odds, books, warnings } };
  }

  return (s, caps, w, goal, now) => {
    const answer = attempt(s, caps, w, goal, now);
    if (answer.ok) return answer;
    const less = answer.instead ?? oneStepDown(goal, s, caps, w);
    return { ...answer, instead: less !== null && attempt(s, caps, w, less, now).ok ? less : null };
  };
}

export const plan: Plan = planner(LEGS, LADDERS);
