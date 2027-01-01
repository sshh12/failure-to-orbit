/**
 * The path of a flight past other bodies is one line, whichever body the pilot looks from: its legs join, a body it visits is
 * drawn where it will be then, and what is pointed at on the line is the time the craft is there. Flown on the library of three
 * bodies and on that of the whole solar system, by a real session on its way to the Moon.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { PlayerCommands, PointerState } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { homeBodyId, homeMoonId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { v3, type Vec3 } from '@/core/math/vec3';
import { MapController } from '@/map/controller';
import { formatDistance } from '@/map/format';
import { positionAt } from '@/map/onePath';
import type { LineRecord, MapScene } from '@/map/scene';
import { lookAtCamera } from '@/map/testing/camera';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { makeOrbit, predictPatchesWithOrbits, propagate } from '@/sim/orbit';
import { v1LibrarySource } from '../../../tools/bodies/lib/v1Library';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { flatTerrain, makeSim } from '../session/fixtures';

const CSS: [number, number] = [1280, 720];
const libraries: { name: string; defs: DefLibrary }[] = [];

beforeAll(async () => {
  const live = await loadLibrary();
  if (live.rootBodyId !== homeBodyId(live)) libraries.push({ name: 'three bodies', defs: await loadDefs(v1LibrarySource()) });
  libraries.push({ name: 'the live library', defs: live });
});

/** On the way to the Moon, with (`dv` m/s) or without a small correction planned 15 minutes ahead. */
async function translunar(defs: DefLibrary, dv = 0): Promise<SimSnapshot> {
  const sim = await makeSim(defs, 'qa-translunar', flatTerrain(defs));
  if (dv !== 0) sim.commands.setNode(sim.commands.addNode(sim.peek().simUt + 900), { dv: { prograde: dv, normal: 0, radial: 0 } });
  for (let i = 0; i < 5; i++) sim.step();
  const s = sim.snapshot();
  sim.dispose();
  return s;
}

const place = (s: SimSnapshot, id: string): Vec3 => s.bodies.find((b) => b.id === id)!.rRoot;

/** A map looking down at `focus` from `distance`. */
function look(defs: DefLibrary, s: SimSnapshot, focus: string, distance: number): { map: MapController; camera: CameraState; scene: MapScene; texts: string[] } {
  const at = place(s, focus);
  const camera = { ...lookAtCamera(v3.add(at, v3.scale(v3.normalize({ x: 0.1, y: -0.3, z: 1 }), distance)), at), focusBodyId: focus };
  const map = new MapController(defs);
  map.setActive(true);
  const list = map.frame(s, camera, CSS)!;
  return { map, camera, scene: map.currentScene!, texts: [...list.texts[0], ...list.texts[1]].map((t) => t.text) };
}

const legs = (scene: MapScene, list: 'current' | 'planned') => scene.lines.filter((l) => l.kind === list);
/** View-space ends of a line and its directions there. */
function ends(scene: MapScene, l: MapScene['lines'][number]): { from: Vec3; to: Vec3; out: Vec3; in: Vec3 } {
  const v = scene.verts;
  const at = (i: number): Vec3 => ({ x: v.vx[i]!, y: v.vy[i]!, z: v.vz[i]! });
  const last = l.start + l.count - 1;
  return { from: at(l.start), to: at(last), out: v3.normalize(v3.sub(at(l.start + 1), at(l.start))), in: v3.normalize(v3.sub(at(last), at(last - 1))) };
}

/** How far a place is from a drawn line, m. */
function offLine(scene: MapScene, l: LineRecord, p: Vec3): number {
  const v = scene.verts;
  let least = Infinity;
  for (let i = l.start; i < l.start + l.count - 1; i++) {
    const [a, b] = [i, i + 1].map((j) => ({ x: v.vx[j]!, y: v.vy[j]!, z: v.vz[j]! })) as [Vec3, Vec3];
    const along = v3.sub(b, a);
    const u = Math.min(1, Math.max(0, v3.dot(v3.sub(p, a), along) / Math.max(v3.dot(along, along), 1e-9)));
    least = Math.min(least, v3.dist(p, v3.add(a, v3.scale(along, u))));
  }
  return least;
}

describe('the path as one line', () => {
  it('joins where the craft goes from one body to the next, whichever body is looked from', async () => {
    for (const { name, defs } of libraries) {
      const s = await translunar(defs);
      const [home, moon] = [homeBodyId(defs), homeMoonId(defs)!];
      expect(s.patches.current.slice(0, 3).map((p) => p.bodyId), name).toEqual([home, moon, home]);
      for (const [focus, distance] of [[home, 9e8], [moon, 1.6e8]] as const) {
        const { scene } = look(defs, s, focus, distance);
        const l = legs(scene, 'current').slice(0, 3);
        expect(l).toHaveLength(3);
        for (let i = 1; i < 3; i++) {
          const [a, b] = [ends(scene, l[i - 1]!), ends(scene, l[i]!)];
          expect(v3.dist(a.to, b.from) / distance, `${name}, from ${focus}: leg ${i} begins where leg ${i - 1} ends`).toBeLessThan(1e-3);
          expect(v3.dot(a.in, b.out), `${name}, from ${focus}: and goes on the same way`).toBeGreaterThan(0.99);
        }
      }
    }
  });

  it('draws the Moon where it will be when the craft passes it, says how low and when, and draws the home body once', async () => {
    for (const { name, defs } of libraries) {
      const s = await translunar(defs);
      const [home, moon] = [homeBodyId(defs), homeMoonId(defs)!];
      const pe = s.patches.current[1]!.markers.find((m) => m.kind === 'periapsis')!;
      const { scene, texts } = look(defs, s, home, 9e8);
      expect(scene.ghosts.map((g) => g.bodyId), name).toEqual([moon]);
      const then = createBodySystem(defs).stateRelative(moon, home, pe.ut).r;
      expect(v3.dist(v3.sub(scene.ghosts[0]!.pos, place(s, home)), then), name).toBeLessThan(5e4);
      expect(texts.some((t) => t.includes(formatDistance(pe.altitudeAsl!, 'apsis'))), `${name}: ${texts.join(' / ')}`).toBe(true);
      // The lowest point is drawn that high over the Moon drawn there.
      const mark = scene.markers.find((m) => m.id === 'current/1/periapsis')!;
      expect(v3.dist(mark.view, scene.proj.toView(scene.ghosts[0]!.pos)) / v3.len(pe.r), name).toBeCloseTo(1, 6);
      // Seen from the Moon the pass is about the Moon as it stands in the middle: no second one beside it.
      expect(look(defs, s, moon, 1.6e8).scene.ghosts.filter((g) => g.bodyId === moon), name).toEqual([]);
    }
  });

  it('a click on the line sets a node when the craft is there', async () => {
    const { defs } = libraries.at(-1)!;
    const s = await translunar(defs);
    const [home, moon] = [homeBodyId(defs), homeMoonId(defs)!];
    for (const [focus, distance, leg] of [[home, 9e8, 0], [moon, 1.6e8, 0], [home, 3e8, 1], [moon, 1.6e8, 1]] as const) {
      const { map, camera, scene } = look(defs, s, focus, distance);
      const p = s.patches.current[leg]!;
      const line = scene.lines.find((l) => l.id === `current/${leg}`)!;
      // A point of the line in the free, a good way along it.
      let i = -1;
      for (let j = line.start + 1; j < line.start + line.count - 1; j++) {
        const [x, y] = [scene.verts.sx[j]!, scene.verts.sy[j]!];
        if (scene.verts.seg[j] === 1 && scene.verts.t[j]! > s.ut + 7200 && scene.proj.onScreen(x, y, -40) && !scene.markers.some((m) => Math.hypot(m.x - x, m.y - y) < 40) && !scene.bodies.some((b) => Math.hypot(b.x - x, b.y - y) < b.radiusPx + 40)) i = j;
      }
      if (i < 0) continue;
      const added: number[] = [];
      const commands = { addNode: (ut: number) => (added.push(ut), 'new'), setNode: () => undefined } as unknown as PlayerCommands;
      const at = { x: scene.verts.sx[i]!, y: scene.verts.sy[i]! };
      const pointer: PointerState = { ...at, dx: 0, dy: 0, buttons: 0, pressed: true, released: true, doubleClick: false, wheel: 0, shift: false, ctrl: false, alt: false, overUi: false };
      map.update(s, camera, commands, pointer, CSS);
      expect(added, `from ${focus}, leg ${leg}`).toHaveLength(1);
      // Where the craft is then, by its orbit and the places of the bodies: under the pointer.
      const system = createBodySystem(defs);
      const rel = v3.sub(system.stateRelative(p.bodyId, defs.rootBodyId, added[0]!).r, system.stateRelative(focus, defs.rootBodyId, added[0]!).r);
      const q = scene.proj.projectRoot(v3.add(place(s, focus), v3.add(rel, positionAt(p, added[0]!)!)));
      expect(Math.hypot(q.x - at.x, q.y - at.y), `from ${focus}, leg ${leg}`).toBeLessThan(3);
    }
  });

  it('behind a flyby that hangs on a burn still to be made the line is faint and without marks, until the pilot looks at the body there', async () => {
    for (const { name, defs } of libraries) {
      const s = await translunar(defs, 5);
      const [home, moon] = [homeBodyId(defs), homeMoonId(defs)!];
      expect(s.patches.planned.slice(0, 3).map((p) => p.bodyId), name).toEqual([home, moon, home]);
      const { scene, texts } = look(defs, s, home, 9e8);
      const strongest = (id: string): number => {
        const l = scene.lines.find((x) => x.id === id)!;
        return Math.max(...scene.verts.alpha.slice(l.start, l.start + l.count));
      };
      expect(strongest('planned/2'), name).toBeLessThan(0.5 * strongest('planned/0'));
      expect(scene.markers.filter((m) => m.id.startsWith('planned/2/')), name).toEqual([]);
      expect(scene.markers.some((m) => m.id.startsWith('planned/1/')), name).toBe(true);
      // The pass itself is told to no more digits than a flown burn keeps.
      expect(texts.some((t) => /about \d/.test(t)), `${name}: ${texts.join(' / ')}`).toBe(true);
      // Nor does the way that the burn leaves unflown carry any: there is one flight to read.
      expect(scene.markers.filter((m) => /^current\/[1-9]/.test(m.id)), name).toEqual([]);
      expect(scene.ghosts.map((g) => g.bodyId), name).toEqual([moon]);
    }
  });

  it('on a coast the line behind a flyby is as faint, and its marks tell their numbers only to whoever points at them', async () => {
    for (const { name, defs } of libraries) {
      const s = await translunar(defs);
      const home = homeBodyId(defs);
      const { map, camera, scene, texts } = look(defs, s, home, 9e8);
      const number = (m: MapScene['markers'][number]): string | undefined => /[\d.]+\s(Mm|km|m)\b/.exec(m.label[0] ?? '')?.[0];
      const behind = scene.markers.filter((m) => m.id.startsWith('current/2/') && number(m) !== undefined);
      expect(behind.length, name).toBeGreaterThan(0);
      for (const m of behind) expect(texts, `${name}: ${m.id}`).not.toContain(m.label[0]);
      const m = behind.find((x) => scene.proj.onScreen(x.x, x.y, -20))!;
      const pointer: PointerState = { x: m.x, y: m.y, dx: 0, dy: 0, buttons: 0, pressed: false, released: false, doubleClick: false, wheel: 0, shift: false, ctrl: false, alt: false, overUi: false };
      map.update(s, camera, {} as PlayerCommands, pointer, CSS);
      const list = map.frame(s, camera, CSS)!;
      expect(list.texts.flat().some((t) => t.text.includes(number(m)!)), `${name}: ${m.id} pointed at`).toBe(true);
    }
  });

  it('a stop at another body reads as one: when the craft is there, and that it stays', async () => {
    for (const { name, defs } of libraries) {
      const [home, moon] = [homeBodyId(defs), homeMoonId(defs)!];
      const sim = await makeSim(defs, 'qa-translunar', flatTerrain(defs));
      const visit = sim.snapshot().patches.current[1]!;
      const pe = visit.markers.find((m) => m.kind === 'periapsis')!;
      const r = v3.len(pe.r);
      // From the speed it comes by with to that of an orbit whose highest point is a few hundred km up.
      const speed = (a: number): number => Math.sqrt(visit.conic.mu * (2 / r - 1 / a));
      const id = sim.commands.addNode(pe.ut);
      sim.commands.setNode(id, { dv: { prograde: speed(r + 200e3) - speed(visit.conic.a), normal: 0, radial: 0 } });
      for (let i = 0; i < 5; i++) sim.step();
      const s = sim.snapshot();
      sim.dispose();
      expect(s.patches.planned.at(-1)!.endReason, name).toBe('closed');
      const far = look(defs, s, home, 9e8).texts;
      // Between which heights it goes round there, without a digit that the burn will not keep.
      expect(far.map((t) => t.replace(/\s/g, ' ')).find((t) => t.startsWith('In orbit')), name).toMatch(/^In orbit, about \d\d0* to \d\d0* km high$/);
      expect(far.some((t) => t.startsWith(`${defs.bodies[moon]!.name} at T`)), `${name}: ${far.join(' / ')}`).toBe(true);
      // Where the burn is the lowest point of the new orbit, its height is told with the burn.
      const { map, camera, texts: near } = look(defs, s, moon, 2e7);
      const low = s.patches.planned.at(-1)!.markers.find((m) => m.kind === 'periapsis')!;
      expect(near, name).toContain(`then Pe ${formatDistance(low.altitudeAsl!, 'apsis')}`);
      // And beside its handles, while it is changed.
      map.selectNode(id);
      expect(map.frame(s, camera, CSS)!.texts.flat().map((t) => t.text), name).toContain(`Pe ${formatDistance(low.altitudeAsl!, 'apsis')}`);
    }
  });

  it('names the pilot\'s own craft where its body is no more than a dot, and says that whole laps come before a burn', async () => {
    const { defs } = libraries.at(-1)!;
    const sim = await makeSim(defs, 'qa-leo', flatTerrain(defs));
    const id = sim.commands.addNode(sim.snapshot().simUt + 9000);
    sim.commands.setNode(id, { dv: { prograde: 50, normal: 0, radial: 0 } });
    for (let i = 0; i < 5; i++) sim.step();
    const s = sim.snapshot();
    sim.dispose();
    const home = homeBodyId(defs);
    const own = s.vessels.find((v) => v.id === s.activeVesselId)!.name;
    for (const turn of [1, -1]) {
      const at = place(s, home);
      const camera = { ...lookAtCamera(v3.add(at, { x: 9e8 * turn, y: 1e8, z: 1e8 }), at), focusBodyId: home };
      const map = new MapController(defs);
      map.setActive(true);
      expect(map.frame(s, camera, CSS)!.texts.flat().map((t) => t.text)).toContain(own);
    }
    const near = look(defs, s, home, 3e7).texts;
    expect(near.some((t) => t.endsWith(', after 1 lap')), near.join(' / ')).toBe(true);
  });

  it('joins at a moon whose orbit turns while the craft is on its way to it', async () => {
    const { defs } = libraries.at(-1)!;
    const [planet, moon] = ['jupiter', 'io'];
    if (!defs.bodies[moon]) return;
    const s = await translunar(defs);
    const system = createBodySystem(defs);
    // The way in, backwards from the edge of the moon's sphere.
    const met = s.ut + 3.2 * 86400;
    const m = system.stateRelative(moon, planet, met);
    const [out, along] = [v3.normalize(m.r), v3.normalize(m.v)];
    const soi = system.body(moon).soiRadius!;
    const [r1, v1] = [v3.add(v3.scale(along, 0.78 * soi), v3.scale(out, 0.6 * soi)), v3.scale(along, -3000)];
    const start = propagate(makeOrbit(planet, defs.bodies[planet]!.mu, v3.add(m.r, r1), v3.add(m.v, v1), met), s.ut);
    const { current } = predictPatchesWithOrbits(system, { bodyId: planet, r: start.r, v: start.v }, s.ut, [], { encounterRevolutions: 3 });
    const past: SimSnapshot = { ...s, vessels: s.vessels.map((v) => (v.id === s.activeVesselId ? { ...v, bodyId: planet, r: start.r, v: start.v } : v)), nodes: [], patches: { current: current.map((p) => p.patch), planned: [] } };
    expect(past.patches.current.slice(0, 3).map((p) => p.bodyId)).toEqual([planet, moon, planet]);
    for (const [focus, distance] of [[planet, 8e8], [moon, 4 * soi]] as const) {
      const { scene } = look(defs, past, focus, distance);
      const l = legs(scene, 'current').slice(0, 3);
      // (Round a body more than once the line is one lap: the next leg leaves it on the way, not where it closes.)
      for (let i = 1; i < 3; i++) expect(offLine(scene, l[i - 1]!, ends(scene, l[i]!).from) / distance, `from ${focus}, leg ${i}`).toBeLessThan(1e-3);
    }
  });

  it('out of the sphere of the home body the line goes on the way the craft goes', async () => {
    const { defs } = libraries.at(-1)!;
    const home = homeBodyId(defs);
    if (defs.bodies[home]!.parent === null) return;
    const s = await translunar(defs);
    const system = createBodySystem(defs);
    const { mu, radius } = defs.bodies[home]!;
    const r = { x: radius + 3e5, y: 0, z: 0 };
    const v = { x: 0, y: 1.05 * Math.sqrt((2 * mu) / v3.len(r)), z: 0 };
    const { current } = predictPatchesWithOrbits(system, { bodyId: home, r, v }, s.ut, [], {});
    const away: SimSnapshot = { ...s, nodes: [], patches: { current: current.map((p) => p.patch), planned: [] } };
    expect(away.patches.current[0]!.endReason).toBe('soiExit');
    const { scene } = look(defs, away, home, 4e9);
    const [a, b] = legs(scene, 'current').map((l) => ends(scene, l));
    expect(v3.dist(a!.to, b!.from) / 4e9).toBeLessThan(1e-3);
    expect(v3.dot(a!.in, b!.out)).toBeGreaterThan(0.99);
  });
});
