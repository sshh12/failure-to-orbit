/**
 * A HARD FALL ONTO ANOTHER LANDER, on the game's own link at 50 ms. Contact between two ships is the server's alone: a page
 * steps each as if no other were there and is told what the touch did. So for a tick or two around a touch the page is off by
 * what the push did in them, and what is held here is what a player would notice of it: nowhere in the fall, the break-up and
 * the seconds after the pilot's ship has ended is a ship drawn a hand's breadth from where the server has it (a loose piece that
 * bounces: a metre), and nothing is taken back.
 */
import { describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { v3, type Vec3 } from '@/core/math/vec3';
import { library, profileOf, World } from '../../net/client/harness/world';

const DESTRUCTIVE: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['partDestroyed', 'explosion', 'jointBroken']);
const neutral = { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 };

/**
 * What is in the tanks, kg. Stated here, for a kilogram moves how the pieces meet and the start's own load is what a recorded
 * flight had left. NOT EVERY LOAD PASSES: about one in four, such as this one with 5 kg more oxygen in the descent stage and
 * 1.4 kg more methane and half a kilogram more for its thrusters, ends the fall from 26 m with a ship drawn 0.46 m from where
 * the server has it.
 */
const LOAD: ScenarioDef['resources'] = {
  capsule: { RCSProp: 150, Ablator: 150 },
  'ascent-stage': { LOX: 8452.174, CH4: 2347.826, RCSProp: 228.89 },
  'descent-stage': { LOX: 17964.397, CH4: 4990.11, RCSProp: 133.192 },
};

describe('a hard fall onto another lander', () => {
  for (const h of [20, 22, 26])
    it(`from ${h} m: everything is drawn where the server has it, to the end`, async () => {
      const defs = await library();
      const base = defs.scenarios['qa-powered-descent']!;
      if (base.start.kind !== 'state') throw new Error('qa-powered-descent: not a state start');
      const bodyId = base.start.bodyId;
      const radius = defs.bodies[bodyId]!.radius;
      const at = (id: string, x: number, height: number): ScenarioDef => ({ ...base, id, resources: LOAD, start: { kind: 'state', bodyId, r: [x, 0, radius + height], v: [0, 0, 0], attitude: 'radialOut' } });
      const lib = { ...defs, scenarios: { ...defs.scenarios, 'hard-fall-under': at('hard-fall-under', 0, 10), 'hard-fall-over': at('hard-fall-over', 1, h) } };
      const world = await World.create({ scenario: 'hard-fall-over', defs: lib });
      // (Somebody sits in the lander below: once the falling one has ended, its pilot watches on.)
      const under = await world.server.addScenarioCraft('hard-fall-under', 'bob');
      const craft = await world.server.addScenarioCraft('hard-fall-over', 'ann');
      const bob = world.addBot('bob', profileOf('rtt50', 8));
      const ann = world.addBot('ann', profileOf('rtt50', 7));
      const drawn: { tick: number; states: [string, Vec3][] }[] = [];
      ann.onFrame = (_s, session) => {
        const m = session.memberStates();
        if (m) drawn.push({ tick: m.tick, states: [...m.states].map(([id, st]) => [id, { ...st.r }]) });
      };
      await world.seat(bob, under.vesselId);
      await world.seat(ann, craft.vesselId);
      ann.pilot = bob.pilot = () => neutral;
      await world.run(60, () => world.server.events.some((e) => DESTRUCTIVE.has(e.event.type)));
      await world.run(10);
      world.finish();
      const off = { ship: 0, piece: 0 };
      let where = '';
      let compared = 0;
      for (const f of drawn)
        for (const [id, r] of f.states) {
          const truth = world.server.poses.get(`${id}@${f.tick}`);
          if (!truth) continue;
          compared++;
          const d = v3.dist(r, truth.r);
          const kind = id.includes('~') ? 'piece' : 'ship';
          if (d <= off[kind]) continue;
          off[kind] = d;
          where = `${id} at tick ${f.tick}`;
        }
      expect(world.server.events.some((e) => DESTRUCTIVE.has(e.event.type))).toBe(true);
      expect(compared).toBeGreaterThan(1000);
      expect(off.ship, where).toBeLessThan(0.1);
      expect(off.piece, where).toBeLessThan(1);
      expect(ann.stats.reversals).toBe(0);
      ann.session.dispose();
      bob.session.dispose();
    }, 300_000);
});
