/**
 * THE CAMERA THAT GOES ROUND SOMETHING (mode 'orbit'), for whoever only looks on: a craft, a thing that stands in a town, a place, a body. The
 * hand turns it about that and brings it nearer, and it stays with it wherever it goes. Round what rests on the ground it turns with the
 * ground; round what flies it keeps its direction among the stars, so a ship is seen to turn. Never under the ground.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { View } from '@/core/contracts/view';
import { quat, type Quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { below, CLEAR, frameIn, levelled, levelling, sameAim, seenFrom, sightOf, toldIn, turned, viewOf, type Aim, type Gaze, type Sight } from './aims';
import { approach, lookRotation, viewForward, viewUp, type FlightCameraRig } from './cameraMath';
import { looksOn } from './freeRig';

const FOV = 60 * DEG;
/** From so many of its radii, at the nearest, at first and at the furthest; and never further than this, m. */
const NEAREST = 1.3;
const FIRST = 3;
const FURTHEST = 400;
const FAR = 5e9;
/** The zoom answers with this time constant, s. */
const ZOOMS = 0.12;

export interface OrbitRigOptions {
  defs: DefLibrary;
  terrain?: TerrainProvider;
  fovY?: number;
}

export interface OrbitRig extends FlightCameraRig {
  /** What it goes round; null: nothing, and there is no such view. */
  readonly aim: Aim | null;
  /** What it goes round from here on, seen as the last picture was seen. */
  round(aim: Aim | null): void;
  /** Said of every picture, whichever camera it is of: from that one it is taken over. */
  saw(s: SimSnapshot): void;
  /** What the session is to show for it; null before the first picture, and while no clock is known. */
  readonly view: View | null;
  /** How high over the ground it is, m (NaN: the heights there are not in yet). Of the last picture. */
  readonly height: number;
}

export function createOrbitRig(o: OrbitRigOptions): OrbitRig {
  const { defs, terrain } = o;
  const fovY = o.fovY ?? FOV;
  let aim: Aim | null = null;
  /** In the axes `turnsWith` says: those of a body that turns, or ROOT's. */
  let gaze: Gaze | null = null;
  let turnsWith: string | null = null;
  let dist = 0;
  let wanted = 0;
  let view: View | null = null;
  let height = NaN;
  let seen: SimSnapshot | null = null;

  const axesOf = (s: SimSnapshot, body: string | null): Quat => (body === null ? null : frameIn(s, { kind: 'body', body }))?.q ?? quat.identity();
  const reach = ({ radius }: Sight): [number, number] => [NEAREST * radius, Math.min(FAR, Math.max(FURTHEST * radius, 2000))];
  const look = (q: Quat, axes: Quat): Gaze => ({ ahead: quat.rotateInv(axes, viewForward(q)), up: quat.rotateInv(axes, viewUp(q)) });

  return {
    mode: 'orbit',
    kind: 'external',
    isAvailable: (s) => looksOn(s) && aim !== null && sightOf(defs, s, aim) !== null,
    get aim() {
      return aim;
    },
    get view() {
      return view;
    },
    get height() {
      return height;
    },
    round(next) {
      if (next && aim && sameAim(next, aim)) return;
      aim = next;
      // (From as far as suits its size; the look stays.)
      dist = wanted = 0;
    },
    saw(s) {
      seen = s;
    },
    activate(from, s) {
      const was = toldIn(seen, s);
      const to = aim && sightOf(defs, was, aim);
      if (!from || from.kind === 'map' || !to) return;
      turnsWith = to.frame.kind === 'body' ? to.frame.body : null;
      const away = v3.sub(to.centre, from.positionRoot);
      const far = v3.len(away);
      const q = far > 1 ? lookRotation(v3.scale(away, 1 / far), viewUp(from.qViewToRoot)) : from.qViewToRoot;
      gaze = look(q, axesOf(was, turnsWith));
      dist = wanted = clamp(far, ...reach(to));
    },
    update(s, input, realDt) {
      const to = sightOf(defs, s, aim!)!;
      const on = to.frame.kind === 'body' ? to.frame.body : null;
      if (gaze && on !== turnsWith) {
        // (It set off, or came to rest: the look is the same one, told in other axes.)
        const [was, is] = [axesOf(s, turnsWith), axesOf(s, on)];
        const turn = (d: Vec3): Vec3 => quat.rotateInv(is, quat.rotate(was, d));
        gaze = { ahead: turn(gaze.ahead), up: turn(gaze.up) };
      }
      turnsWith = on;
      const axes = axesOf(s, on);
      const around = below(defs, terrain, s, to.centre);
      const body = defs.bodies[around.bodyId]!;
      const level = aim!.kind !== 'body' && v3.dist(to.centre, around.centre) < 2 * body.radius;
      const upright = quat.rotateInv(axes, level ? around.up : v3.unitZ());
      if (!gaze) {
        const flat = v3.anyOrthogonal(upright);
        gaze = turned({ ahead: flat, up: upright }, 0, -20 * DEG);
      }
      gaze = turned(levelled(gaze, upright, levelling(realDt)), input.yaw, input.pitch);
      const [near, far] = reach(to);
      if (wanted === 0) wanted = dist = clamp(FIRST * to.radius, near, far);
      if (input.zoom > 0 && Number.isFinite(input.zoom)) wanted = clamp(wanted * input.zoom, near, far);
      dist *= Math.exp(Math.log(wanted / dist) * approach(Math.max(0, realDt), ZOOMS));

      let q = viewOf(gaze, axes);
      let eye = v3.addScaled(to.centre, viewForward(q), -dist);
      const under = below(defs, terrain, s, eye, to.centre);
      height = under.known ? Math.max(CLEAR, under.height) : under.room > 0 ? under.height : NaN;
      if (v3.dist(eye, under.centre) < under.least) {
        eye = v3.addScaled(under.centre, under.up, under.least);
        q = lookRotation(v3.normalize(v3.sub(to.centre, eye)), under.up);
      }
      const clock = s.time.clockId;
      const vessel = aim!.kind === 'craft' ? s.vessels.find((v) => v.crafts.some((c) => c.id === (aim as { craft: string }).craft)) : undefined;
      if (vessel && aim!.kind === 'craft') view = { mode: 'follow', craft: aim!.craft };
      else if (clock === null) view = null;
      else {
        const ground = frameIn(s, { kind: 'body', body: to.bodyId })!;
        view = { mode: 'free', clock, frame: { kind: 'body', body: to.bodyId }, pos: v3.toTuple(seenFrom(ground, eye)), vel: [0, 0, 0] };
      }
      return {
        mode: 'orbit',
        kind: 'external',
        positionRoot: eye,
        qViewToRoot: q,
        fovY,
        insideVesselId: null,
        focusVesselId: vessel?.id ?? null,
        focusBodyId: to.bodyId,
        exposureCompensation: 0,
        minEv100: null,
        fillLight: 0,
      } satisfies CameraState;
    },
  };
}
