/** LINES OFF: the anchor up, or aside by the tugs, away from a quay, as far as it takes to turn there without a look back. */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel } from '@/core/contracts/plan';
import { v3, type Vec3 } from '@/core/math/vec3';
import { Helm, NO_SEA } from '../laws/helm';
import { afloatAt, broughtTo, movedIn, type Ship, type Turning, wayOf } from '../laws/sea';

export interface CastingOff extends Turning {
  /** m to starboard that she is taken; less than nothing: to port; 0: she is only let go. */
  aside: number;
  ship: Ship;
}

/** s between two orders to heave the anchor up. */
const AGAIN = 2;
/** s after which the tugs have shown whether they can take her off. */
const PATIENCE = 240;
/** What gets her under way from her lines. */
const LINES = 15;

const casting = (params: Record<string, unknown>): CastingOff => params as unknown as CastingOff;

export const castOff: LegModel = {
  kind: 'cast-off',
  applies: (s, caps) => (caps.sea === null ? 'It is no ship.' : s.afloat === undefined ? NO_SEA : null),
  predict: (s, leg) => {
    const { aside, ship, ...sea } = casting(leg.params);
    const { p, heading } = afloatAt(s, sea);
    const [port, starboard] = s.afloat!.quay;
    const gone = Math.abs(aside);
    const time = (s.afloat!.held === null ? 0 : LINES) + (gone > 0 ? movedIn(gone, ship, s.kg) : 0);
    const after = broughtTo(s, sea, v3.addScaled(p, wayOf(p, heading + Math.PI / 2), aside), heading, 0, time);
    return { after: { ...after, afloat: { held: null, quay: [port + gone, starboard + gone] } }, need: { dv: { mean: 0, sigma: 0 }, time, ignitions: 0, kg: {} } };
  },
  fly: (leg) => {
    const { aside, ship: _ship, ...sea } = casting(leg.params);
    const helm = new Helm();
    let from: { p: Vec3; heading: number } | null = null;
    let heaved = -Infinity;
    return {
      step: (view, out) => {
        const { state, tick } = view;
        const { afloat } = state;
        if (!afloat) return { no: NO_SEA };
        const since = helm.stop(tick, out);
        if (afloat.held === 'anchor') {
          if (tick - heaved >= AGAIN * TICKS_PER_SECOND) {
            heaved = tick;
            out.acts.push({ action: 'anchor', arg: { kind: 'number', value: 0 } });
          }
          return 'going';
        }
        const now = afloatAt(state, sea);
        from ??= now;
        const gone = v3.dot(v3.sub(now.p, from.p), wayOf(from.p, from.heading + Math.PI / 2)) * Math.sign(aside);
        if (afloat.held === null && gone >= Math.abs(aside)) return 'done';
        if (since > PATIENCE) return { no: 'The tugs do not get it off the quay.' };
        out.channels['sway'] = Math.sign(aside);
        helm.keeps(view, out, from.heading, null);
        return 'going';
      },
    };
  },
};
