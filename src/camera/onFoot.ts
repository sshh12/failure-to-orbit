/**
 * THE EYE OF SOMEBODY ON THEIR FEET, steadied. The snapshot has them step by step, as the simulation does: a stair in one step, the
 * body always against its weight or square to the floor of the room. Eyes are carried by knees and neck, so here a stair is a short
 * rise, and of a deck's roll and pitch the picture takes a share: the horizon stays nearly level and the deck is seen to go over.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { ViewerSnapshot } from '@/core/contracts/viewer';
import { personRulesOf } from '@/core/defs/controls';
import { quat, type Quat } from '@/core/math/quat';
import { clamp, DEG, smoothstep } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { approach, bodyById, slerpDir, smoothBlend } from './cameraMath';
import { axesOfFrame, bodyUnder, eyeLeftBehind, isSeated, vesselOfFrame } from './looker';

/** Of a deck's roll and pitch the picture takes this much, unless the player has it otherwise. */
export const DECK_SHARE = 0.3;
/** A deck that leans further than the first of these is less and less taken for one; from the second on it is a wall. */
const LEANING = [25 * DEG, 40 * DEG] as const;
/** Time constants, s: of the knees, by which a stair reaches the eye, and of the hips, by which it gets over the feet when a leaning deck sets the body up another way. */
const KNEES = 0.06;
const HIPS = 0.2;
/** The eye is never further than this from where the body has it, m, and what moves further in one picture was put there. */
const MOST = 0.5;
const PUT = 1;
/** Another idea of what is upright (on board, ashore, in flight) comes over the view in this time, s, unless it is another world's. */
const SETTLE = 0.6;
const ANOTHER_WORLD = 60 * DEG;
/** Weight that comes and goes under somebody in flight reaches the view with this time constant, s. */
const FELT = 0.15;

const RESTS: ReadonlySet<VesselSnapshot['situation']> = new Set<VesselSnapshot['situation']>(['prelaunch', 'landed', 'splashed']);

export interface Stance {
  viewer: ViewerSnapshot;
  person: NonNullable<ViewerSnapshot['person']>;
  /** The eye in ROOT. */
  eye: Vec3;
  /** View -> ROOT with a level head, and with the look up or down. */
  level: Quat;
  look: Quat;
  /** The vessel they are on or in; null: none, or a thing that stands. */
  aboard: VesselSnapshot | null;
  bodyId: string;
}

/** A view with the look up or down taken out of it. */
const upright = (look: Quat, pitch: number): Quat => quat.mul(look, quat.fromAxisAngle(v3.unitX(), -pitch));

export const onFoot = (s: SimSnapshot): ViewerSnapshot | null => (s.viewer?.person && !isSeated(s.viewer) ? s.viewer : null);

/** How far the eye is from where the body has it: it comes back there without swinging past. ROOT axes. */
class Give {
  off = v3.zero();
  vel = v3.zero();

  constructor(private readonly time: number) {}

  still(): void {
    this.off = v3.zero();
    this.vel = v3.zero();
  }

  /** The body went by `way`, and the eye did not yet. */
  left(way: Vec3): void {
    this.off = v3.sub(this.off, way);
    const far = v3.len(this.off);
    if (far > MOST) this.off = v3.scale(this.off, MOST / far);
  }

  step(dt: number): Vec3 {
    if (dt <= 0 || (v3.lenSq(this.off) === 0 && v3.lenSq(this.vel) === 0)) return this.off;
    const w = 1 / this.time;
    const push = v3.addScaled(this.vel, this.off, w);
    const fades = Math.exp(-w * dt);
    this.off = v3.scale(v3.addScaled(this.off, push, dt), fades);
    this.vel = v3.scale(v3.addScaled(this.vel, push, -w * dt), fades);
    if (v3.len(this.off) < 1e-6 && v3.len(this.vel) < 1e-5) this.still();
    return this.off;
  }
}

export class Footing {
  private seen: SimSnapshot | null = null;
  private readonly knees = new Give(KNEES);
  private readonly hips = new Give(HIPS);
  /** Eyes over soles, m. */
  private readonly tall: number;
  /** Of the body in the air, along its own up, m/s. */
  private falling = 0;
  /** By what the view was upright in the last picture, and what was up then, in ROOT. */
  private by = '';
  private shown: Vec3 | null = null;
  /** What feels like up in flight, in the axes of the frame. */
  private felt = v3.unitZ();
  /** The difference to what was up before, a turn in ROOT that fades. */
  private settling: { turn: Vec3; t: number } | null = null;

  /** `share`: of a deck's roll and pitch, 0..1. */
  constructor(
    private readonly defs: DefLibrary,
    private readonly share: () => number = () => DECK_SHARE,
  ) {
    this.tall = personRulesOf(defs).size.eye;
  }

  private readonly radius = (bodyId: string): number => this.defs.bodies[bodyId]?.radius ?? 0;

  reset(): void {
    this.seen = this.shown = this.settling = null;
    this.falling = 0;
    this.knees.still();
    this.hips.still();
  }

  update(s: SimSnapshot, viewer: ViewerSnapshot, dt: number): Stance {
    const person = viewer.person!;
    const aboard = vesselOfFrame(s, viewer.frame);
    const at = viewer.eyeRoot.p;
    const bodyId = aboard?.bodyId ?? (viewer.frame.kind === 'part' ? bodyUnder(s, this.radius, at) : viewer.frame.body);
    const body = upright(viewer.eyeRoot.q, person.pitch);
    const own = quat.rotate(body, v3.unitY());
    const eye = v3.add(at, this.give(s, viewer, own, dt));
    const level = squared(quat.rotate(body, v3.unitZ()), this.up(s, viewer, aboard, bodyId, own, dt));
    this.seen = s;
    return { viewer, person, eye, level, look: quat.normalize(quat.mul(level, quat.fromAxisAngle(v3.unitX(), person.pitch))), aboard, bodyId };
  }

  /** From where the body has the eye to where it is, in ROOT. */
  private give(s: SimSnapshot, viewer: ViewerSnapshot, own: Vec3, dt: number): Vec3 {
    const { knees, hips } = this;
    const { mode } = viewer.person!;
    const was = this.seen?.viewer?.person ?? null;
    const left = was === null ? null : eyeLeftBehind(this.seen!, s, this.radius);
    if (was !== null && left !== null) {
      const moved = v3.sub(viewer.eyeRoot.p, left.p);
      const rose = v3.dot(moved, own);
      if (v3.len(moved) > PUT) {
        knees.still();
        hips.still();
      } else {
        if (mode === 'stand') {
          // (Who comes down goes on down with their eyes for a moment.)
          if (was.mode === 'air') knees.vel = v3.addScaled(knees.vel, own, Math.min(0, this.falling));
          knees.left(v3.scale(own, rose));
        }
        if (mode === 'float' || was.mode === 'float') hips.still();
        else hips.left(v3.scale(v3.reject(v3.sub(own, quat.rotate(upright(left.q, was.pitch), v3.unitY())), own), this.tall));
      }
      if (dt > 0) this.falling = mode === 'air' ? rose / dt : 0;
    }
    return v3.add(knees.step(dt), hips.step(dt));
  }

  /** What is up in the picture, in ROOT. */
  private up(s: SimSnapshot, viewer: ViewerSnapshot, aboard: VesselSnapshot | null, bodyId: string, own: Vec3, dt: number): Vec3 {
    const { frame } = viewer;
    // Afloat there is no level: the body lies as it lies. By the vertical where the ground or the sea carries them, else by the weight.
    const kind = viewer.person!.mode === 'float' ? 'afloat' : (aboard === null ? frame.kind !== 'orbit' : RESTS.has(aboard.situation) || aboard.contact.waterSubmersion > 0) ? 'level' : 'felt';
    const by = `${kind} ${frame.kind === 'part' ? `${frame.craft}/${frame.part}/${frame.joint ?? ''}` : frame.body}`;
    const anew = by !== this.by;
    this.by = by;
    let up = own;
    if (kind === 'level') {
      up = v3.normalize(v3.sub(viewer.eyeRoot.p, bodyById(s, bodyId).rRoot));
      if (aboard !== null) up = this.leant(up, aboard);
    } else if (kind === 'felt') {
      const axes = axesOfFrame(viewer);
      const now = quat.rotateInv(axes, own);
      this.felt = anew || this.shown === null ? now : v3.normalize(v3.lerp(this.felt, now, approach(dt, FELT)));
      up = quat.rotate(axes, this.felt);
    }
    if (anew && this.shown !== null) {
      const turn = quat.toRotVec(quat.fromTo(up, this.shown));
      this.settling = v3.len(turn) > ANOTHER_WORLD ? null : { turn, t: 0 };
    }
    if (this.settling !== null) {
      this.settling.t += dt / SETTLE;
      const left = 1 - smoothBlend(this.settling.t);
      up = quat.rotate(quat.fromRotVec(v3.scale(this.settling.turn, left)), up);
      if (left === 0) this.settling = null;
    }
    this.shown = up;
    return up;
  }

  /** The vertical, with its share of how far the deck leans. */
  private leant(vertical: Vec3, { q }: VesselSnapshot): Vec3 {
    // (A ship lies on her keel and a rocket stands on its tail: what is up on board is the axis that is up now.)
    let deck = vertical;
    let most = 0;
    for (const axis of [v3.unitX(), v3.unitY(), v3.unitZ()]) {
      const a = quat.rotate(q, axis);
      const d = v3.dot(a, vertical);
      if (Math.abs(d) > most) [deck, most] = [v3.scale(a, Math.sign(d)), Math.abs(d)];
    }
    const lean = Math.acos(Math.min(1, most));
    return slerpDir(vertical, deck, clamp(this.share(), 0, 1) * (1 - smoothstep(LEANING[0], LEANING[1], lean)));
  }
}

/** View -> ROOT with `up` up, looking as near as that allows away from `back`. */
function squared(back: Vec3, up: Vec3): Quat {
  const level = v3.reject(back, up);
  const z = v3.len(level) < 1e-6 ? v3.anyOrthogonal(up) : v3.normalize(level);
  return quat.fromBasis(v3.cross(up, z), up, z);
}
