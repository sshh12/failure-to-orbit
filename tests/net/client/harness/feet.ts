/** Somebody on foot, by what a page has: their hands through the session, and where they are out of the picture. */
import type { Controls, Offer } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import { stepsOf } from '@/core/controls/bind';
import { personRulesOf } from '@/core/defs/controls';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { controlProfiles } from '@/sim/control/stations';

/** Steps of a whole turn. */
export const TURN = 65536;
const NORTH = v3.new(0, 0, 1);

export const themselves = (s: SimSnapshot): PersonSnapshot => s.people!.find((p) => p.own)!;
export const other = (s: SimSnapshot): PersonSnapshot | undefined => s.people!.find((p) => !p.own);

/** Where somebody is on the ground, which stays while the ground turns. */
export function groundOf(s: SimSnapshot, who: PersonSnapshot): Vec3 {
  const { frame } = who;
  if (frame.kind !== 'body') throw new Error(`${who.name} is not on the ground`);
  const body = s.bodies.find((b) => b.id === frame.body)!;
  return quat.rotate(quat.conj(body.qFixedToRoot), v3.sub(who.poseRoot.p, body.rRoot));
}

export class Feet {
  private turn = 0;
  private tilt = 0;

  constructor(
    private readonly defs: DefLibrary,
    private readonly session: SimSession,
  ) {}

  /** `ahead`, `right`: of a walk; `turn`, `tilt`: by so many steps more, to the right and up. */
  go(ahead: number, right = 0, turn = 0, tilt = 0): void {
    this.turn = (this.turn + turn + TURN) % TURN;
    this.tilt = (this.tilt + tilt + TURN) % TURN;
    const { def, number } = controlProfiles(this.defs).get(personRulesOf(this.defs).profile)!;
    const hand: Partial<Record<string, number>> = { moveX: right, moveY: ahead };
    const controls: Controls = { profile: number, values: def.channels.map((c) => (c.id === 'turn' ? this.turn : c.id === 'tilt' ? this.tilt : c.range === 'angle' || c.range === 'flags' ? 0 : stepsOf(c, hand[c.id] ?? 0))) };
    this.session.setHands(controls);
  }

  /** To look at a place of the body they are on, and walk there. */
  towards(s: SimSnapshot, to: Vec3): void {
    const from = groundOf(s, themselves(s));
    const up = v3.normalize(from);
    const east = v3.normalize(v3.cross(NORTH, up));
    const way = v3.sub(to, from);
    const heading = Math.atan2(v3.dot(way, east), v3.dot(way, v3.cross(up, east)));
    const by = Math.round(((heading - s.viewer!.person!.heading) / (2 * Math.PI)) * TURN);
    this.go(1, 0, ((by % TURN) + TURN) % TURN);
  }

  /** What they can do now, by its word; undefined: it is not offered, or not now. */
  offer(s: SimSnapshot, verb: string): Offer | undefined {
    return s.viewer!.offers.find((o) => o.verb === verb && o.blocked === null);
  }

  /** What the button says is done. */
  use(s: SimSnapshot, verb: string): string {
    const offer = this.offer(s, verb);
    if (offer === undefined) throw new Error(`there is nothing to ${verb}: ${JSON.stringify(s.viewer!.offers.map((o) => [o.verb, o.key.craft, o.item, o.blocked]))}`);
    const done = this.session.act('use', { kind: 'use', key: offer.key, verb, item: offer.item });
    if (!done.ok) throw new Error(`${verb}: ${done.reason}`);
    return offer.key.craft;
  }
}
