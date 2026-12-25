/** What a module may ask of a step beyond a push: a brake on the turning, water that moves along, and ground to stand on. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { ModuleDefBase } from '@/core/contracts/modules';
import { v3, type Vec3 } from '@/core/math/vec3';
import { registerKinds } from '@/sim/modules';
import type { ModuleKind } from '@/sim/modules/kind';
import { newProbe, partPoint } from '@/sim/vessel/geometry';
import type { Probe } from '@/sim/vessel/structure';
import { stepVessel, type Vessel } from '@/sim/vessel';
import { controls, DT, loadLibrary, makeEnv, placeUpright, run, type FakeEnvOptions } from '../sim-vessel/helpers';
import { craft } from './craft';

interface TailDef extends ModuleDefBase {
  type: 'tail';
  /** N m s. */
  brake: number;
  twist: number;
}
interface RaftDef extends ModuleDefBase {
  type: 'raft';
  water: [number, number, number];
  turning: number;
  lift: number;
  torque: number;
  /** N/m towards `level`, m along x. */
  spring: number;
  level: number;
}
interface StrutDef extends ModuleDefBase {
  type: 'strut';
  foot: [number, number, number];
  spring: number;
  damper: number;
}
const bare = (type: string) => ({ type, create: () => ({ type }), fields: () => [] });

const tail: ModuleKind<TailDef, { type: string }> = {
  ...bare('tail'),
  phases: ['medium'],
  forces(_c, def, _s, _phase, out) {
    out.torque({ x: def.twist, y: 0, z: 0 });
    out.damping({ x: def.brake, y: def.brake, z: def.brake });
  },
};
const raft: ModuleKind<RaftDef, { type: string }> = {
  ...bare('raft'),
  added: (def) => ({ linear: { x: def.water[0], y: def.water[1], z: def.water[2] }, angular: { x: 0, y: 0, z: def.turning } }),
  phases: ['medium'],
  forces({ vessel }, def, _s, _phase, out) {
    out.force(vessel.mp.com, { x: def.lift + def.spring * (def.level - vessel.r.x), y: 0, z: 0 });
    out.torque({ x: 0, y: 0, z: def.torque });
  },
};
const strut: ModuleKind<StrutDef, { type: string }, Probe> = {
  ...bare('strut'),
  fit(_s, { p, part, def }) {
    return newProbe(part, partPoint(p, def.foot), 0.1, NaN, NaN, NaN, 5, 5);
  },
  feet: (probe, visit) => visit(probe, -1),
  phases: ['contact'],
  forces({ body, env, fit, vessel }, def, _s, _phase, out) {
    const { m, rx, ry, rz, vx, vy, vz, wx, wy, wz } = body!;
    const l = v3.sub(fit, vessel.mp.com);
    const turn = (a: Vec3): Vec3 => ({ x: m[0]! * a.x + m[1]! * a.y + m[2]! * a.z, y: m[3]! * a.x + m[4]! * a.y + m[5]! * a.z, z: m[6]! * a.x + m[7]! * a.y + m[8]! * a.z });
    const at = v3.add({ x: rx, y: ry, z: rz }, turn(l));
    const up = v3.normalize(at);
    const depth = env.radius + env.terrainHeight(up) - v3.len(at);
    if (depth <= 0) return;
    const sinking = -v3.dot(v3.add({ x: vx, y: vy, z: vz }, turn(v3.cross({ x: wx, y: wy, z: wz }, l))), up);
    const push = Math.max(0, def.spring * depth + def.damper * sinking);
    out.force(fit, { x: push * (m[0]! * up.x + m[3]! * up.y + m[6]! * up.z), y: push * (m[1]! * up.x + m[4]! * up.y + m[7]! * up.z), z: push * (m[2]! * up.x + m[5]! * up.y + m[8]! * up.z) });
  },
};
registerKinds([tail, raft, strut]);

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

/** Far from everything: no weight, no air. */
const nowhere = { mu: 1e-6 } satisfies FakeEnvOptions;
function float(v: Vessel, seconds: number): Vessel {
  const env = makeEnv(nowhere);
  for (let k = 0; k < Math.round(seconds / DT); k++) stepVessel(v, env, controls({}), DT);
  return v;
}

describe('a brake on the turning', () => {
  it('stops a five kilogram craft from spinning, however hard it is', () => {
    const small = { mass: 5, inertia: [0.1, 0.12, 0.2] as [number, number, number] };
    for (const brake of [1, 40, 4000, 1e6]) {
      const v = craft(defs, { ...small, modules: [{ type: 'tail', brake, twist: 0 } as TailDef] });
      v.r = v3.new(7e6, 0, 0);
      v.w = v3.new(3, -2, 1);
      let last = v3.len(v.w);
      for (let k = 0; k < 120; k++) {
        float(v, DT);
        const now = v3.len(v.w);
        expect(now, `brake ${brake}, step ${k}`).toBeLessThanOrEqual(last);
        last = now;
      }
      expect(last).toBeLessThan(0.01);
    }
  });

  it('lets a steady twist turn it at the rate where the two are even', () => {
    const v = craft(defs, { mass: 5, inertia: [0.1, 0.12, 0.2], modules: [{ type: 'tail', brake: 4000, twist: 2000 } as TailDef] });
    v.r = v3.new(7e6, 0, 0);
    float(v, 1);
    expect(v.w.x).toBeCloseTo(0.5, 6);
  });
});

describe('water that moves with a hull', () => {
  const hull = { mass: 1000, inertia: [900, 900, 900] as [number, number, number] };
  const afloat = (o: Partial<RaftDef>): Vessel => {
    const v = craft(defs, { ...hull, modules: [{ type: 'raft', water: [1090, 0, 0], turning: 600, lift: 0, torque: 0, spring: 0, level: 0, ...o } as RaftDef] });
    v.r = v3.new(7e6, 0, 0);
    return v;
  };

  it('is pushed along: the hull answers as if it weighed more', () => {
    const v = float(afloat({ lift: 2090 }), 2);
    expect(v.v.x).toBeCloseTo(2, 6);
    const turned = float(afloat({ torque: 150 }), 2);
    expect(turned.w.z).toBeCloseTo(0.2, 6);
  });

  it('does not throw a hull about that bobs, though it outweighs her', () => {
    // Two seconds for a swing of ship and water together.
    const v = afloat({ spring: 2090 * Math.PI ** 2, level: 7e6 });
    v.r.x += 1;
    let most = 0;
    const xs: number[] = [];
    for (let k = 0; k < 120 * 20; k++) {
      float(v, DT);
      most = Math.max(most, Math.abs(v.r.x - 7e6));
      xs.push(v.r.x - 7e6);
    }
    // (A spring held over each step feeds the swing a little: a real hull's damping takes hundreds of times that.)
    expect(most).toBeLessThan(1.6);
    let ups = 0;
    for (let k = 1; k < xs.length; k++) if (xs[k - 1]! < 0 && xs[k]! >= 0) ups++;
    expect(ups).toBe(10);
  });
});

describe('a module that stands on the ground', () => {
  it('carries its craft down gently, and the craft falls asleep on it', () => {
    const legs = [[1, -1, 1], [1, -1, -1], [-1, -1, 1], [-1, -1, -1]].map((foot) => ({ type: 'strut', foot, spring: 4e4, damper: 6e3 }) as StrutDef);
    const v = craft(defs, { mass: 900, inertia: [900, 900, 900], modules: legs });
    const env = makeEnv();
    placeUpright(v, env, 2.5);
    const { events } = run(v, env, 20, controls({}));
    expect(events.filter((e) => e.type === 'partDestroyed')).toEqual([]);
    expect(v.surface).toBe('landed');
    expect(v.hold?.kind).toBe('asleep');
    // Its weight on four springs: 55 mm each.
    expect(v3.len(v.r) - env.radius).toBeCloseTo(1 - (900 * 9.82) / 16e4, 2);
  });
});
