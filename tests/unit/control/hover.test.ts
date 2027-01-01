/** By speed: a lander set down on the ground by a thumb, and a ferry brought to a port with nothing but the stick. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { portFrame } from '@/sim/contact/capture';
import { type AppliedOp, decodeIsland, type Island } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { said, type Say } from '../../support/said';
import { tellStations } from '../../support/stations';
import { dockScene, middle } from '../docking/dockScenes';
import { floatingHull, heldHull, overDeck, yardSetup } from '../docking/stacks';
import { random } from '../settlement/kit';
import { controls, loadLibrary, islandAt, PILOT, replicaAgrees, setup, type Setup, stepBoth } from '../sim-island/helpers';
import { lander, seen, siteOn, type Site } from '../sim-island/town';

let s: Setup;
let site: Site;
let seq = 0;
beforeAll(async () => {
  s = setup(await loadLibrary());
  site = siteOn(s, 'moon');
});

const VELOCITY = 2;
const give = (island: Island, i: Say): ReturnType<Island['applyInput']> => island.applyInput(said({ ...i, tick: island.tick, accountId: PILOT, seq: ++seq }));
const stick = (island: Island, id: string, c: Parameters<typeof controls>[0]): void => expect(give(island, { kind: 'controls', vesselId: id, controls: controls(c), sasHold: null }).accepted).toBe(true);
/** The button for how much the law does. */
function level(island: Island, value: number): ReturnType<Island['applyInput']> {
  const action = island.seatOf(PILOT)!.profile!.actions.findIndex((a) => a.does === 'assist');
  return give(island, { kind: 'act', station: 1, action, arg: { kind: 'number', value } });
}

describe('a lander by thumb', () => {
  /** Over the ground at the site: where it is, and how it moves; east, north, up. */
  const flying = (height: number, v: Vec3, x = 0, y = 0, of: Setup = s): { island: Island; ship: Vessel; at: () => { p: Vec3; v: Vec3; tilt: number } } => {
    const island = islandAt(of, site.body);
    const ship = lander(of, site, x, y, height, v);
    island.add(ship, { pilot: PILOT, attended: true });
    const base = seen(s, site, island, ship).z - height;
    const at = (): { p: Vec3; v: Vec3; tilt: number } => {
      const turn = quat.mul(s.system.orientation(site.body, island.ut), site.q);
      const p = seen(s, site, island, ship);
      return { p: { x: p.x, y: p.y, z: p.z - base }, v: quat.rotateInv(turn, v3.sub(ship.v, v3.cross(s.system.spin(site.body), ship.r))), tilt: v3.angle(quat.rotateInv(turn, quat.rotate(ship.q, v3.unitY())), v3.unitZ()) };
    };
    return { island, ship, at };
  };
  const run = (island: Island, seconds: number, each?: (tick: number) => void): void => {
    for (let k = 0; k < seconds * 120; k++) {
      each?.(k);
      island.step();
    }
  };

  it('let go, it stops and stands over one place; the stick gives speed over the ground, the lever up and down', () => {
    const { island, ship, at } = flying(100, v3.new(4, 0, -2));
    stick(island, ship.id, { throttle: 0.5 });
    expect(level(island, VELOCITY)).toMatchObject({ outcome: { ok: true } });
    run(island, 25);
    expect(v3.len(at().v)).toBeLessThan(0.1);
    const place = at().p;
    run(island, 60);
    expect(v3.dist(at().p, place)).toBeLessThan(1);
    expect(v3.len(at().v)).toBeLessThan(0.05);
    stick(island, ship.id, { throttle: 0.5, pitch: 1 });
    run(island, 20);
    const across = at().v;
    expect(Math.hypot(across.x, across.y)).toBeCloseTo(5, 0);
    expect(Math.abs(at().p.z - place.z)).toBeLessThan(2);
    expect(at().tilt).toBeLessThan(0.55);
    stick(island, ship.id, { throttle: 1 });
    run(island, 12);
    expect(at().v.z).toBeCloseTo(3, 0);
    expect(Math.hypot(at().v.x, at().v.y)).toBeLessThan(0.3);
  });

  it('a thumb that sees everything a fifth of a second late sets it down softly in nine of ten', () => {
    const landings = Array.from({ length: 10 }, (_, k) => {
      const dice = random(100 + k);
      const spread = (x: number): number => (2 * dice() - 1) * x;
      const { island, ship, at } = flying(150 + spread(50), v3.new(spread(8), spread(8), -4 + spread(4)), spread(40), spread(40));
      const heading = (): { ahead: Vec3; right: Vec3 } => {
        const turn = quat.mul(s.system.orientation(site.body, island.ut), site.q);
        const z = quat.rotateInv(turn, quat.rotate(ship.q, v3.unitZ()));
        const ahead = v3.normalize({ x: z.x, y: z.y, z: 0 });
        return { ahead, right: v3.cross(v3.unitZ(), ahead) };
      };
      stick(island, ship.id, { throttle: 0.5 });
      expect(level(island, VELOCITY)).toMatchObject({ outcome: { ok: true } });
      // (22 t. Under 12.3 t its engine lifts it at the least it burns, and by speed it is refused.)
      expect(ship.mp.mass).toBeGreaterThan(12_500);
      const seenThen: ReturnType<typeof at>[] = [];
      let down: ReturnType<typeof at> | null = null;
      let last = at();
      for (let t = 0; t < 240 * 120 && ship.surface !== 'landed' && down === null; t++) {
        if (t % 12 === 0) {
          seenThen.push(at());
          // (Ten looks a second, of what was two looks ago.)
          const eye = seenThen[seenThen.length - 3] ?? seenThen[0]!;
          const off = v3.new(-eye.p.x, -eye.p.y, 0);
          const far = Math.hypot(off.x, off.y);
          const { ahead, right } = heading();
          // A thumb pushes the way to go, about as hard as it is far, and never quite straight.
          const push = far < 3 ? 0 : Math.min(1, far / 25) * (0.85 + 0.3 * dice());
          const askew = quat.rotate(quat.fromAxisAngle(v3.unitZ(), spread(0.35)), far > 0 ? v3.scale(off, 1 / far) : off);
          const lever = far > 15 && eye.p.z < 30 ? 0.5 : eye.p.z > 60 ? 0 : 0.2 + spread(0.1);
          stick(island, ship.id, { throttle: lever, pitch: push * v3.dot(askew, ahead), yaw: push * v3.dot(askew, right) });
        }
        last = at();
        island.step();
        if (island.members.length === 0) down = { ...last, v: v3.new(99, 0, -99) };
        else if (ship.contact.anyContact) down = last;
      }
      return { sink: -(down ?? last).v.z, slip: Math.hypot((down ?? last).v.x, (down ?? last).v.y), off: Math.hypot(last.p.x, last.p.y), down: down !== null };
    });
    expect(landings.filter((l) => l.down && l.sink < 1 && l.slip < 0.5).length).toBeGreaterThanOrEqual(9);
  });

  it('down, it stops its engine and stays down until the lever is raised', () => {
    const { island, ship, at } = flying(6, v3.new(0, 0, -0.5));
    stick(island, ship.id, { throttle: 0.1 });
    level(island, VELOCITY);
    run(island, 40);
    expect(ship.contact.anyContact).toBe(true);
    expect(ship.throttle).toBe(0);
    stick(island, ship.id, { throttle: 0.5 });
    run(island, 5);
    expect(ship.throttle).toBe(0);
    const { z } = at().p;
    stick(island, ship.id, { throttle: 0.9 });
    run(island, 10);
    expect(at().p.z).toBeGreaterThan(z + 5);
  });

  it('is refused by speed when its engine lifts it at the least it can burn, and stays held as it was', () => {
    const defs = structuredClone(s.defs);
    for (const part of Object.values(defs.parts)) for (const m of part.modules) if (m.type === 'engine' && m.throttleable) m.minThrottle = 0.9;
    const { island, ship } = flying(100, v3.zero(), 0, 0, setup(defs));
    stick(island, ship.id, { throttle: 0 });
    run(island, 0.1);
    const before = island.seatOf(PILOT)!.station!.level;
    const no = level(island, VELOCITY);
    expect(no.outcome?.reason ?? no.reason).toMatch(/^Too light for its engine: \d\.\d of its weight at least$/);
    expect(island.seatOf(PILOT)!.station!.level).toBe(before);
    run(island, 2);
    expect(ship.throttle).toBe(0);
  });

  it('asked for high up, such a craft is held as before when it comes near the ground, and the station says so', () => {
    const defs = structuredClone(s.defs);
    for (const part of Object.values(defs.parts)) for (const m of part.modules) if (m.type === 'engine' && m.throttleable) m.minThrottle = 0.9;
    const { island, ship } = flying(600, v3.new(0, 0, -20), 0, 0, setup(defs));
    stick(island, ship.id, { throttle: 0 });
    run(island, 0.1);
    expect(level(island, VELOCITY)).toMatchObject({ outcome: { ok: true } });
    run(island, 1);
    expect(island.seatOf(PILOT)!.station!.level).toBe('velocity');
    run(island, 8);
    expect(island.seatOf(PILOT)!.station!.level).toBe('hold');
    expect(ship.throttle).toBe(0);
    expect(level(island, VELOCITY).outcome?.reason).toMatch(/^Too light for its engine/);
  });

  it('a page that is told of the station flies it as the server does', () => {
    const { island, ship } = flying(100, v3.new(4, 0, -2));
    stick(island, ship.id, { throttle: 0.5 });
    level(island, VELOCITY);
    run(island, 15);
    const page = decodeIsland(s.deps, island.encode(), { mode: 'predict' });
    tellStations(s.defs, island, page, ship.id);
    run(island, 5);
    run(page, 5);
    const there = page.member(ship.id)!.vessel;
    expect(v3.dist(there.r, ship.r)).toBeLessThan(0.01);
    expect(v3.angle(quat.rotate(there.q, v3.unitY()), quat.rotate(ship.q, v3.unitY()))).toBeLessThan(0.001);
  });
});

describe('a lander by thumb over a ship', () => {
  // (Enough of an engine to hover on Earth, where the sea is.)
  const strong = (defs: DefLibrary): DefLibrary => {
    const out = structuredClone(defs);
    for (const part of Object.values(out.parts)) for (const m of part.modules) if (m.type === 'engine' && m.throttleable) m.thrustVac *= 9;
    return out;
  };
  it.each([
    ['held on the ground', 'moon', (d: Setup) => heldHull(d, 'moon')],
    ['afloat in the swell', 'earth', (d: Setup) => floatingHull(d, 20)],
  ] as const)('comes down softly on a deck %s, stops its engine there and sleeps, on its page as on the server', (_what, body, ship) => {
    const d = yardSetup(body === 'earth' ? strong(s.defs) : s.defs);
    const island = ship(d);
    const v = overDeck(d, island, 12, 3);
    island.add(v, { pilot: PILOT, attended: true });
    stick(island, v.id, { throttle: 0 });
    expect(level(island, VELOCITY)).toMatchObject({ outcome: { ok: true } });
    island.recordOps = true;
    const page = decodeIsland(d.deps, island.encode(), { mode: 'predict' });
    tellStations(d.defs, island, page, v.id);
    const pending: AppliedOp[] = [];
    let met = NaN;
    let shut = NaN;
    for (let k = 0; k < 40 * 120; k++) {
      for (const e of stepBoth(island, page, pending).server.events) if (e.type === 'touchdown') met = e.speed;
      if (k % 4 === 3) expect(replicaAgrees(island, page), `+${k}`).toBeNull();
      if (Number.isNaN(shut) && v.contact.anyContact && v.throttle === 0) shut = k / 120;
    }
    // (By the deck's height: by that of the ground or the sea below it, it would go on at 3 m/s. The swell lifts the deck toward it.)
    expect(met).toBeLessThan(1.5);
    expect(shut).toBeLessThan(20);
    expect(v.hold).toMatchObject({ kind: 'asleep' });
  });
});

describe('a ferry by thumb', () => {
  const out = (gap: number, lateral: number, type: 'c' | 'h' = 'c') => {
    const sc = dockScene(s, type, (pa, pb) => ({ ...middle(pa, pb), gap, lateral, closing: 0 }));
    give(sc.island, { kind: 'seat', vesselId: sc.b.id, aboard: true });
    expect(give(sc.island, { kind: 'command', vesselId: sc.b.id, command: { kind: 'rcs', on: true } }).outcome?.ok).toBe(true);
    const action = sc.island.seatOf(PILOT)!.profile!.actions.findIndex((a) => a.id === 'near');
    const port = sc.a.parts[sc.pa.part]!;
    const key = { craft: sc.a.crafts[port.craft]!.craftId, part: port.instanceId };
    expect(give(sc.island, { kind: 'act', station: 1, action, arg: { kind: 'part', key } }).outcome?.ok).toBe(true);
    expect(level(sc.island, VELOCITY).outcome?.ok).toBe(true);
    /** The way from port to port, in the axes of whoever sits in the ferry. */
    const way = (): Vec3 => {
      const face = (v: Vessel, p: typeof sc.pa): Vec3 => v3.add(v.r, quat.rotate(v.q, portFrame(v.parts[p.part]!, p.def).pos));
      return quat.rotateInv(sc.b.q, v3.sub(face(sc.a, sc.pa), face(sc.b, sc.pb)));
    };
    return { ...sc, way };
  };

  it.each([['small', 'c'], ['large', 'h']] as const)('docks from 50 m at a %s port with the stick alone, seen a fifth of a second late', (_size, type) => {
    const { island, b, way } = out(50, 4, type);
    const looks: Vec3[] = [];
    const quickest = { v: 0 };
    let last = way();
    for (let t = 0; t < 300 * 120 && island.members.length > 1; t++) {
      if (t % 12 === 0) {
        looks.push(way());
        const to = looks[looks.length - 3] ?? looks[0]!;
        const aside = Math.hypot(to.x, to.z);
        const nudge = (x: number): number => (Math.abs(x) < 0.03 ? 0 : Math.max(-1, Math.min(1, x)));
        const push = aside > 1 ? 0.3 : aside > 0.15 && to.y < 3 ? 0 : 1;
        stick(island, b.id, { translate: { x: nudge(to.x), y: push, z: nudge(to.z) } });
        quickest.v = Math.max(quickest.v, (v3.len(last) - v3.len(way())) / 0.1);
        last = way();
      }
      island.step();
    }
    expect(island.members.length).toBe(1);
    expect(quickest.v).toBeLessThan(1.5);
  });

  it('let go, it stands still beside the port', () => {
    const { island, b, way } = out(20, 0);
    for (let t = 0; t < 10 * 120; t++) {
      if (t % 12 === 0) stick(island, b.id, { translate: { x: 0.5, y: 1, z: 0 } });
      island.step();
    }
    stick(island, b.id, {});
    for (let t = 0; t < 5 * 120; t++) island.step();
    const then = way();
    expect(then.y).toBeLessThan(18);
    for (let t = 0; t < 60 * 120; t++) island.step();
    expect(v3.dist(way(), then)).toBeLessThan(1);
  });
});
