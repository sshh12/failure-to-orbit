/**
 * The view from a seat (mode 'eyes'): a driver's or the one beside it, a wheel on a bridge, a crane's cab. `viewer.eye` is the eye of the station
 * and the way it looks; the player turns the head from there, and a craft that is thrown about throws it. A cabin with a layout of
 * its own has the cockpit rig.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { ViewerSnapshot } from '@/core/contracts/viewer';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import type { FlightCameraRig } from './cameraMath';
import { HeadSway, turnedHead } from './head';
import { bodyUnder, isSeated, vesselOfFrame } from './looker';

export interface StationRigOptions {
  defs: DefLibrary;
  /** Vertical field of view, rad (70 degrees; a phone held near the face wants 75). */
  fovY?: number;
}

const FOV = 70 * DEG;
const FOV_RANGE = [25 * DEG, 85 * DEG] as const;
const LOOK = { across: 150 * DEG, up: 80 * DEG };

const seated = (s: SimSnapshot): ViewerSnapshot | null => (s.viewer && isSeated(s.viewer) ? s.viewer : null);
/** Which seat it is, as far as the picture says. */
const seatOf = ({ station, frame }: ViewerSnapshot): string => JSON.stringify(station ? [station.key.craft, station.key.part, station.station] : frame);

export function createStationRig(o: StationRigOptions): FlightCameraRig {
  const wide = o.fovY ?? FOV;
  const sway = new HeadSway();
  let fovY = wide;
  let [yaw, pitch] = [0, 0];
  let place = '';
  const ahead = (): void => {
    [yaw, pitch] = [0, 0];
    sway.reset();
  };
  return {
    mode: 'eyes',
    kind: 'interior',
    about: 'viewer',
    isAvailable: (s) => seated(s) !== null,
    activate() {
      ahead();
      fovY = wide;
    },
    update(s, input, realDt) {
      const viewer = seated(s);
      if (viewer === null) throw new Error('a view from a station needs somebody in one: ask isAvailable() first');
      const now = seatOf(viewer);
      if (now !== place) ahead();
      place = now;
      yaw = clamp(yaw + input.yaw, -LOOK.across, LOOK.across);
      pitch = clamp(pitch + input.pitch, -LOOK.up, LOOK.up);
      if (input.zoom > 0 && Number.isFinite(input.zoom)) fovY = clamp(fovY * input.zoom, FOV_RANGE[0], FOV_RANGE[1]);
      const { p, q } = viewer.eyeRoot;
      const craft = vesselOfFrame(s, viewer.frame);
      const thrown = craft === null ? v3.zero() : quat.rotate(craft.q, sway.step(craft.properAccel, realDt));
      const inside = viewer.person !== null && viewer.person.zone !== null;
      return {
        mode: 'eyes',
        kind: inside ? 'interior' : 'external',
        positionRoot: v3.add(p, thrown),
        qViewToRoot: quat.normalize(quat.mul(q, turnedHead(yaw, pitch))),
        fovY,
        insideVesselId: inside ? (craft?.id ?? null) : null,
        focusVesselId: craft?.id ?? null,
        focusBodyId: craft?.bodyId ?? bodyUnder(s, (id) => o.defs.bodies[id]?.radius ?? 0, p),
        exposureCompensation: 0,
        minEv100: null,
        fillLight: 0,
      };
    },
  };
}
