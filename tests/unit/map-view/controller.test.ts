/**
 * MapController behaviour against FakeSim and synthetic snapshots (no GPU, no DOM): hit-testing, node
 * creation on the right revolution, handle drags with modifiers and the end-stop ramp, node sliding,
 * pointer consumption, focus requests, multi-revolution node placement, surface targets and occlusion.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { PointerState } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { LocalSession } from '@/core/contracts/session';
import type { Patch, SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { homeBodyId, homeMoonId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { bodyTarget, targetBodyOf } from '@/core/access/snapshotAccess';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { conicPosition, conicTrueAnomaly } from '@/core/math/conic';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { PANEL_HEIGHT_PX, PANEL_WIDTH_PX } from '@/map/constants';
import { dragDelta, MapController, modifierFactor, sameCamera } from '@/map/controller';
import { occlusionWeight } from '@/map/occlusion';
import type { MapScene } from '@/map/scene';
import { lookAtCamera, orbitCamera } from '@/map/testing/camera';
import { trueAnomalyAt } from '@/map/testing/kepler';
import { createSyntheticFixture } from '@/map/testing/syntheticSnapshots';

const CSS: [number, number] = [1280, 720];
let defs: DefLibrary;

const pointer = (p: Partial<PointerState> = {}): PointerState => ({
  x: 0,
  y: 0,
  dx: 0,
  dy: 0,
  buttons: 0,
  pressed: false,
  released: false,
  doubleClick: false,
  wheel: 0,
  shift: false,
  ctrl: false,
  alt: false,
  overUi: false,
  ...p,
});

interface Rig {
  sim: LocalSession;
  snap: SimSnapshot;
  camera: CameraState;
  map: MapController;
  clock: { t: number };
  /** One app frame: map.update with the on-screen snapshot, then a fresh snapshot (sim time frozen). */
  frame(p: PointerState): ReturnType<MapController['update']>;
}

function rig(scene: 'lowOrbit' | 'translunar' | 'lunarOrbit' = 'lowOrbit', camera?: (s: SimSnapshot) => CameraState): Rig {
  const sim = createFakeSim(defs, { scene });
  const snap = sim.snapshot();
  const W = snap.patches.current[0]!.conic.W;
  const body = snap.bodies.find((b) => b.id === snap.vessels[0]!.bodyId)!;
  const cam = camera ? camera(snap) : lookAtCamera(v3.add(body.rRoot, v3.scale(W, 3e7)), body.rRoot, (50 * Math.PI) / 180, v3.normalize(snap.vessels[0]!.r));
  const clock = { t: 1000 };
  const map = new MapController(defs, { now: () => clock.t });
  map.setActive(true);
  const r: Rig = {
    sim,
    snap,
    camera: cam,
    map,
    clock,
    frame(p) {
      const res = map.update(r.snap, r.camera, sim.commands, p, CSS);
      r.snap = sim.snapshot();
      map.frame(r.snap, r.camera, CSS);
      return res;
    },
  };
  map.frame(snap, cam, CSS);
  return r;
}

const el = (m: MapController, kind: string, id: string) => {
  const e = m.describe().find((x) => x.kind === kind && x.id === id);
  if (!e) throw new Error(`no ${kind} ${id} in describe()`);
  return e;
};

/** Click on the current orbit at a fraction of its sampled vertices; returns the clicked view-space point. */
function clickOrbit(r: Rig, fraction: number): { x: number; y: number } {
  const scene = r.map.currentScene!;
  const line = scene.lines.find((l) => l.id === 'current/0')!;
  const i = line.start + Math.floor(line.count * fraction);
  const x = scene.verts.sx[i]!;
  const y = scene.verts.sy[i]!;
  r.frame(pointer({ x, y, pressed: true, released: true, buttons: 0 }));
  return { x, y };
}

beforeEach(async () => {
  defs ??= await loadDefs(fsDefSource());
});

describe('adding nodes', () => {
  it('a click on the orbit adds a node at the time the vessel passes that point, on the next revolution', () => {
    const r = rig();
    const c = r.snap.patches.current[0]!.conic;
    for (const fraction of [0.2, 0.55, 0.9]) {
      const before = r.snap.nodes.length;
      const at = clickOrbit(r, fraction);
      expect(r.snap.nodes.length).toBe(before + 1);
      const node = r.snap.nodes.find((n) => n.id === r.map.selectedNodeId)!;
      expect(node.ut).toBeGreaterThan(r.snap.ut);
      expect(node.ut).toBeLessThan(r.snap.ut + c.period!);
      // Independent check: where is the vessel at node.ut (Kepler), and does it project onto the click?
      const nu = trueAnomalyAt(c, node.ut);
      const p = r.map.currentScene!.proj.projectRoot(conicPosition(c, nu));
      expect(Math.hypot(p.x - at.x, p.y - at.y)).toBeLessThan(0.5);
    }
  });

  it('a press that turns into a drag does not add a node (it was a camera drag)', () => {
    const r = rig();
    const scene = r.map.currentScene!;
    const line = scene.lines.find((l) => l.id === 'current/0')!;
    const i = line.start + 10;
    const x = scene.verts.sx[i]!;
    const y = scene.verts.sy[i]!;
    expect(r.frame(pointer({ x, y, pressed: true, buttons: 1 })).consumed).toBe(false);
    r.frame(pointer({ x: x + 30, y, dx: 30, buttons: 1 }));
    r.frame(pointer({ x: x + 30, y, released: true }));
    expect(r.snap.nodes).toHaveLength(0);
  });
});

describe('with a finger', () => {
  const pinch = (r: Rig, from: { x: number; y: number }): void => {
    r.frame(pointer({ ...from, pressed: true, buttons: 1 }));
    for (let i = 1; i <= 3; i++) r.frame(pointer({ x: from.x + 15 * i, y: from.y, dx: 15, buttons: 1 }));
    // (The camera has it from the moment the fingers are seen to spread.)
    expect(r.frame(pointer({ x: from.x + 60, y: from.y, dx: 15, buttons: 1, wheel: -1 })).consumed).toBe(false);
    for (let i = 5; i <= 8; i++) r.frame(pointer({ x: from.x + 15 * i, y: from.y, dx: 15, buttons: 1, wheel: i % 2 ? 0 : -1 }));
    r.frame(pointer({ x: from.x + 120, y: from.y, released: true }));
  };
  const tap = (r: Rig, x: number, y: number, roll = 0, endsOnPanel = false): void => {
    r.frame(pointer({ x, y, pressed: true, buttons: 1 }));
    r.frame(pointer({ x: x + roll, y, buttons: 1, dx: roll }));
    r.frame(pointer({ x: x + roll, y, released: true, overUi: endsOnPanel }));
    r.frame(pointer({ x: x + roll, y }));
  };

  it('a tap that rolls a little still plans a burn, one beside the node takes that node, and a mark is read before a burn is planned on it', () => {
    const r = rig();
    r.map.setFinger(true);
    const scene = r.map.currentScene!;
    const line = scene.lines.find((l) => l.id === 'current/0')!;
    const i = line.start + Math.round(0.3 * line.count);
    const [x, y] = [scene.verts.sx[i]!, scene.verts.sy[i]!];
    tap(r, x, y, 8);
    expect(r.snap.nodes).toHaveLength(1);
    const first = r.map.selectedNodeId!;
    const node = el(r.map, 'node', first);
    tap(r, node.x + 18, node.y);
    expect(r.snap.nodes).toHaveLength(1);
    expect(r.map.selectedNodeId).toBe(first);

    // (Of the marks behind the burn those of the new orbit: the old one is not flown there.)
    const mark = r.map.currentScene!.markers.find((m) => m.id === 'planned/0/apoapsis' && m.front && m.hidden < 0.5)!;
    tap(r, mark.x, mark.y);
    expect(r.snap.nodes).toHaveLength(1);
    tap(r, mark.x, mark.y, 0, true);
    expect(r.snap.nodes).toHaveLength(2);
    expect(r.snap.nodes.find((q) => q.id !== first)!.ut).toBeCloseTo(mark.marker.ut, 3);
  });

  it('two fingers that zoom change no burn and plan none, whatever the first of them came down on', () => {
    const r = rig();
    r.map.setFinger(true);
    const scene = r.map.currentScene!;
    const line = scene.lines.find((l) => l.id === 'current/0')!;
    const at = (share: number): { x: number; y: number } => {
      const i = line.start + Math.round(share * line.count);
      return { x: scene.verts.sx[i]!, y: scene.verts.sy[i]! };
    };
    const first = at(0.3);
    tap(r, first.x, first.y);
    const id = r.map.selectedNodeId!;
    r.sim.commands.setNode(id, { dv: { prograde: 100 } });
    r.snap = r.sim.snapshot();
    r.map.frame(r.snap, r.camera, CSS);
    const before = { ...r.snap.nodes[0]!, dv: { ...r.snap.nodes[0]!.dv } };

    const scene2 = r.map.currentScene!;
    pinch(r, r.map.handleLayout(scene2.nodes[0]!, scene2).find((h) => h.name === 'prograde')!);
    pinch(r, el(r.map, 'node', id));
    r.map.selectNode(null);
    pinch(r, at(0.6));
    expect(r.snap.nodes).toEqual([before]);
  });

  it('a mark tells of itself when it is tapped, not when two fingers that zoom come down on it', () => {
    const r = rig();
    r.map.setFinger(true);
    const mark = r.map.currentScene!.markers.find((m) => m.id === 'current/0/apoapsis')!;
    const told = (): boolean => r.map.frame(r.snap, r.camera, CSS)!.texts.flat().some((t) => t.text === mark.details[0]);
    pinch(r, mark);
    r.frame(pointer({ x: -1, y: -1, overUi: true }));
    expect(told()).toBe(false);
    tap(r, mark.x, mark.y);
    r.frame(pointer({ x: -1, y: -1, overUi: true }));
    expect(told()).toBe(true);
  });
});

describe('hit-testing', () => {
  it('picks the nearest element within 10 px of its drawn edge', () => {
    const r = rig();
    clickOrbit(r, 0.3);
    const scene = r.map.currentScene!;
    const node = scene.nodes[0]!;
    const handles = r.map.handleLayout(node, scene);
    const pro = handles.find((h) => h.name === 'prograde')!;
    expect(r.map.hitTest(scene, pro.x, pro.y, true)?.type).toBe('handle');
    expect(r.map.hitTest(scene, node.x, node.y, true)?.type).toBe('node');
    // 3 px off the node centre along its orbit: the node, not the line under it
    expect(r.map.hitTest(scene, node.x + 3, node.y, true)?.type).toBe('node');
    // Between node and handle: whichever drawn edge is nearer (8 px node radius, 9 px handle radius)
    const sep = Math.hypot(pro.x - node.x, pro.y - node.y);
    const along = (d: number) => r.map.hitTest(scene, node.x + ((pro.x - node.x) * d) / sep, node.y + ((pro.y - node.y) * d) / sep, false, false);
    expect(sep).toBeGreaterThan(40);
    expect(along(8 + 6)?.type).toBe('node');
    expect(along(sep - 9 - 6)?.type).toBe('handle');
    expect(along(sep / 2 + 0.5 * (8 - 9))).toBeNull(); // equidistant from both edges and more than 10 px from each
    // The vessel icon (9.5 px chevron): inside the tolerance at 9.9 px from its edge, outside at 10.1 px (handles deselected)
    r.map.selectNode(null);
    const v = scene.vessels[0]!;
    const out = v3.normalize({ x: v.x - 640, y: v.y - 360, z: 0 });
    const at = (d: number) => r.map.hitTest(scene, v.x + out.x * (9.5 + d), v.y + out.y * (9.5 + d), false, false);
    expect(at(9.9)?.type).toBe('vessel');
    expect(at(10.1)).toBeNull();
  });
});

describe('handle drags', () => {
  it('maps pixels to delta-v: 1 m/s per 10 px, Shift x0.1, Ctrl x10', () => {
    expect(dragDelta(100, 0, 1, 0, 1, modifierFactor({ shift: false, ctrl: false }))).toBeCloseTo(10, 12);
    expect(dragDelta(60, 80, 0.6, 0.8, 1, 1)).toBeCloseTo(10, 12);
    expect(dragDelta(100, 0, 1, 0, -1, 1)).toBeCloseTo(-10, 12);
    expect(dragDelta(0, 100, 1, 0, 1, 1)).toBeCloseTo(0, 12); // perpendicular motion does nothing
    expect(modifierFactor({ shift: true, ctrl: false })).toBe(0.1);
    expect(modifierFactor({ shift: false, ctrl: true })).toBe(10);
  });

  const drag = (r: Rig, name: string, px: number, mods: Partial<PointerState> = {}, steps = 10): void => {
    const scene = r.map.currentScene!;
    const node = scene.nodes.find((n) => n.id === r.map.selectedNodeId)!;
    const h = r.map.handleLayout(node, scene).find((x) => x.name === name)!;
    let x = h.x;
    let y = h.y;
    r.frame(pointer({ x, y, pressed: true, buttons: 1, ...mods }));
    for (let i = 0; i < steps; i++) {
      const dx = (h.dx * px) / steps;
      const dy = (h.dy * px) / steps;
      x += dx;
      y += dy;
      r.clock.t += 16;
      r.frame(pointer({ x, y, dx, dy, buttons: 1, ...mods }));
    }
    r.frame(pointer({ x, y, released: true, ...mods }));
  };

  it('dragging the prograde handle 100 px adds 10 m/s; Shift is ten times finer, Ctrl ten times coarser', () => {
    const r = rig();
    clickOrbit(r, 0.3);
    const id = r.map.selectedNodeId!;
    drag(r, 'prograde', 100);
    expect(r.snap.nodes.find((n) => n.id === id)!.dv.prograde).toBeCloseTo(10, 9);
    drag(r, 'prograde', 100, { shift: true });
    expect(r.snap.nodes.find((n) => n.id === id)!.dv.prograde).toBeCloseTo(11, 9);
    drag(r, 'retrograde', 100, { ctrl: true });
    expect(r.snap.nodes.find((n) => n.id === id)!.dv.prograde).toBeCloseTo(-89, 9);
    drag(r, 'normal', 50);
    drag(r, 'radialIn', 30);
    const dv = r.snap.nodes.find((n) => n.id === id)!.dv;
    expect(dv.normal).toBeCloseTo(5, 9);
    expect(dv.radial).toBeCloseTo(-3, 9);
  });

  it('holding a handle past its end stop ramps the rate up', () => {
    const r = rig();
    clickOrbit(r, 0.3);
    const id = r.map.selectedNodeId!;
    const scene = r.map.currentScene!;
    const node = scene.nodes[0]!;
    const h = r.map.handleLayout(node, scene).find((x) => x.name === 'prograde')!;
    r.frame(pointer({ x: h.x, y: h.y, pressed: true, buttons: 1 }));
    r.frame(pointer({ x: h.x + h.dx * 150, y: h.y + h.dy * 150, dx: h.dx * 150, dy: h.dy * 150, buttons: 1 }));
    const atStop = r.snap.nodes.find((n) => n.id === id)!.dv.prograde;
    expect(atStop).toBeCloseTo(15, 9);
    const values: number[] = [];
    for (let i = 0; i < 120; i++) {
      r.clock.t += 1000 / 60;
      r.frame(pointer({ x: h.x + h.dx * 150, y: h.y + h.dy * 150, buttons: 1 }));
      values.push(r.snap.nodes.find((n) => n.id === id)!.dv.prograde);
    }
    // monotonic, faster later than earlier (ramp), at least the start rate of 2 m/s per second
    for (let i = 1; i < values.length; i++) expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!);
    const early = values[30]! - values[0]!;
    const late = values[119]! - values[89]!;
    expect(late).toBeGreaterThan(early * 1.5);
    expect(values[119]! - atStop).toBeGreaterThan(4);
    r.frame(pointer({ x: h.x + h.dx * 150, y: h.y + h.dy * 150, released: true }));
  });

  it('the wheel over a handle nudges by 0.1 m/s', () => {
    const r = rig();
    clickOrbit(r, 0.3);
    const id = r.map.selectedNodeId!;
    const scene = r.map.currentScene!;
    const h = r.map.handleLayout(scene.nodes[0]!, scene).find((x) => x.name === 'normal')!;
    expect(r.frame(pointer({ x: h.x, y: h.y, wheel: 1 })).consumed).toBe(true);
    r.frame(pointer({ x: h.x, y: h.y, wheel: 1 }));
    r.frame(pointer({ x: h.x, y: h.y, wheel: -1, shift: true }));
    expect(r.snap.nodes.find((n) => n.id === id)!.dv.normal).toBeCloseTo(0.19, 9);
  });

  it('consumed stays true for the whole drag, even off the handle, and returns to false after release', () => {
    const r = rig();
    clickOrbit(r, 0.3);
    const scene = r.map.currentScene!;
    const h = r.map.handleLayout(scene.nodes[0]!, scene).find((x) => x.name === 'radialOut')!;
    expect(r.frame(pointer({ x: h.x, y: h.y, pressed: true, buttons: 1 })).consumed).toBe(true);
    const far = { x: 40, y: 700 };
    for (let i = 0; i < 5; i++) expect(r.frame(pointer({ ...far, dx: i === 0 ? far.x - h.x : 0, dy: i === 0 ? far.y - h.y : 0, buttons: 1 })).consumed).toBe(true);
    expect(r.frame(pointer({ ...far, released: true })).consumed).toBe(true);
    expect(r.frame(pointer({ ...far })).consumed).toBe(false);
    // hovering a handle consumes, hovering empty space does not
    expect(r.frame(pointer({ x: h.x, y: h.y })).consumed).toBe(true);
  });

  it('hover consumes over nodes, handles and the panel, not over click-only trajectories and bodies', () => {
    const r = rig();
    clickOrbit(r, 0.3);
    const scene = r.map.currentScene!;
    const node = scene.nodes[0]!;
    expect(r.frame(pointer({ x: node.x, y: node.y })).consumed).toBe(true);
    // a point of the orbit far from the node: the add-maneuver preview shows, the camera keeps the pointer
    const line = scene.lines.find((l) => l.id === 'current/0')!;
    const i = line.start + Math.floor(line.count * 0.8);
    const onLine = { x: scene.verts.sx[i]!, y: scene.verts.sy[i]! };
    expect(Math.hypot(onLine.x - node.x, onLine.y - node.y)).toBeGreaterThan(100);
    expect(r.map.hitTest(r.map.currentScene!, onLine.x, onLine.y, true)?.type).toBe('line');
    expect(r.frame(pointer(onLine)).consumed).toBe(false);
    // the Earth disc (click: target; double click: focus)
    const earth = el(r.map, 'body', r.snap.vessels[0]!.bodyId);
    expect(r.map.hitTest(r.map.currentScene!, earth.x, earth.y, false)?.type).toBe('body');
    expect(r.frame(pointer({ x: earth.x, y: earth.y })).consumed).toBe(false);
    // the node panel: hovered or focused
    r.map.setPanelHover(true);
    expect(r.frame(pointer({ x: earth.x, y: earth.y })).consumed).toBe(true);
    r.map.setPanelHover(false);
    r.map.setPanelFocus(true);
    expect(r.frame(pointer({ x: earth.x, y: earth.y })).consumed).toBe(true);
    r.map.setPanelFocus(false);
    expect(r.frame(pointer({ x: earth.x, y: earth.y })).consumed).toBe(false);
  });
});

describe('sliding a node along its orbit', () => {
  it('moves the node forward in time monotonically as the pointer follows the orbit', () => {
    const r = rig();
    clickOrbit(r, 0.2);
    const id = r.map.selectedNodeId!;
    const scene = r.map.currentScene!;
    const line = scene.lines.find((l) => l.id === 'current/0')!;
    const node = scene.nodes[0]!;
    // vertices of the orbit after the node, in order of motion
    let k = line.start;
    let best = Infinity;
    for (let i = line.start; i < line.start + line.count; i++) {
      const d = Math.hypot(scene.verts.sx[i]! - node.x, scene.verts.sy[i]! - node.y);
      if (d < best) {
        best = d;
        k = i;
      }
    }
    r.frame(pointer({ x: node.x, y: node.y, pressed: true, buttons: 1 }));
    const uts: number[] = [];
    for (let s = 1; s <= 12; s++) {
      const j = Math.min(line.start + line.count - 1, k + s * 2);
      r.frame(pointer({ x: scene.verts.sx[j]! + 2, y: scene.verts.sy[j]!, buttons: 1 }));
      uts.push(r.snap.nodes.find((n) => n.id === id)!.ut);
    }
    r.frame(pointer({ x: scene.verts.sx[k + 24]!, y: scene.verts.sy[k + 24]!, released: true }));
    for (let i = 1; i < uts.length; i++) expect(uts[i]!).toBeGreaterThan(uts[i - 1]!);
  });

  it('keeps the lap of a node that is laps ahead', () => {
    const r = rig();
    const c = r.snap.patches.current[0]!.conic;
    const id = r.sim.commands.addNode(r.snap.ut + 2.4 * c.period!);
    r.sim.commands.setNode(id, { dv: { prograde: 20 } });
    r.frame(pointer());
    r.map.selectNode(id);
    r.frame(pointer());
    const ut0 = r.snap.nodes[0]!.ut;
    const { x, y } = r.map.currentScene!.nodes[0]!;
    r.frame(pointer({ x, y, pressed: true, buttons: 1 }));
    for (const share of [-0.05, 0.02, 0.08]) {
      const q = r.map.currentScene!.proj.projectRoot(conicPosition(c, trueAnomalyAt(c, ut0 + share * c.period!)));
      r.frame(pointer({ x: q.x, y: q.y, buttons: 1 }));
      expect((r.snap.nodes[0]!.ut - ut0) / c.period!).toBeCloseTo(share, 2);
    }
  });
});

describe('focus requests', () => {
  it('a double click yields exactly one focus request', () => {
    const r = rig();
    const earth = el(r.map, 'body', r.snap.vessels[0]!.bodyId);
    const at = { x: earth.x, y: earth.y };
    const results = [
      r.frame(pointer({ ...at, pressed: true, released: true })),
      r.frame(pointer({ ...at })),
      r.frame(pointer({ ...at, pressed: true, released: true, doubleClick: true })),
      r.frame(pointer({ ...at })),
      r.frame(pointer({ ...at })),
    ];
    const focus = results.filter((x) => x.focus);
    expect(focus).toHaveLength(1);
    expect(focus[0]!.focus).toEqual({ bodyId: r.snap.vessels[0]!.bodyId });
    const v = el(r.map, 'vessel', r.snap.vessels[0]!.id);
    expect(r.frame(pointer({ x: v.x, y: v.y, doubleClick: true })).focus).toEqual({ vesselId: r.snap.vessels[0]!.id });
  });

  it('a double click on a body looks at it and plans nothing where the path passes in front, and a burn planned there before stays', () => {
    const r = rig('lowOrbit', (s) => {
      const body = s.bodies.find((b) => b.id === s.vessels[0]!.bodyId)!;
      const out = v3.normalize(v3.add(v3.normalize(s.vessels[0]!.r), v3.scale(s.patches.current[0]!.conic.W, 0.3)));
      return lookAtCamera(v3.addScaled(body.rRoot, out, 3e7), body.rRoot, (50 * Math.PI) / 180, s.patches.current[0]!.conic.W);
    });
    const id = r.snap.vessels[0]!.bodyId;
    const c = r.snap.patches.current[0]!.conic;
    const at = r.map.currentScene!.proj.projectRoot(conicPosition(c, trueAnomalyAt(c, r.snap.ut + 300)));
    const twice = (): ReturnType<MapController['update']>[] => [
      r.frame(pointer({ x: at.x, y: at.y, pressed: true, released: true })),
      r.frame(pointer({ x: at.x, y: at.y })),
      r.frame(pointer({ x: at.x, y: at.y, pressed: true, released: true, doubleClick: true })),
      r.frame(pointer({ x: at.x, y: at.y })),
    ];
    expect(twice().find((x) => x.focus)?.focus).toEqual({ bodyId: id });
    expect(r.snap.nodes).toEqual([]);
    const node = r.sim.commands.addNode(r.snap.ut + 300);
    r.frame(pointer());
    twice();
    expect(r.snap.nodes.map((n) => n.id)).toEqual([node]);
  });

  /** translunar, seen from above the Earth with the Moon's orbit around it: both bodies are on screen. */
  const twoBodies = (): { r: Rig; earthId: string; moonId: string } => {
    const r = rig('translunar', (s) => {
      const earth = s.bodies.find((b) => b.id === s.vessels[0]!.bodyId)!;
      return lookAtCamera(v3.add(earth.rRoot, { x: 0, y: 0, z: 1.6e9 }), earth.rRoot);
    });
    const earthId = r.snap.vessels[0]!.bodyId;
    // (The Moon BY ROLE: the home body's moon; not "the first other body that has a sphere of influence".)
    const moonId = homeMoonId(defs)!;
    return { r, earthId, moonId };
  };
  /** Frames with nothing happening, `ms` milliseconds apart. */
  const idle = (r: Rig, at: { x: number; y: number }, frames: number, ms = 50): void => {
    for (let i = 0; i < frames; i++) {
      r.clock.t += ms;
      r.frame(pointer(at));
    }
  };

  it('a click on another body sets it as target; on the body being orbited it clears the target', () => {
    const { r, earthId, moonId } = twoBodies();
    const moon = el(r.map, 'body', moonId);
    expect(moon.visible).toBe(true);
    r.frame(pointer({ x: moon.x, y: moon.y, pressed: true, released: true }));
    // Not before the double-click interval has passed without a second click...
    idle(r, moon, 8);
    expect(targetBodyOf(r.snap.readouts)).toBeNull();
    // ... then it is set.
    idle(r, moon, 4);
    expect(targetBodyOf(r.snap.readouts)).toBe(moonId);
    const earth = el(r.map, 'body', earthId);
    r.frame(pointer({ x: earth.x, y: earth.y, pressed: true, released: true }));
    idle(r, earth, 12);
    expect(targetBodyOf(r.snap.readouts)).toBeNull();
  });

  it('a double click focuses a body and leaves the target alone (orbited body and another body)', () => {
    const { r, earthId, moonId } = twoBodies();
    r.sim.commands.setTarget(bodyTarget(moonId));
    r.snap = r.sim.snapshot();
    r.map.frame(r.snap, r.camera, CSS);
    expect(targetBodyOf(r.snap.readouts)).toBe(moonId);
    // Double click on the Earth (the body being orbited: a single click would clear the target).
    const earth = el(r.map, 'body', earthId);
    const results = [r.frame(pointer({ x: earth.x, y: earth.y, pressed: true, released: true }))];
    r.clock.t += 120;
    results.push(r.frame(pointer({ x: earth.x, y: earth.y })));
    r.clock.t += 120;
    results.push(r.frame(pointer({ x: earth.x, y: earth.y, pressed: true, released: true, doubleClick: true })));
    idle(r, earth, 30);
    expect(results.filter((x) => x.focus).map((x) => x.focus)).toEqual([{ bodyId: earthId }]);
    expect(targetBodyOf(r.snap.readouts)).toBe(moonId);
    // Double click on the Moon after clearing the target: focus, and still no target.
    r.sim.commands.setTarget(null);
    r.snap = r.sim.snapshot();
    r.map.frame(r.snap, r.camera, CSS);
    const moon = el(r.map, 'body', moonId);
    r.frame(pointer({ x: moon.x, y: moon.y, pressed: true, buttons: 1 }));
    r.clock.t += 60;
    r.frame(pointer({ x: moon.x, y: moon.y, released: true }));
    r.clock.t += 150;
    r.frame(pointer({ x: moon.x, y: moon.y, pressed: true, buttons: 1 }));
    r.clock.t += 60;
    const second = r.frame(pointer({ x: moon.x, y: moon.y, released: true, doubleClick: true }));
    expect(second.focus).toEqual({ bodyId: moonId });
    idle(r, moon, 30);
    expect(targetBodyOf(r.snap.readouts)).toBeNull();
  });
});

describe('multi-revolution patches', () => {
  it('draws the 2.5-revolution patch as one ellipse with the node at nuEnd modulo 2 pi', () => {
    const fx = createSyntheticFixture(defs);
    const s = fx.snapshot;
    const map = new MapController(defs);
    map.setActive(true);
    const cam = lookAtCamera({ x: 2e8, y: -3e8, z: 9e8 }, { x: 1e8, y: 0, z: 0 });
    map.frame(s, cam, CSS);
    const scene = map.currentScene!;
    const orbit = s.patches.planned[1]!;
    const line = scene.lines.find((l) => l.id === 'planned/1')!;
    const nu0 = line.curve!.uToNu(scene.verts.u[line.start]!);
    const nu1 = line.curve!.uToNu(scene.verts.u[line.start + line.count - 1 - line.seam]!);
    expect(nu1 - nu0).toBeCloseTo(2 * Math.PI, 9);
    const nodeB = scene.nodes.find((n) => n.id === fx.nodeB.id)!;
    const expected = scene.proj.projectRoot(v3.add(orbit.bodyPosAtEnd, conicPosition(orbit.conic, orbit.nuEnd % (2 * Math.PI))));
    expect(Math.hypot(nodeB.x - expected.x, nodeB.y - expected.y)).toBeLessThan(1e-6);
    expect(nodeB.loc.key).toEqual({ list: 'planned', index: 1 });
    // ... and the node frame is the pre-burn one of that conic
    const nu = conicTrueAnomaly(orbit.conic, nodeB.loc.rBody);
    expect(Math.abs(Math.cos(nu) - Math.cos(orbit.nuEnd))).toBeLessThan(1e-9);
    expect(nodeB.loc.approximateFrame).toBe(false);
  });

  it('an encounter is drawn about the body where it will be: the lines join, and a node of the pass lies on them', () => {
    const fx = createSyntheticFixture(defs);
    const s = fx.snapshot;
    const map = new MapController(defs);
    map.setActive(true);
    map.frame(s, { ...lookAtCamera({ x: 2e8, y: -3e8, z: 9e8 }, { x: 1e8, y: 0, z: 0 }), focusBodyId: fx.rootId }, CSS);
    const scene = map.currentScene!;
    const v = scene.verts;
    const line = (id: string) => scene.lines.find((l) => l.id === id)!;
    const [dep, enc, flyby] = [line('current/0'), line('current/1'), line('planned/0')];
    const i = dep.start + dep.count - 1;
    expect(Math.hypot(v.sx[i]! - v.sx[enc.start]!, v.sy[i]! - v.sy[enc.start]!)).toBeLessThan(1e-3);
    // One Moon to come, at its place when the craft is nearest.
    expect(scene.ghosts.map((g) => g.bodyId)).toEqual([fx.moonId]);
    expect(v3.dist(scene.ghosts[0]!.pos, fx.bodyPosition(fx.moonId, scene.ghosts[0]!.ut))).toBeLessThan(1);
    const nodeA = scene.nodes.find((n) => n.id === fx.nodeA.id)!;
    expect(Math.hypot(nodeA.x - v.sx[flyby.start]!, nodeA.y - v.sy[flyby.start]!)).toBeLessThan(1e-3);
  });

  it('a course correction that shifts the arrival: the Moon is drawn where the corrected flight meets it, and only there', () => {
    // The current chain is the fixture at ut, the planned one (after a node on the departure arc) the fixture built 4 h
    // later, whose arrival differs.
    const ut = 8.89e8;
    const a = createSyntheticFixture(defs, { ut });
    const b = createSyntheticFixture(defs, { ut: ut + 4 * 3600 });
    const mcc = { id: 'mcc', ut: ut + 3600, dv: { prograde: 0, normal: 0, radial: 0 } };
    const dep = a.snapshot.patches.current[0]!;
    const preNode = { ...dep, markers: [...dep.markers, { kind: 'maneuverNode' as const, ut: mcc.ut, bodyId: dep.bodyId, r: conicPosition(dep.conic, trueAnomalyAt(dep.conic, mcc.ut)), nodeId: mcc.id }] };
    const planned = b.snapshot.patches.current.map((p) => ({ ...p, afterNodeId: mcc.id }));
    const s: SimSnapshot = { ...a.snapshot, nodes: [mcc], patches: { current: [preNode, a.snapshot.patches.current[1]!], planned } };
    expect(Math.abs(planned[1]!.tStart - s.patches.current[1]!.tStart)).toBeGreaterThan(3600);
    const map = new MapController(defs);
    map.setActive(true);
    map.frame(s, { ...lookAtCamera({ x: 2e8, y: -3e8, z: 9e8 }, { x: 1e8, y: 0, z: 0 }), focusBodyId: a.rootId }, CSS);
    const scene = map.currentScene!;
    expect(scene.ghosts.map((g) => g.id)).toEqual([`${a.moonId}@planned/1`]);
    expect(v3.dist(scene.ghosts[0]!.pos, b.bodyPosition(b.moonId, scene.ghosts[0]!.ut))).toBeLessThan(1);
    // The planned impact lies on the Moon drawn there.
    const impact = scene.markers.find((m) => m.id === 'planned/1/impact')!;
    expect(v3.dist(impact.view, scene.proj.toView(scene.ghosts[0]!.pos))).toBeCloseTo(defs.bodies[a.moonId]!.radius, -1);
  });

  it('+1 orbit moves a node one period later and delete removes it (panel actions)', () => {
    const r = rig();
    clickOrbit(r, 0.4);
    r.map.frame(r.snap, r.camera, CSS);
    const id = r.map.selectedNodeId!;
    const ut0 = r.snap.nodes[0]!.ut;
    const period = r.snap.patches.current[0]!.conic.period!;
    expect(r.map.panelAction('plusOrbit')).toBe(true);
    r.snap = r.sim.snapshot();
    r.map.frame(r.snap, r.camera, CSS);
    expect(r.snap.nodes[0]!.ut).toBeCloseTo(ut0 + period, 6);
    // the node is still drawn on the orbit (placed from the sim's maneuverNode marker)
    expect(r.map.currentScene!.nodes.map((n) => n.id)).toEqual([id]);
    expect(r.map.panelSetValue(id, 'prograde', 25)).toBe(true);
    r.snap = r.sim.snapshot();
    expect(r.snap.nodes[0]!.dv.prograde).toBe(25);
    r.map.frame(r.snap, r.camera, CSS);
    expect(r.map.panelAction('minusOrbit')).toBe(true);
    r.snap = r.sim.snapshot();
    expect(r.snap.nodes[0]!.ut).toBeCloseTo(ut0, 6);
    r.map.frame(r.snap, r.camera, CSS);
    expect(r.map.panelState()!.canMinusOrbit).toBe(false);
    expect(r.map.panelAction('delete')).toBe(true);
    r.snap = r.sim.snapshot();
    expect(r.snap.nodes).toHaveLength(0);
  });
});

describe('node panel', () => {
  it('a typed total rescales the burn keeping its direction; a typed time to node sets the node time', () => {
    const r = rig();
    clickOrbit(r, 0.4);
    const id = r.map.selectedNodeId!;
    const refresh = (): void => {
      r.snap = r.sim.snapshot();
      r.map.frame(r.snap, r.camera, CSS);
    };
    const dv = () => r.snap.nodes.find((n) => n.id === id)!.dv;
    refresh();
    expect(r.map.panelSetValue(id, 'total', 10)).toBe(true); // a zero burn becomes prograde
    refresh();
    expect(dv()).toEqual({ prograde: 10, normal: 0, radial: 0 });
    expect(r.map.panelSetValue(id, 'normal', -10)).toBe(true);
    refresh();
    expect(r.map.panelState()!.total).toBeCloseTo(10 * Math.SQRT2, 9);
    expect(r.map.panelSetValue(id, 'total', 5 * Math.SQRT2)).toBe(true);
    refresh();
    expect(dv().prograde).toBeCloseTo(5, 9);
    expect(dv().normal).toBeCloseTo(-5, 9);
    expect(dv().radial).toBe(0);
    expect(r.map.panelSetValue(id, 'total', -1)).toBe(false);
    expect(r.map.panelSetValue(id, 'timeTo', 600)).toBe(true);
    refresh();
    expect(r.snap.nodes.find((n) => n.id === id)!.ut).toBeCloseTo(r.snap.ut + 600, 6);
    expect(r.map.panelState()!.timeTo).toBeCloseTo(600, 6);
    expect(r.map.panelSetValue(id, 'timeTo', -5)).toBe(false);
    expect(r.map.panelSetValue(id, 'ut', r.snap.ut - 1)).toBe(false);
  });

  it('wherever on the orbit a burn is planned, the panel leaves the instruments free', () => {
    const r = rig();
    // The flight display round the map: clock and orbit, height, the navball with its buttons, the guide, the switches at the top.
    const hud = [
      [10, 10, 184, 228], [554, 10, 172, 68], [383, 516, 515, 197], [751, 542, 150, 65], [10, 498, 288, 180], [1068, 11, 202, 21],
    ].map(([x, y, width, height]) => ({ x: x!, y: y!, width: width!, height: height! }));
    r.map.setObstacles(hud);
    for (let i = 0; i < 12; i++) {
      clickOrbit(r, 0.04 + i * 0.08);
      r.snap = r.sim.snapshot();
      r.map.frame(r.snap, r.camera, CSS);
      const at = r.map.panelState()!;
      const over = hud.filter((o) => at.x < o.x + o.width && at.x + PANEL_WIDTH_PX > o.x && at.y < o.y + o.height && at.y + PANEL_HEIGHT_PX > o.y);
      expect(over, `burn ${i}, panel at ${at.x},${at.y}`).toEqual([]);
      r.map.panelAction('delete');
      r.snap = r.sim.snapshot();
      r.map.frame(r.snap, r.camera, CSS);
    }
  });

  it('the Moon stays in sight when a burn is planned that leads to it', () => {
    for (const turn of [0, 0.7, 1.4, 2.1, 2.8, 3.5, 4.2, 4.9, 5.6]) {
      const r = rig('lowOrbit', (s) => {
        const body = s.bodies.find((b) => b.id === s.vessels[0]!.bodyId)!;
        const W = s.patches.current[0]!.conic.W;
        const side = v3.anyOrthogonal(W);
        const up = v3.add(v3.scale(side, Math.cos(turn)), v3.scale(v3.cross(W, side), Math.sin(turn)));
        return lookAtCamera(v3.add(body.rRoot, v3.scale(W, 1.4e9)), body.rRoot, (50 * Math.PI) / 180, up);
      });
      const id = r.sim.commands.addNode(r.snap.ut + 1500)!;
      r.snap = r.sim.snapshot();
      r.map.frame(r.snap, r.camera, CSS);
      r.map.selectNode(id);
      r.map.frame(r.snap, r.camera, CSS);
      const at = r.map.panelState()!;
      const moons = r.map.currentScene!.bodies.filter((b) => b.front && b.bodyId !== r.snap.vessels[0]!.bodyId && b.x > 0 && b.x < CSS[0] && b.y > 0 && b.y < CSS[1]);
      expect(moons.length, `turned by ${turn}`).toBeGreaterThan(0);
      for (const m of moons) expect(m.x > at.x && m.x < at.x + PANEL_WIDTH_PX && m.y > at.y && m.y < at.y + PANEL_HEIGHT_PX, `turned by ${turn}: ${m.bodyId} under the panel`).toBe(false);
    }
  });

  it('map labels keep clear of the node panel', () => {
    // The synthetic Moon close-up with node A selected: the impact's label falls where the panel goes.
    const fx = createSyntheticFixture(defs);
    const s = fx.snapshot;
    const map = new MapController(defs);
    map.setActive(true);
    const active = s.vessels.find((v) => v.id === s.activeVesselId)!;
    const moon = s.bodies.find((b) => b.id === fx.moonId)!;
    const dir = v3.normalize(v3.add(moon.orbit!.W, v3.scale(v3.normalize(active.rRoot), -0.35)));
    const cam = { ...orbitCamera(moon.rRoot, Math.atan2(dir.y, dir.x) + 0.6, Math.asin(dir.z), 1.4e8), focusBodyId: fx.moonId };
    const overlapping = (list: ReturnType<MapController['frame']>, rect: { x0: number; y0: number; x1: number; y1: number }): string[] =>
      list!.texts[0].filter((t) => t.x < rect.x1 && t.x + t.text.length * 6.6 > rect.x0 && t.y < rect.y1 && t.y + 15 > rect.y0).map((t) => t.text);
    map.update(s, cam, createFakeSim(defs, { scene: 'lowOrbit' }).commands, pointer({ x: 5, y: 5 }), CSS);
    map.frame(s, cam, CSS);
    map.selectNode(fx.nodeA.id);
    const withPanel = map.frame(s, cam, CSS);
    const st = map.panelState()!;
    const rect = { x0: st.x, y0: st.y, x1: st.x + PANEL_WIDTH_PX, y1: st.y + PANEL_HEIGHT_PX };
    expect(overlapping(withPanel, rect)).toEqual([]);
    // Without the panel the same view does put labels there (the check above is not vacuous).
    map.selectNode(null);
    expect(overlapping(map.frame(s, cam, CSS), rect).length).toBeGreaterThan(0);
  });
});

describe('degenerate trajectories', () => {
  it('a radial patch (p = 0, sim-orbits convention) is drawn as a straight, non-interactive segment', () => {
    const sim = createFakeSim(defs, { scene: 'lowOrbit' });
    const base = sim.snapshot();
    const v = base.vessels[0]!;
    const rHat = v3.normalize(v.r);
    const R = defs.bodies[v.bodyId]!.radius;
    const radial = {
      ...base.patches.current[0]!,
      conic: { ...base.patches.current[0]!.conic, p: 0, e: 1, a: -5e6, P: v3.neg(rHat), period: null },
      nuStart: Math.PI,
      nuEnd: Math.PI,
      endReason: 'impact' as const,
      markers: [
        { kind: 'apoapsis' as const, ut: base.ut + 300, bodyId: v.bodyId, r: v3.scale(rHat, R + 900e3), altitude: 900e3, altitudeAsl: 900e3 },
        { kind: 'impact' as const, ut: base.ut + 900, bodyId: v.bodyId, r: v3.scale(rHat, R), altitude: 0, altitudeAsl: 0 },
      ],
    };
    const s = { ...base, patches: { current: [radial], planned: [] }, nodes: [] };
    const map = new MapController(defs);
    map.setActive(true);
    map.frame(s, lookAtCamera(v3.add(v.rRoot, v3.scale(base.patches.current[0]!.conic.W, 3e6)), v.rRoot), CSS);
    const scene = map.currentScene!;
    const line = scene.lines.find((l) => l.id === 'current/0')!;
    expect(line.count).toBe(2);
    expect(line.patchKey).toBeUndefined();
    for (let i = line.start; i < line.start + 2; i++) {
      expect(Number.isFinite(scene.verts.vx[i]!)).toBe(true);
      expect(Number.isFinite(scene.verts.sx[i]!)).toBe(true);
    }
    expect(scene.markers.every((m) => Number.isFinite(m.x))).toBe(true);
    // Clicking it does not add a node.
    map.update(s, map.currentScene!.camera, sim.commands, pointer({ x: scene.verts.sx[line.start]!, y: scene.verts.sy[line.start]!, pressed: true, released: true }), CSS);
    expect(sim.snapshot().nodes).toHaveLength(0);
  });
});

describe('surface targets and occlusion', () => {
  it('project to the right pixel on the rotating body and hide on the far side', () => {
    const sim = createFakeSim(defs, { scene: 'lowOrbit' });
    const s = sim.snapshot();
    const site = s.surfaceTargets.find((t) => t.kind === 'site')!;
    const body = s.bodies.find((b) => b.id === site.bodyId)!;
    const R = defs.bodies[site.bodyId]!.radius;
    const dir = quat.rotate(body.qFixedToRoot, latLonToDir(site.latitude, site.longitude));
    const map = new MapController(defs);
    map.setActive(true);
    // Above the site: it is at the screen centre and visible.
    map.frame(s, lookAtCamera(v3.add(body.rRoot, v3.scale(dir, R + 2e7)), body.rRoot), CSS);
    const above = map.describe().find((e) => e.kind === 'surfaceTarget' && e.id === site.id)!;
    expect(above.x).toBeCloseTo(640, 6);
    expect(above.y).toBeCloseTo(360, 6);
    expect(above.visible).toBe(true);
    // An oblique view: matches an independent projection of the body-fixed point.
    const cam = lookAtCamera(v3.add(body.rRoot, v3.scale(v3.normalize(v3.add(dir, { x: 0.3, y: -0.2, z: 0.4 })), 3e7)), body.rRoot);
    map.frame(s, cam, CSS);
    const p = map.currentScene!.proj.projectRoot(v3.add(body.rRoot, v3.scale(dir, R)));
    const oblique = map.describe().find((e) => e.kind === 'surfaceTarget' && e.id === site.id)!;
    expect(Math.hypot(oblique.x - p.x, oblique.y - p.y)).toBeLessThan(1e-9);
    // From the antipode: hidden behind the body.
    map.frame(s, lookAtCamera(v3.sub(body.rRoot, v3.scale(dir, R + 2e7)), body.rRoot), CSS);
    const behind = map.describe().find((e) => e.kind === 'surfaceTarget' && e.id === site.id)!;
    expect(behind.visible).toBe(false);
    expect(map.currentScene!.targets.find((t) => t.id === site.id)!.hidden).toBe(1);
    // Recovery zones are drawn as circles of their radius on the sphere.
    const zone = map.currentScene!.lines.find((l) => l.kind === 'recoveryZone')!;
    expect(zone.count).toBeGreaterThan(8);
  });

  it('markers behind the planet are faded out with a soft limb', () => {
    // Camera in the orbit plane on the vessel's side: apoapsis (opposite the vessel) is behind the Earth.
    const r = rig('lowOrbit', (s) => {
      const v = s.vessels[0]!;
      return lookAtCamera(v3.scale(v3.normalize(v.r), 4e7), v3.zero(), 0.8, s.patches.current[0]!.conic.W);
    });
    const scene = r.map.currentScene!;
    const ap = scene.markers.find((m) => m.kind === 'apoapsis')!;
    const pe = scene.markers.find((m) => m.kind === 'periapsis')!;
    expect(ap.hidden).toBe(1);
    expect(pe.hidden).toBe(0);
    expect(el(r.map, 'marker', ap.id).visible).toBe(false);
    expect(el(r.map, 'marker', pe.id).visible).toBe(true);
    // the soft ramp: points just inside the limb are partially hidden (the solid sphere alone: the visible
    // limb of the atmosphere is checked in visualQa.test.ts)
    // (The home body's occluder BY ROLE, by its radius; not "the first of the list", which follows the order of the bodies.)
    const homeOccluder = scene.occluders.find((o) => o.radius === defs.bodies[homeBodyId(defs)]!.radius)!;
    const occ = { ...homeOccluder, vis: homeOccluder.radius };
    const L = Math.hypot(occ.x, occ.y, occ.z);
    const alpha = Math.asin(occ.radius / L);
    const centreDir = v3.normalize(occ);
    const side = v3.normalize(v3.cross(centreDir, { x: 0, y: 1, z: 0 }));
    const behindAt = (pxInside: number) => {
      const a = alpha - pxInside / scene.proj.focal;
      const dir = v3.add(v3.scale(centreDir, Math.cos(a)), v3.scale(side, Math.sin(a)));
      return occlusionWeight(v3.scale(dir, L * 1.5), [occ], scene.proj.focal, 6);
    };
    expect(behindAt(-1)).toBe(0); // outside the limb
    expect(behindAt(3)).toBeCloseTo(0.5, 6); // half-way through the 6 px fade
    expect(behindAt(1)).toBeGreaterThan(0);
    expect(behindAt(1)).toBeLessThan(0.5);
    expect(behindAt(7)).toBe(1);
  });
});

describe('the scene cache and the lens shift (CameraState.lensShift)', () => {
  it('a camera whose only change is the lens shift is another view: the scene is built again about the shifted centre', () => {
    const r = rig();
    const pose = (extra: Partial<CameraState> = {}): CameraState => ({ ...r.camera, ...extra });
    // The same pose in another object is the view that was drawn: the cached scene.
    expect(sameCamera(r.camera, pose())).toBe(true);
    const plain = r.map.sceneFor(r.snap, pose(), CSS);
    expect(r.map.sceneFor(r.snap, pose(), CSS)).toBe(plain);
    expect(plain.proj.cx).toBe(plain.proj.width / 2);
    // No shift stated and a shift of zero are the same view.
    expect(sameCamera(pose(), pose({ lensShift: [0, 0] }))).toBe(true);
    expect(r.map.sceneFor(r.snap, pose({ lensShift: [0, 0] }), CSS)).toBe(plain);
    // The shift alone changes: every other number of the camera is the same, and the picture is not.
    expect(sameCamera(pose(), pose({ lensShift: [0.25, 0] }))).toBe(false);
    expect(sameCamera(pose({ lensShift: [0.25, 0] }), pose({ lensShift: [0.25, -0.1] }))).toBe(false);
    expect(sameCamera(pose({ lensShift: [0.25, -0.1] }), pose({ lensShift: [0.25, -0.1] }))).toBe(true);
    const shifted = r.map.sceneFor(r.snap, pose({ lensShift: [0.25, -0.1] }), CSS);
    expect(shifted).not.toBe(plain);
    expect(shifted.proj.cx).toBeCloseTo((plain.proj.width / 2) * 1.25, 9);
    expect(shifted.proj.cy).toBeCloseTo((plain.proj.height / 2) * 1.1, 9);
    // What is drawn moved with the centre: the vessel's icon stands a quarter of the half width further right.
    const at = (scene: typeof plain): { x: number; y: number } => scene.vessels.find((v) => v.active)!;
    expect(at(shifted).x - at(plain).x).toBeCloseTo(0.25 * (plain.proj.width / 2), 6);
    expect(at(shifted).y - at(plain).y).toBeCloseTo(0.1 * (plain.proj.height / 2), 6);
    // And back: the shift going away is a change as well.
    expect(r.map.sceneFor(r.snap, pose(), CSS)).not.toBe(shifted);
  });
});

describe('a snapshot whose frame has another origin', () => {
  /**
   * The fixture's snapshot (ROOT about the root body, which stands still at the origin) as a session states
   * it about the Moon: every ROOT position minus the Moon's now, and `bodyPosAtEnd` of every patch the place
   * of its body at the end of the patch relative to where the Moon is THEN, zero for a patch about the Moon
   * (`patchesInFrame` of the simulation).
   */
  function aboutTheMoon(fx: ReturnType<typeof createSyntheticFixture>): { snapshot: SimSnapshot; offset: Vec3 } {
    const s = fx.snapshot;
    const offset = v3.neg(s.bodies.find((b) => b.id === fx.moonId)!.rRoot);
    const move = (p: Patch): Patch => ({ ...p, bodyPosAtEnd: p.bodyId === fx.moonId ? v3.zero() : v3.sub(fx.bodyPosition(p.bodyId, p.tEnd), fx.bodyPosition(fx.moonId, p.tEnd)) });
    const snapshot: SimSnapshot = {
      ...s,
      frame: { epoch: 1, origin: { kind: 'body', bodyId: fx.moonId }, rebase: null, previous: [] },
      bodies: s.bodies.map((b) => ({ ...b, rRoot: v3.add(b.rRoot, offset) })),
      vessels: s.vessels.map((v) => ({ ...v, rRoot: v3.add(v.rRoot, offset) })),
      patches: { current: s.patches.current.map(move), planned: s.patches.planned.map(move) },
    };
    return { snapshot, offset };
  }

  const drawn = (s: SimSnapshot, camera: CameraState): MapScene => {
    const map = new MapController(defs);
    map.setActive(true);
    map.frame(s, camera, CSS);
    return map.currentScene!;
  };
  const ends = (scene: MapScene, id: string): { x0: number; y0: number; x1: number; y1: number } => {
    const l = scene.lines.find((x) => x.id === id)!;
    const i = l.start + l.count - 1;
    return { x0: scene.verts.sx[l.start]!, y0: scene.verts.sy[l.start]!, x1: scene.verts.sx[i]!, y1: scene.verts.sy[i]! };
  };

  it('the picture is the same as about the root body', () => {
    const fx = createSyntheticFixture(defs);
    const { snapshot, offset } = aboutTheMoon(fx);
    const camera = { ...lookAtCamera({ x: 2e8, y: -3e8, z: 9e8 }, { x: 1e8, y: 0, z: 0 }), focusBodyId: fx.rootId };
    const root = drawn(fx.snapshot, camera);
    const moon = drawn(snapshot, { ...camera, positionRoot: v3.add(camera.positionRoot, offset) });
    expect(moon.ghosts.map((g) => g.id)).toEqual(root.ghosts.map((g) => g.id));
    expect(v3.dist(moon.ghosts[0]!.pos, v3.add(root.ghosts[0]!.pos, offset))).toBeLessThan(1e-3);
    const trajectories = root.lines.filter((l) => l.id.startsWith('current/') || l.id.startsWith('planned/')).map((l) => l.id);
    expect(trajectories.length).toBeGreaterThanOrEqual(4);
    for (const line of trajectories) {
      const a = ends(root, line);
      const b = ends(moon, line);
      expect(Math.hypot(a.x0 - b.x0, a.y0 - b.y0), `${line} start`).toBeLessThan(1e-3);
      expect(Math.hypot(a.x1 - b.x1, a.y1 - b.y1), `${line} end`).toBeLessThan(1e-3);
    }
  });
});
