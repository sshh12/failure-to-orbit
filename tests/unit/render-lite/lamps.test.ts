import { describe, expect, it } from 'vitest';
import type { CameraState, FrameContext } from '@/core/contracts/render';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat, v3, type Vec3 } from '@/core/math';
import { LiteLamps } from '@/render/lite/craft/lamps';
import { lampStrips } from '@/render/terrain/lampRows';
import { bodyStrips, type Strip } from '@/terrain/earthworks';

const defs = await loadDefs(fsDefSource('data/defs'));
const body = Object.values(defs.bodies).find((b) => b.terrain && lampStrips(bodyStrips(b, Object.values(defs.sites))).some((s) => s.def.lights!.ends))!;
/** A runway: a strip with rows of lamps at its ends. */
const runway: Strip = lampStrips(bodyStrips(body, Object.values(defs.sites))).find((s) => s.def.lights!.ends)!;
const [up, east, north] = [runway.frame.origin, runway.frame.east, runway.frame.north];
const [ax, ay, bx, by] = [runway.segs[0]!, runway.segs[1]!, runway.segs[2]!, runway.segs[3]!];
const along = v3.normalize(v3.add(v3.scale(east, bx - ax), v3.scale(north, by - ay)));
const middle = v3.scale(v3.normalize(v3.addScaled(v3.addScaled(v3.scale(up, body.radius), east, (ax + bx) / 2), north, (ay + by) / 2)), body.radius);

interface Glow {
  at: Vec3;
  colour: number[];
}
/** What an eye `back` metres before the runway's middle and 60 m up sees of its lamps, looking along it or away from it. */
function seen(options: { back: number; away?: boolean; sun: Vec3; known?: boolean }): Glow[] {
  const eye = v3.addScaled(v3.addScaled(middle, along, -options.back), up, 60);
  const forward = v3.scale(along, options.away ? -1 : 1);
  const right = v3.normalize(v3.cross(forward, up));
  const camera = { qViewToRoot: quat.fromBasis(right, v3.cross(right, forward), v3.scale(forward, -1)), fovY: 0.9, positionRoot: eye } as CameraState;
  const pose = { id: body.id, centerRelCam: v3.scale(eye, -1), qFixedToRoot: quat.identity(), cameraFixed: eye, cameraAltitude: 60, sunDir: options.sun };
  const frame = { camera, bodies: [pose], renderSize: [1400, 640], exposure: 1 } as unknown as FrameContext;
  const out: Glow[] = [];
  new LiteLamps(defs, () => (options.known === false ? null : 0)).draw(frame, (r) => void out.push({ at: v3.add(eye, { x: r[0]!, y: r[1]!, z: r[2]! }), colour: [r[4]!, r[5]!, r[6]!] }));
  return out;
}
const night = v3.scale(up, -1);
const place = (g: Glow): { along: number; across: number } => ({ along: v3.dot(v3.sub(g.at, middle), along), across: v3.dot(v3.sub(g.at, middle), v3.cross(along, up)) });

describe('the lamps of a runway in the lite renderer', () => {
  it('lead a pilot in at night: two rows, green at the near end and red at the far one', () => {
    const half = Math.hypot(bx - ax, by - ay) / 2;
    const lamps = seen({ back: half + 1500, sun: night }).map((g) => ({ ...g, ...place(g) })).filter((g) => Math.abs(g.across) < runway.half + 5 && Math.abs(g.along) < half + 60);
    for (const side of [-1, 1]) expect(lamps.filter((l) => side * l.across > runway.half).length).toBeGreaterThan(20);
    const ends = lamps.filter((l) => Math.abs(l.across) < runway.half - 1);
    const colours = (from: number): boolean[] => ends.filter((l) => Math.sign(l.along) === from).map((l) => l.colour[1]! > l.colour[0]!);
    expect(new Set(colours(-1))).toEqual(new Set([true]));
    expect(new Set(colours(1))).toEqual(new Set([false]));
  });

  it('are out by day, and wait for the ground they stand on', () => {
    expect(seen({ back: 3000, sun: up })).toEqual([]);
    expect(seen({ back: 3000, sun: night, known: false })).toEqual([]);
  });

  it('do not shine through the back of the eye', () => {
    expect(seen({ back: 3000, away: true, sun: night }).filter((g) => Math.abs(place(g).along) < 1000)).toEqual([]);
  });
});
