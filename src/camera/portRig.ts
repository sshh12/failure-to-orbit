/**
 * The view from the pilot's docking port (mode 'docking'): the eye at the port's face, looking along its axis with the
 * craft's back up, so what the picture shows to the right is where the thrusters push to the right. There for as long as
 * the craft is flown from a docking port that is not docked yet.
 */
import type { DefLibrary, DockingPortModuleDef } from '@/core/contracts/defs';
import type { CameraInput, CameraState } from '@/core/contracts/render';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { activeVesselOf, partKeyOf } from '@/core/access/snapshotAccess';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { lookRotation, type FlightCameraRig } from './cameraMath';

/** A docking port as the snapshot stands: the middle of its face and the way it looks, in the ROOT frame. */
export interface PortPose {
  def: DockingPortModuleDef;
  face: Vec3;
  axis: Vec3;
}

export function portPose(defs: DefLibrary, v: VesselSnapshot, partKey: string): PortPose | null {
  const part = v.parts.find((p) => partKeyOf(v, p) === partKey);
  const partDef = part && defs.parts[part.def];
  const def = partDef?.modules.find((m): m is DockingPortModuleDef => m.type === 'dockingPort');
  const node = def && partDef!.attachNodes.find((n) => n.id === def.node);
  if (!part || !def || !node) return null;
  const at = v3.add(part.localPos, quat.rotate(part.localRot, v3.fromTuple(node.pos)));
  return { def, face: v3.add(v.rRoot, quat.rotate(v.q, at)), axis: v3.normalize(quat.rotate(v.q, quat.rotate(part.localRot, v3.fromTuple(node.dir)))) };
}

/** The eye stands this far ahead of the face, m, and closer when the other port is: nothing of either port is in the way. */
const AHEAD = 0.3;
const FOV = 50 * DEG;
const FOV_RANGE: readonly [number, number] = [15 * DEG, 70 * DEG];

export function createPortRig(o: { defs: DefLibrary }): FlightCameraRig {
  let fovY = FOV;
  const seen = (s: SimSnapshot): { v: VesselSnapshot; pose: PortPose } | null => {
    const v = activeVesselOf(s);
    const pose = v && s.readouts.docking?.phase !== 'hard' ? portPose(o.defs, v, v.helm.controlPart) : null;
    return v && pose ? { v, pose } : null;
  };
  return {
    mode: 'docking',
    kind: 'external',
    activate() {
      fovY = FOV;
    },
    isAvailable: (s) => seen(s) !== null,
    update(s: SimSnapshot, input: CameraInput): CameraState {
      const at = seen(s);
      if (!at) throw new Error('the view from the docking port needs a docking port to look from');
      if (input.zoom > 0 && Number.isFinite(input.zoom)) fovY = Math.min(FOV_RANGE[1], Math.max(FOV_RANGE[0], fovY * input.zoom));
      const { v, pose } = at;
      const gap = s.readouts.docking?.axial ?? Infinity;
      const back = quat.rotate(v.q, { x: 0, y: 0, z: 1 });
      // (A port on the craft's back has no "back" of its own: the nose is up then.)
      const up = Math.abs(v3.dot(back, pose.axis)) < 0.9 ? back : quat.rotate(v.q, { x: 0, y: 1, z: 0 });
      return {
        mode: 'docking',
        kind: 'external',
        positionRoot: v3.addScaled(pose.face, pose.axis, Math.max(0.02, Math.min(AHEAD, gap * 0.3))),
        qViewToRoot: lookRotation(pose.axis, up),
        fovY,
        insideVesselId: null,
        focusVesselId: v.id,
        focusBodyId: null,
        exposureCompensation: 0,
        minEv100: null,
        fillLight: 0,
      };
    },
  };
}
