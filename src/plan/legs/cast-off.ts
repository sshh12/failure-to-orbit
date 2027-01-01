/** LINES OFF: the anchor up, or away from the quay by the tugs, as far as it takes to turn there without a look back. */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel } from '@/core/contracts/plan';
import { v3 } from '@/core/math/vec3';
import { Helm, NO_SEA } from '../laws/helm';
import { afloatAt, broughtTo, movedIn, type Ship, type Turning, wayOf } from '../laws/sea';

export interface CastingOff extends Turning {
  /** m between her side and the quay that will do. */
  clear: number;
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
  applies: (s, caps) => (caps.sea === null ? 'It is no ship.' : s.afloat?.held == null ? 'Nothing holds it.' : null),
  predict: (s, leg) => {
    const { clear, ship, ...sea } = casting(leg.params);
    const { p, heading } = afloatAt(s, sea);
    const [port, starboard] = s.afloat!.quay;
    const gone = s.afloat!.held === 'berth' ? clear : 0;
    const time = LINES + (gone > 0 ? movedIn(gone, ship, s.kg) : 0);
    const to = v3.addScaled(p, wayOf(p, heading + Math.PI / 2), port < starboard ? gone : -gone);
    const after = broughtTo(s, sea, to, heading, 0, time);
    return { after: { ...after, afloat: { held: null, quay: [port + gone, starboard + gone] } }, need: { dv: { mean: 0, sigma: 0 }, time, ignitions: 0, kg: {} } };
  },
  fly: (leg) => {
    const { clear, ...sea } = casting(leg.params);
    const helm = new Helm();
    let away: number | null = null;
    let heading: number | null = null;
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
        // (At no berth: the anchor is up, or a hand has let go of her.)
        if (away === null && afloat.held === null) return 'done';
        const [port, starboard] = afloat.quay;
        away ??= port < starboard ? 1 : -1;
        if (afloat.held === null && Math.min(port, starboard) >= clear) return 'done';
        if (since > PATIENCE) return { no: 'The tugs do not get it off the quay.' };
        heading ??= afloatAt(state, sea).heading;
        out.channels['sway'] = away;
        helm.keeps(view, out, heading, null);
        return 'going';
      },
    };
  },
};
