/**
 * HOW LIKELY A PLAN IS, from what is left in the tanks and from the flights before it. Three sources and nothing else: a requirement that is
 * not met has no odds, a margin has those of its spread, and each leg those of its record. First values stand until flights replace them.
 */
import type { FlightPlan, Leg, Odds, PlanState, PlanWorld } from '@/core/contracts/plan';
import { FEW_FLIGHTS } from './say';
import { dvLeft } from './state';

/** Chance of a leg before anybody flew it, and what it costs over its prediction: m/s, or a share of it. */
interface First {
  p: number;
  bias?: number;
  sigma?: number;
  share?: number;
  shareSigma?: number;
}

const FIRST: Readonly<Record<string, First>> = {
  'wait-for': { p: 0.995 },
  configure: { p: 0.995 },
  coast: { p: 0.995 },
  home: { p: 0.995 },
  ascend: { p: 0.98, bias: 100, sigma: 80 },
  burn: { p: 0.995, share: 0.01, shareSigma: 0.01 },
  'burn/transfer': { p: 0.98, bias: 15, sigma: 15 },
  'burn/capture': { p: 0.99, share: 0.02, shareSigma: 0.02 },
  'close-in': { p: 0.98, bias: 3, sigma: 3 },
  dock: { p: 0.95, bias: 1, sigma: 1 },
  brake: { p: 0.985, share: 0.02, shareSigma: 0.015 },
  touchdown: { p: 0.985 },
  entry: { p: 0.985 },
  chutes: { p: 0.985 },
  'chutes/hard': { p: 0.1 },
};
const ANY: First = { p: 0.98 };

/** A record of ten flights weighs as much as the first value. */
const FIRST_WEIGHT = 10;
/** Nobody is promised more. */
const MOST = 0.99;
/** Under this chance of enough propellant the plan is refused, with what it lacks. */
const HOPELESS = 0.01;
/** Standard deviations to the fifth percentile: what is in hand in nineteen flights of twenty. */
const NINETEEN_OF_TWENTY = 1.645;

/** Name a leg's record stands under: a burn into an orbit and a burn for another body fail for different reasons. */
export const recordOf = (leg: Pick<Leg, 'kind' | 'params'>): string => (typeof leg.params['why'] === 'string' ? `${leg.kind}/${leg.params['why']}` : leg.kind);

/** A leg that names the kilograms it uses is paid from those; every other from the tanks of the main engines. */
const paysInKg = (leg: Leg): boolean => Object.keys(leg.need.kg).length > 0;

/** Share of a normal distribution below z. */
function below(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const tail = 0.3989422804 * Math.exp((-z * z) / 2) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - tail : tail;
}

export interface Reckoning {
  legs: Leg[];
  odds: Odds;
  total: FlightPlan['total'];
  /** Of each stretch, m/s the craft lacks to get through in nineteen flights of twenty; 0 when it has a chance worth a plan. */
  lacks: number[];
}

/** Legs flown from the same tanks: a craft that lets go of another goes on with its own, and a new stretch begins. */
export interface Stretch {
  from: PlanState;
  legs: Leg[];
}

/** Weighs the legs of a plan: fills in each leg's odds and adds them up. `reserve` is what is left at the end of the last stretch. */
export function reckon(stretches: readonly Stretch[], w: PlanWorld, vehicle: string): Reckoning {
  const asked = stretches.map(() => ({ mean: 0, variance: 0 }));
  let skill = 1;
  let time = 0;
  let worst = { leg: -1, p: Infinity, flown: 0, succeeded: 0 };
  const weighed = stretches.flatMap(({ legs }, part) => legs.map((leg) => ({ leg, sum: asked[part]! }))).map(({ leg, sum }, i) => {
    const name = recordOf(leg);
    const first = FIRST[name] ?? FIRST[leg.kind] ?? ANY;
    const { flown, succeeded, dvBias, dvSigma } = w.record(name, vehicle);
    const p = (FIRST_WEIGHT * first.p + succeeded) / (FIRST_WEIGHT + flown);
    const { dv } = leg.need;
    if (!paysInKg(leg) && dv.mean > 0) {
      const known = flown >= FEW_FLIGHTS;
      sum.mean += dv.mean + (known ? dvBias : (first.bias ?? 0) + (first.share ?? 0) * dv.mean);
      const sigma = known ? dvSigma : (first.sigma ?? 0) + (first.shareSigma ?? 0) * dv.mean;
      sum.variance += sigma * sigma + dv.sigma * dv.sigma;
    }
    skill *= p;
    time += leg.need.time;
    if (p < worst.p) worst = { leg: i, p, flown, succeeded };
    return { ...leg, odds: Math.min(MOST, p) };
  });
  const margins = asked.map(({ mean, variance }, part) => {
    const have = dvLeft(stretches[part]!.from);
    const sigma = Math.sqrt(variance);
    const enough = mean === 0 ? 1 : have === 0 ? 0 : sigma > 0 ? below((have - mean) / sigma) : have >= mean ? 1 : 0;
    return { enough, inHand: have - mean - NINETEEN_OF_TWENTY * sigma };
  });
  const mean = asked.reduce((sum, x) => sum + x.mean, 0);
  const enough = margins.reduce((p, x) => p * x.enough, 1);
  const reserve = Math.max(0, margins.at(-1)?.inHand ?? 0);
  // (The tanks may be a greater risk than any leg: then it is the last one they have to last for.)
  const scarce = margins.reduce((least, x, part) => (x.enough < margins[least]!.enough ? part : least), 0);
  const dry = margins[scarce] !== undefined && margins[scarce].enough < worst.p;
  const partOf = stretches.flatMap(({ legs }, part) => legs.map(() => part));
  const last = weighed.findLastIndex((leg, i) => partOf[i] === scarce && !paysInKg(leg) && leg.need.dv.mean > 0);
  const weakest = worst.leg < 0 ? null : dry ? { leg: last, why: 'running out of propellant' } : { leg: worst.leg, why: lower(weighed[worst.leg]!.say.next) };
  return {
    legs: weighed,
    // (No record of a leg says how far the tanks last.)
    odds: { p: Math.min(MOST, enough * skill), flown: dry ? 0 : worst.flown, succeeded: dry ? 0 : worst.succeeded, weakest },
    total: { dv: mean, reserve, time },
    lacks: margins.map((x) => (x.enough < HOPELESS ? -x.inHand : 0)),
  };
}

const lower = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);
