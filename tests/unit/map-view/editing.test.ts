/** A plan as the pilot edits it on the map, in a real session: what is taken hold of, where it may go, what is typed for it. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { PointerState } from '@/core/contracts/controls';
import { WARP_LEVELS, type DefLibrary } from '@/core/contracts/defs';
import type { LocalSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import { homeBodyId, homeMoonId } from '@/core/defs/home';
import { v3 } from '@/core/math/vec3';
import { MapController } from '@/map/controller';
import { lookAtCamera } from '@/map/testing/camera';
import { flatTerrain, loadLibrary, makeSim, orbitScenario } from '../session/fixtures';

const CSS: [number, number] = [1280, 720];
let defs: DefLibrary;
let home: string;
beforeAll(async () => {
  defs = await loadLibrary();
  home = homeBodyId(defs);
});

const NOWHERE: PointerState = { x: -1, y: -1, dx: 0, dy: 0, buttons: 0, pressed: false, released: false, doubleClick: false, wheel: 0, shift: false, ctrl: false, alt: false, overUi: true };
const inOrbit = (bodyId: string, pe: number, ap: number, trueAnomalyDeg = 0): Promise<LocalSession> => makeSim(defs, orbitScenario(defs.scenarios['lunar-direct']!, 't-editing', bodyId, pe, ap, 4, { trueAnomalyDeg }), flatTerrain(defs));

/** The map over the plane of the orbit, `distance` above the body `focus`; every call of `frame` is a picture of the page. */
function mapOf(sim: LocalSession, focus: string, distance: number) {
  let ms = 1000;
  const map = new MapController(defs, { now: () => ms });
  map.setActive(true);
  let snap = sim.snapshot();
  const up = v3.normalize(snap.patches.current[0]!.conic.W);
  const camera = (s: SimSnapshot) => {
    const at = s.bodies.find((b) => b.id === focus)!.rRoot;
    return { ...lookAtCamera(v3.add(at, v3.scale(up, distance)), at, (50 * Math.PI) / 180, v3.normalize(v3.cross(up, { x: 0.3, y: 0.2, z: 0.9 }))), focusBodyId: focus };
  };
  const frame = (p: Partial<PointerState> = NOWHERE): void => {
    ms += 1000 / 60;
    map.update(snap, camera(snap), sim.commands, { ...NOWHERE, overUi: false, ...p }, CSS);
    snap = sim.snapshot();
    map.frame(snap, camera(snap), CSS);
  };
  frame();
  frame();
  const select = (id: string): void => {
    map.selectNode(id);
    frame();
    frame();
  };
  const shown = (id: string) => map.currentScene!.nodes.find((n) => n.id === id);
  const utOf = (id: string): number => snap.nodes.find((n) => n.id === id)!.ut;
  const press = (x: number, y: number): void => {
    frame({ x, y });
    frame({ x, y, pressed: true, buttons: 1 });
  };
  const click = (x: number, y: number): void => {
    press(x, y);
    frame({ x, y, released: true });
    frame({ x, y });
  };
  /** The point of the line `id` that the craft comes to at `ut`. */
  const onLine = (id: string, ut: number): { x: number; y: number } => {
    const { lines, verts } = map.currentScene!;
    const l = lines.find((q) => q.id === id)!;
    let best = l.start;
    for (let i = l.start; i < l.start + l.count; i++) if (Math.abs(verts.t[i]! - ut) < Math.abs(verts.t[best]! - ut)) best = i;
    return { x: verts.sx[best]!, y: verts.sy[best]! };
  };
  return { map, frame, select, shown, utOf, press, click, onLine, snap: () => snap };
}
const plan = (sim: LocalSession, inSeconds: number, prograde: number): string => {
  const id = sim.commands.addNode(sim.peek().simUt + inSeconds);
  sim.commands.setNode(id, { dv: { prograde } });
  return id;
};

describe('a plan edited on the map', () => {
  it('of two burns at one place of the orbit the selected one is taken hold of', async () => {
    const sim = await inOrbit(home, 300e3, 700e3, 200);
    const first = plan(sim, 1500, 1);
    const second = plan(sim, 1500 + sim.peek().patches.planned.at(-1)!.conic.period!, 100);
    const m = mapOf(sim, home, 5e7);
    const [a, b] = [m.utOf(first), m.utOf(second)];
    m.select(second);
    const { x, y } = m.shown(second)!;
    m.press(x, y);
    for (let i = 1; i <= 8; i++) m.frame({ x: x + 5 * i, y: y + 5 * i, dx: 5, dy: 5, buttons: 1 });
    m.frame({ x: x + 40, y: y + 40, released: true });
    expect(m.utOf(first)).toBe(a);
    expect(Math.abs(m.utOf(second) - b)).toBeGreaterThan(20);
  });

  it('the rest of the old orbit behind a planned burn, where the ship will not be, takes no burn', async () => {
    const sim = await inOrbit(home, 300e3, 300e3);
    plan(sim, 1200, 800);
    const m = mapOf(sim, home, 5e7);
    const now = m.snap().ut;
    const behind = m.onLine('current/0', now + 4000);
    m.click(behind.x, behind.y);
    expect(m.snap().nodes).toHaveLength(1);
    const before = m.onLine('current/0', now + 500);
    m.click(before.x, before.y);
    expect(m.snap().nodes).toHaveLength(2);
  });

  it('a burn slid to the next one stops there and can be slid back', async () => {
    const sim = await inOrbit(home, 300e3, 300e3);
    const [first, second] = [plan(sim, 1800, 1), plan(sim, 3000, 1)];
    const m = mapOf(sim, home, 5e7);
    m.select(first);
    const from = m.utOf(first);
    const { x, y } = m.shown(first)!;
    m.press(x, y);
    const to = (ahead: number): void => m.frame({ ...m.onLine('current/0', from + ahead), buttons: 1 });
    for (let ahead = 100; ahead <= 2000; ahead += 100) {
      to(ahead);
      expect(m.utOf(first)).toBeLessThanOrEqual(m.utOf(second));
    }
    for (let ahead = 1100; ahead >= 300; ahead -= 100) to(ahead);
    m.frame({ ...m.onLine('current/0', from + 300), released: true });
    expect(Math.abs(m.utOf(first) - from - 300)).toBeLessThan(60);
  });

  it('a burn slid back over the ship and forward again is where it was, not a lap later', async () => {
    const sim = await inOrbit(home, 300e3, 300e3);
    const id = plan(sim, 900, 300);
    const m = mapOf(sim, home, 3.5e7);
    m.select(id);
    const from = m.utOf(id);
    const lap = m.snap().patches.current[0]!.conic.period!;
    const { x, y } = m.shown(id)!;
    m.press(x, y);
    // (The place behind the ship is that of the lap's end.)
    const to = (ahead: number): void => m.frame({ ...m.onLine('current/0', from - 900 + (ahead < 0 ? ahead + lap : ahead)), buttons: 1 });
    for (let ahead = 850; ahead >= -200; ahead -= 50) to(ahead);
    for (let ahead = -200; ahead <= 900; ahead += 50) to(ahead);
    m.frame({ x, y, released: true });
    expect(Math.abs(m.utOf(id) - from)).toBeLessThan(60);
  });

  it('a click on the part of the orbit that the ship has behind her plans a burn for when she comes there again', async () => {
    const sim = await inOrbit(home, 300e3, 900e3);
    const lap = sim.peek().patches.current[0]!.conic.period!;
    const start = sim.peek().simUt;
    sim.commands.setWarpLevel(WARP_LEVELS.indexOf(100));
    while (sim.peek().simUt < start + 0.6 * lap) sim.advance(1 / 60);
    const m = mapOf(sim, home, 3e7);
    const now = m.snap().ut;
    const behind = m.onLine('current/0', now - 0.2 * lap);
    m.click(behind.x, behind.y);
    expect(m.snap().nodes).toHaveLength(1);
    expect(Math.abs(m.snap().nodes[0]!.ut - now - 0.8 * lap)).toBeLessThan(60);
  });

  it('a burn at the Moon slid out of her sphere onto the way there comes back to where it was', async () => {
    const sim = await makeSim(defs, 'qa-translunar', flatTerrain(defs));
    for (let i = 0; i < 5; i++) sim.step();
    const [way, pass] = sim.peek().patches.current;
    expect([way!.bodyId, pass!.bodyId]).toEqual([home, homeMoonId(defs)]);
    const id = plan(sim, 0.5 * (pass!.tStart + pass!.tEnd) - sim.peek().simUt, 20);
    const m = mapOf(sim, home, 9e8);
    m.select(id);
    const from = m.utOf(id);
    const { x, y } = m.shown(id)!;
    const edge = m.onLine('current/1', pass!.tStart);
    // Straight over the edge of the sphere, as far again as from the burn to it, and back.
    const at = (u: number): { x: number; y: number } => {
      const ut = from + u * 2 * (pass!.tStart - from);
      return m.onLine(ut < pass!.tStart ? 'current/0' : 'current/1', ut);
    };
    expect(Math.hypot(edge.x - x, edge.y - y)).toBeGreaterThan(5);
    m.press(x, y);
    for (let i = 1; i <= 30; i++) m.frame({ ...at(i / 30), buttons: 1 });
    expect(m.utOf(id)).toBeLessThan(pass!.tStart);
    for (let i = 29; i >= 0; i--) m.frame({ ...at(i / 30), buttons: 1 });
    m.frame({ x, y, released: true });
    m.frame({ x, y });
    expect(Math.hypot(m.shown(id)!.x - x, m.shown(id)!.y - y)).toBeLessThan(3);
    expect(Math.abs(m.utOf(id) - from)).toBeLessThan(1800);
  });

  it('is not moved a lap on over the burn planned next', async () => {
    const sim = await inOrbit(home, 300e3, 300e3);
    const first = plan(sim, 1200, 60);
    const m = mapOf(sim, home, 5e7);
    m.select(first);
    expect(m.map.panelState()!.canPlusOrbit).toBe(true);
    plan(sim, 3000, 60);
    m.frame();
    m.frame();
    expect(m.map.panelState()!.canPlusOrbit).toBe(false);
  });

  it('the panel says when the engine is lit, for how long, and the heights of the orbit that comes of it', async () => {
    const sim = await inOrbit(home, 300e3, 300e3);
    const ids = [plan(sim, 1200, 60), plan(sim, 3000, 60)];
    const m = mapOf(sim, home, 5e7);
    const told = ids.map((id) => {
      m.select(id);
      return m.map.panelState()!;
    });
    for (const st of told) {
      expect(st.lasts!).toBeGreaterThan(1);
      expect(Math.abs(st.timeTo - st.starts! - st.lasts! / 2)).toBeLessThan(0.1 * st.lasts!);
    }
    // The first orbit is cut short by the second burn, and is told like the one behind that, whose heights stand on the map.
    expect(Math.abs(told[0]!.after!.low - 300e3)).toBeLessThan(5e3);
    expect(Math.abs(told[0]!.after!.high - 510e3)).toBeLessThan(15e3);
    const marked = (kind: string): number => sim.peek().patches.planned.find((p) => p.afterNodeId === ids[1])!.markers.find((x) => x.kind === kind)!.altitudeAsl!;
    expect(told[1]!.after!.low).toBeCloseTo(marked('periapsis'), 0);
    expect(told[1]!.after!.high).toBeCloseTo(marked('apoapsis'), 0);
    // No heights of an orbit are told where the burn leads to none.
    sim.commands.setNode(ids[0]!, { dv: { prograde: -250 } });
    m.select(ids[0]!);
    expect(m.map.panelState()!.after).toBeNull();
  });

  it('a burn slid past the end of its path goes back to where it was on it', async () => {
    const sim = await inOrbit(home, 300e3, 300e3);
    plan(sim, 600, -250);
    const leg = sim.peek().patches.planned.at(-1)!;
    expect(['atmosphere', 'impact']).toContain(leg.endReason);
    const id = sim.commands.addNode(leg.tStart + 0.6 * (leg.tEnd - leg.tStart));
    sim.commands.setNode(id, { dv: { normal: 5 } });
    const m = mapOf(sim, home, 5e7);
    m.select(id);
    let { x, y } = m.shown(id)!;
    m.press(x, y);
    const along = m.onLine('planned/0', m.utOf(id) - 60);
    const [dx, dy] = [(x - along.x) / 4, (y - along.y) / 4];
    for (let i = 0; i < 60; i++) m.frame({ x: (x += dx), y: (y += dy), dx, dy, buttons: 1 });
    m.frame({ x, y, released: true });
    m.frame({ x, y });
    expect(m.shown(id)).toBeDefined();
    expect(m.utOf(id)).toBeLessThan(leg.tEnd);
  });

  it('a burn in orbit round a moon keeps its lap when it is slid in the view from the planet', async () => {
    const moon = homeMoonId(defs)!;
    const sim = await inOrbit(moon, 100e3, 100e3);
    const id = plan(sim, 86_400, 1000);
    const m = mapOf(sim, home, 9e8);
    m.select(id);
    const from = m.utOf(id);
    const { x, y } = m.shown(id)!;
    m.press(x, y);
    for (let i = 1; i <= 6; i++) m.frame({ x: x + 2 * i, y, dx: 2, dy: 0, buttons: 1 });
    expect(Math.abs(m.utOf(id) - from)).toBeLessThan(3 * 3600);
  });

  it('a click on a handle changes nothing, however fast the pointer came', async () => {
    const sim = await inOrbit(home, 300e3, 300e3);
    const id = plan(sim, 1500, 100);
    const m = mapOf(sim, home, 5e7);
    m.select(id);
    const h = m.map.handleLayout(m.shown(id)!, m.map.currentScene!).find((q) => q.name === 'prograde')!;
    m.frame({ x: h.x - 10 * h.dx, y: h.y - 10 * h.dy });
    m.frame({ x: h.x, y: h.y, dx: 10 * h.dx, dy: 10 * h.dy, pressed: true, buttons: 1, ctrl: true });
    m.frame({ x: h.x, y: h.y, buttons: 1, ctrl: true });
    m.frame({ x: h.x, y: h.y, released: true });
    expect(m.snap().nodes[0]!.dv.prograde).toBe(100);
  });

  it('a number typed for the burn counts for the button that is pressed next', async () => {
    const sim = await inOrbit(home, 300e3, 300e3);
    const id = plan(sim, 1500, 0);
    const m = mapOf(sim, home, 5e7);
    m.select(id);
    // (The field is left, and the button pressed, between two pictures.)
    expect(m.map.panelSetValue(id, 'prograde', 250)).toBe(true);
    m.map.panelNudge('prograde', 1, 1);
    m.frame();
    expect(m.snap().nodes[0]!.dv.prograde).toBe(251);
  });
});
