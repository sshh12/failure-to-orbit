/** What the hands at a wheel or a stick do to the craft they are in, from the profile of the station to the machine. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { HullModuleDef, RudderModuleDef, ScrewModuleDef } from '@/core/contracts/machines';
import type { ModuleDef } from '@/core/contracts/modules';
import { boundInput, channelRef } from '@/core/controls/bind';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { DEG, G0 } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import type { HullForce } from '@/sim/hull/axes';
import { buildHull } from '@/sim/hull/build';
import { rudderForces, screwForces, turnRudder, turnScrew, type HullMotion, type ScrewRace } from '@/sim/hull/forces';
import { assembleVessel } from '@/sim/vessel';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

interface Craft {
  id: string;
  parts: PartDef[];
  profiles: string[];
}
/** Every craft somebody steers from a place of its own form. */
const steered = (): Craft[] =>
  Object.values(defs.vehicles).flatMap((v) => {
    const parts = v.parts.map((p) => defs.parts[p.def]!);
    const stations = parts.flatMap((p) => p.form?.stations ?? []);
    return stations.some((s) => s.helm) ? [{ id: v.id, parts, profiles: [...new Set(stations.flatMap((s) => s.profile ?? []))] }] : [];
  });
const nameOf = (m: ModuleDef): string => m.id ?? m.type;
/** What an input of a module gets while the hands hold these channels and leave the rest alone. */
const inputOf = (m: ModuleDef, input: string, held: Readonly<Record<string, number>>): number => {
  const b = m.bind?.[input];
  return b === undefined ? 0 : boundInput(b, held[b.channel] ?? 0);
};

describe('whoever takes the wheel or the stick', () => {
  it('has a lever for everything that listens to one', () => {
    expect(steered().map((c) => c.id)).toEqual(expect.arrayContaining(['fleet-carrier', 'harbour-tug', 'rescue-boat', 'carrier-jet', 'utility-plane', 'pickup', 'jeep']));
    const deaf = steered().flatMap(({ id, parts, profiles }) =>
      parts.flatMap((p) =>
        p.modules.flatMap((m) =>
          Object.entries(m.bind ?? {})
            .filter(([, b]) => !profiles.some((name) => channelRef(defs.controls![name]!, b.channel) !== null))
            .map(([input, b]) => `${id}: ${nameOf(m)}.${input} waits for "${b.channel}"`),
        ),
      ),
    );
    expect(deaf).toEqual([]);
  });

  it('finds no door, lift or lamp aboard that nobody can work, and none with two masters', () => {
    const odd = steered().flatMap(({ id, parts }) =>
      parts.flatMap((p) => {
        const worked = new Set((p.form?.uses ?? []).flatMap((u) => (u.set ?? []).map((s) => s.joint)));
        return p.modules.flatMap((m) => {
          if (m.type !== 'drive' && m.type !== 'light') return [];
          const hands = Number(m.bind !== undefined) + Number(m.type === 'drive' && worked.has(m.joint));
          return hands === 1 ? [] : [`${id}: ${nameOf(m)} has ${hands}`];
        });
      }),
    );
    expect(odd).toEqual([]);
  });

  it('holds a wheel that something aboard turns', () => {
    const idle = steered().flatMap(({ id, parts }) =>
      parts.flatMap((p) => {
        const { joints = [], stations = [] } = p.form ?? {};
        const names = new Set(p.modules.flatMap((m) => [nameOf(m), ...(m.type === 'wheels' ? m.wheels.map((w) => w.id) : [])]));
        return stations.flatMap((s) => {
          const held = joints.find((j) => j.id === s.handsOn);
          return held === undefined || names.has(held.channel.split('.')[0]!) ? [] : [`${id}: "${held.id}" follows "${held.channel}"`];
        });
      }),
    );
    expect(idle).toEqual([]);
  });
});

/** What her screws and rudders do to a ship that lies still, once they have done what the hands ask: ahead, and turning to starboard. */
function helmed(id: string, held: Readonly<Record<string, number>>): { ahead: number; starboard: number } {
  const { mp, parts } = assembleVessel(defs, id);
  const modules = parts.flatMap((p) => p.def.modules);
  const hull = buildHull(modules.find((m): m is HullModuleDef => m.type === 'hull')!, { mass: mp.mass, inertia: v3.new(mp.i[0], mp.i[1], mp.i[2]) }, { density: 1025, gravity: G0 });
  const at: HullMotion = { up: v3.unitZ(), gravity: G0, height: hull.massHeight, v: v3.zero(), w: v3.zero(), waterline: v3.new(0, 0, -hull.massHeight) };
  const from = (p: readonly number[]) => v3.new(p[0]!, p[1]!, p[2]! - hull.massHeight);
  const out: HullForce = { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0 };
  const races = new Map<string, ScrewRace>();
  for (const m of modules.filter((x): x is ScrewModuleDef => x.type === 'screw')) {
    const race = { into: 0, behind: 0 };
    races.set(m.id!, race);
    screwForces(m, hull.water, at, from(m.at), turnScrew(m, 0, inputOf(m, 'throttle', held), 1000), inputOf(m, 'steer', held) * (m.steer?.maxDeg ?? 0) * DEG, out, race);
  }
  for (const m of modules.filter((x): x is RudderModuleDef => x.type === 'rudder'))
    rudderForces(m, hull, at, from(m.at), turnRudder(m, 0, inputOf(m, 'steer', held) * m.maxDeg * DEG, 1000), races.get(m.screw!) ?? null, out);
  return { ahead: out.fy, starboard: -out.tz };
}

describe('at the wheel of a ship', () => {
  it.each(['fleet-carrier', 'harbour-tug', 'rescue-boat'])('the engine orders move a %s and the wheel turns her the way it is turned', (id) => {
    const straight = helmed(id, { bells: 1, rudder: 0 });
    expect(straight.ahead).toBeGreaterThan(0);
    expect(Math.abs(straight.starboard)).toBeLessThan(0.01 * straight.ahead);
    expect(helmed(id, { bells: -1, rudder: 0 }).ahead).toBeLessThan(0);
    expect(helmed(id, { bells: 1, rudder: 1 }).starboard).toBeGreaterThan(straight.ahead);
    expect(helmed(id, { bells: 1, rudder: -1 }).starboard).toBeLessThan(-straight.ahead);
    expect(helmed(id, { bells: 0, rudder: 0 }).ahead).toBeCloseTo(0);
  });
});
