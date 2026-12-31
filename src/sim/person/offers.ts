/**
 * WHAT A HAND CAN DO NOW, the best first, and whether a press is taken. Offers are never sent: both sides make them from the same state.
 */
import type { Offer } from '@/core/contracts/control';
import type { PartKey } from '@/core/contracts/ids';
import { v3 } from '@/core/math/vec3';
import { samePart } from '../vessel/ids';
import { USES, useOf } from './uses';
import { IN_THE_WAY, type OfferSink, TOO_FAR, type UseContext, type UseKind } from './uses/registry';

/** So many are listed. */
const MOST = 4;
/** What was shown stays, unless something is better by this. */
const SHOWN = 0.25;
/** Nearer than this the look does not matter, m; else it must be within an angle of this cosine. */
const BESIDE = 0.6;
const IN_VIEW = 0.5;
/** Somebody in a seat gets up first. */
const IN_PASSING = 0.3;
/** What they cannot do comes after what they can, unless they look straight at it. */
const NOT_NOW = 0.5;

export type Shown = Pick<Offer, 'verb' | 'key' | 'item'>;
const isShown = (o: Offer, shown: Shown | null): boolean => shown !== null && o.verb === shown.verb && o.item === shown.item && samePart(o.key, shown.key);

/** Nobody does anything with their hands who is on a timed way, knocked over or lost. */
const free = ({ person: p }: UseContext): boolean => p.body.hurt < 1 && p.mode !== 'path' && p.mode !== 'down';

/** What is in reach and in view, the best first, four at most: what cannot be done only has the places that are left. `shown`: what the button said last. */
export function offersOf(c: UseContext, shown: Shown | null = null): Offer[] {
  if (!free(c)) return [];
  const seated = c.person.mode === 'station';
  const all: { use: UseKind; at: Parameters<OfferSink['add']>[4]; offer: Offer }[] = [];
  const out: OfferSink = {
    add(use, near, item, label, at, { say = use.say, hold = use.hold, reach = c.rules.reach.hand } = {}) {
      const to = v3.sub(at, c.eye);
      const distance = v3.len(to);
      if (distance > reach) return;
      const cos = distance === 0 ? 1 : v3.dot(to, c.look) / distance;
      if (!seated && cos < IN_VIEW && distance >= BESIDE) return;
      const score = seated ? use.priority - (use.verb === 'leave' ? 0 : IN_PASSING) : cos + 0.6 * (1 - distance / reach) + use.priority;
      all.push({ use, at, offer: { verb: use.verb, say, label, key: near.key, item, distance, score, blocked: null, by: use.by?.(c, near.key, item) ?? null, hold } });
    },
  };
  for (const use of USES) use.offers(c, out);
  for (const { use, offer } of all) {
    if (isShown(offer, shown)) offer.score += SHOWN;
    offer.blocked = use.check(c, offer.key, offer.item);
    if (offer.blocked !== null) offer.score -= NOT_NOW;
  }
  all.sort((a, b) => b.offer.score - a.offer.score);
  const best: Offer[] = [];
  for (const possible of [true, false]) {
    for (const { use, at, offer } of all) {
      if (best.length === MOST) break;
      // (What a wall is before is not there for them.)
      if ((offer.blocked === null) !== possible || offer.blocked === IN_THE_WAY || offer.blocked === TOO_FAR || (use.touch === true && !c.clear(at))) continue;
      best.push(offer);
    }
  }
  return best.sort((a, b) => b.score - a.score);
}

/** Why a press is not taken; null = it is. Judged by reach and never by the look: that of the press is over. */
export function judge(c: UseContext, key: PartKey, verb: string, item: string): string | null {
  const use = useOf(verb);
  if (use === null) return 'No such thing to do';
  if (!free(c)) return 'Not now';
  let found: Parameters<OfferSink['add']>[4] | null = null;
  use.offers(c, {
    add(_use, near, name, _label, at, { reach = c.rules.reach.hand } = {}) {
      if (found === null && name === item && samePart(near.key, key) && v3.dist(at, c.eye) <= reach + c.rules.reach.slack) found = at;
    },
  });
  if (found === null) return TOO_FAR;
  return use.touch === true && !c.clear(found) ? IN_THE_WAY : use.check(c, key, item);
}
