/**
 * THE PLANNER: from the state a craft is in now to a list of legs that leads to its goal, with what it costs and how likely it is, or to
 * whole sentences why not. It keeps nothing. Engaging again after a hand, a failure or a restart is this same call from another state.
 */
import type { Capabilities, FlightPlan, Goal, Leg, Plan, PlanAnswer, PlanState, PlanWorld } from '@/core/contracts/plan';
import { bodyAt, bodyOf, lowOf } from './body';
import { LADDERS, nextLeg, type LadderTable } from './ladder';
import { LEGS, type LegTable } from './legs';
import { reckon, type Stretch } from './odds';
import { cannot, craftOf } from './requirements';
import { kilograms, some, speed } from './say';
import { capsFrom, digestOf, dvLeft, parted } from './state';

/** Legs of the longest journey there is, and some: a ladder that needs more goes in circles. */
const MOST_LEGS = 40;
/** How near a ship is brought that cannot dock, m. */
const BESIDE = 100;
/** Under this share of what it had, the tanks are as good as empty on arrival. */
const NEARLY_DRY = 0.02;
/** Room in a tank under this share of it is what a mixture leaves over, not room for more. */
const FULL = 0.99;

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

/** The craft with `share` of the room in its tanks filled up, and the kilograms that takes. */
function filled(s: PlanState, share: number): { kg: number; dv: number } {
  let kg = 0;
  const stages = s.stages.map((x) => {
    const more = x.left < FULL * x.propellant ? share * (x.propellant - x.left) : 0;
    kg += more;
    return { ...x, left: x.left + more };
  });
  return { kg, dv: dvLeft({ kg: s.kg + kg, stages }) };
}

/** What it takes to give `dv` more. The lower stages lift what is filled into the upper ones: the whole craft is reckoned, not its last burn. */
function moreFor(dv: number, s: PlanState): string {
  if (!s.stages.some((x) => x.left > 0)) return 'Its engines have nothing to burn.';
  const want = dvLeft(s) + dv;
  const full = filled(s, 1).dv;
  if (full < want) return `Even with full tanks it is ${speed(Math.ceil(want - full))} short.`;
  let [low, high] = [0, 1];
  for (let i = 0; i < 40; i++) {
    const half = (low + high) / 2;
    if (filled(s, half).dv < want) low = half;
    else high = half;
  }
  return `Needs ${kilograms(filled(s, high).kg)} more propellant.`;
}

/** What the legs of a stretch ask for against what is aboard: propellant for the engines, kilograms by name, starts of the engine. */
function lacking({ from: s, legs }: Stretch, lacks: number, w: PlanWorld): string[] {
  const out = lacks > 0 ? [moreFor(lacks, s)] : [];
  const kg: Record<string, number> = {};
  for (const leg of legs) for (const [resource, n] of Object.entries(leg.need.kg)) kg[resource] = (kg[resource] ?? 0) + n;
  for (const [resource, n] of Object.entries(kg)) {
    const have = s.resources[resource] ?? 0;
    const name = (w.system as { defs: { resources: Record<string, { name: string }> } } | null)?.defs.resources[resource]?.name ?? resource;
    // (What it is mixed of stands behind its name in brackets and is no part of the sentence.)
    if (n > have) out.push(`Needs ${kilograms(n - have)} more ${name.replace(/ \(.*\)$/, '')}.`);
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
    const stretches: Stretch[] = [{ from: s0, legs: [] }];
    const books: FlightPlan['books'] = [];
    const warnings: string[] = [];
    let s = s0;
    let caps = caps0;
    for (let i = 0; i <= MOST_LEGS; i++) {
      const draft = next(s, caps, w, goal, s0.tick);
      if (draft === 'done') return finish(stretches, caps0, w, goal, now, books, warnings);
      if (draft === null || i === MOST_LEGS) break;
      if ('no' in draft) return refuse([draft.no, ...(draft.missing ?? []).filter((x) => x !== draft.no)], draft.instead ?? null);
      const model = legs.get(draft.kind);
      if (model === undefined) break;
      const why = model.applies(s, caps, w);
      if (why !== null) return refuse([why]);
      const { book, warn, ...rest } = draft;
      if (warn !== undefined) warnings.push(warn);
      const leg: Leg = { ...rest, need: { dv: { mean: 0, sigma: 0 }, time: 0, ignitions: 0, kg: {} }, odds: 0 };
      const { after, need } = model.predict(s, leg, w);
      if (book) books.push({ ...book, leg: i });
      stretches.at(-1)!.legs.push({ ...leg, need });
      if (parted(s, after)) stretches.push({ from: after, legs: [] });
      caps = capsFrom(caps, s, after);
      s = after;
    }
    return refuse(['I find no way from here.']);
  }

  function finish(stretches: Stretch[], caps: Capabilities, w: PlanWorld, goal: Goal, now: number, books: FlightPlan['books'], warnings: string[]): PlanAnswer {
    const { legs: weighed, odds, total, lacks } = reckon(stretches, w, caps.vehicle);
    const short = [...new Set(stretches.flatMap((x, i) => lacking(x, lacks[i]!, w)))];
    if (short.length > 0) return refuse(short);
    if (total.dv > 0 && total.reserve < NEARLY_DRY * dvLeft(stretches.at(-1)!.from)) warnings.push('It arrives with almost nothing left to burn.');
    return { ok: true, plan: { goal, madeAt: now, from: digestOf(stretches[0]!.from), legs: weighed, total, odds, books, warnings } };
  }

  return (s, caps, w, goal, now) => {
    const answer = attempt(s, caps, w, goal, now);
    if (answer.ok) return answer;
    const less = answer.instead ?? oneStepDown(goal, s, caps, w);
    return { ...answer, instead: less !== null && attempt(s, caps, w, less, now).ok ? less : null };
  };
}

export const plan: Plan = planner(LEGS, LADDERS);
