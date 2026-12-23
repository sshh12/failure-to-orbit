/** The stand-ins of a picture (shapes.ts) as a feature of the renderer: placed about the picture's place, its people walking. */
import type { FrameContext, RenderFeature } from '@/core/contracts/render';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { LiteRenderer } from '@/render/lite';
import { LIMB, standInModels, type PersonPiece } from './shapes';
import type { Person, Picture } from './stage';

/** Light of one lamp in a module, cd at the exposure 1: a lamp follows the exposure, as a cabin's does. */
const LAMP_LIGHT = 1.6;
const LAMPS_AT_ONCE = 8;
/** Steps a second, and how far a leg and an arm swing, rad. */
const PACE = 0.9;
const SWING = 0.5;
const HIP = 0.98;

type Put = (piece: PersonPiece, at: Vec3, turn: Quat) => void;

/** One person as sixteen rigid pieces, in their own axes: x ahead, z up, z = 0 under their feet. */
function posed(step: number | null, put: Put): void {
  const about = (a: number): Quat => quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, -a);
  const hang = (from: Vec3, turn: Quat, length: number): Vec3 => v3.add(from, quat.rotate(turn, { x: 0, y: 0, z: -length }));
  const upright = quat.identity();
  const wave = step === null ? 0 : Math.sin(step * 2 * Math.PI);
  const rise = HIP - Math.abs(wave) * 0.04;
  put('hips', { x: 0, y: 0, z: rise }, upright);
  put('chest', { x: 0, y: 0, z: rise + 0.38 }, upright);
  put('head', { x: 0.02, y: 0, z: rise + 0.82 }, upright);
  put('pack', { x: -0.27, y: 0, z: rise + 0.42 }, upright);
  for (const side of [-1, 1]) {
    const leg = about(side * wave * SWING);
    const knee = hang({ x: 0, y: side * 0.11, z: rise - 0.02 }, leg, LIMB.thigh);
    const shin = about(side * wave * SWING - Math.max(0, -side * wave) * 0.6 - 0.05);
    const ankle = hang(knee, shin, LIMB.shin);
    put('thigh', { x: 0, y: side * 0.11, z: rise - 0.02 }, leg);
    put('shin', knee, shin);
    put('boot', ankle, upright);
    const shoulder = { x: 0, y: side * 0.31, z: rise + 0.56 };
    const arm = about(-side * wave * SWING * 0.8);
    const elbow = hang(shoulder, arm, LIMB.upperArm);
    const fore = about(-side * wave * SWING * 0.8 + 0.35);
    put('upperArm', shoulder, arm);
    put('forearm', elbow, fore);
    put('hand', hang(elbow, fore, LIMB.forearm), fore);
  }
}

export interface StandIns extends RenderFeature {
  /** From the next frame on, what stands in this picture. */
  show(picture: Picture): void;
}

export function createStandIns(renderer: LiteRenderer): StandIns {
  const models = new Map<string, ReturnType<LiteRenderer['meshes']['createModel']>>();
  const batch = renderer.meshes.createBatch('probe');
  let shown: Picture | null = null;
  const heading = (a: number): Quat => quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, a);

  return {
    id: 'probe',
    init() {
      for (const data of standInModels()) models.set(data.name, renderer.meshes.createModel(data));
    },
    show(picture) {
      shown = picture;
    },
    prepare(f: FrameContext) {
      batch.begin(f);
      if (shown) {
        const { place, things, people, lamps } = shown;
        const origin = v3.sub(place.at, f.camera.positionRoot);
        const inFrame = (p: Vec3): Vec3 => v3.add(origin, quat.rotate(place.q, p));
        for (const t of things) batch.add(models.get(t.model)!, { originRelCam: inFrame(t.at), q: quat.mul(place.q, heading(t.heading)), bodyFixed: true });
        people.forEach((p: Person) => {
          const q = quat.mul(place.q, heading(p.heading));
          const feet = inFrame(p.at);
          posed(p.step === null ? null : p.step + f.realTime * PACE, (piece, at, turn) => batch.add(models.get(piece)!, { originRelCam: v3.add(feet, quat.rotate(q, at)), q: quat.mul(q, turn), bodyFixed: false }));
        });
        const intensity = LAMP_LIGHT / f.exposure;
        lamps
          .map(inFrame)
          .sort((a, b) => v3.lenSq(a) - v3.lenSq(b))
          .slice(0, LAMPS_AT_ONCE)
          .forEach((posRelCam) => f.lights.push({ kind: 'point', posRelCam, intensity: [intensity, intensity * 0.95, intensity * 0.86], range: 7, radius: 0.2 }));
      }
      batch.finish();
    },
    drawShadow: (_f, pass) => batch.drawShadow(pass),
    drawGBuffer: (_f, pass) => batch.drawGBuffer(pass),
  };
}
