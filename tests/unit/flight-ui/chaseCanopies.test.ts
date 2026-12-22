/**
 * THE CHASE VIEW FRAMES WHAT THE CRAFT IS, IN THE FREE AREA OF THE PICTURE (flight-view rounds 1 and 2; the lead's
 * finding 3, then round 2's item 1: under the reefed mains the canopies left the top of the frame, half behind the
 * altitude panel). The rule (src/camera/chaseSubject.ts, chaseRig.ts): with canopies out the subject is the capsule
 * and its canopies as drawn (bounded from the effects' canopy style), eased in as they open, across from the drogues
 * to the mains, and back at the splash; it is fitted into the free area the page states (the HUD's rectangle between
 * its top plates and its bottom housing) with CHASE_FREE_MARGIN; the pilot's zoom stays a factor on the default
 * distance. Since THE FLIGHT's LAW (2026-12-15, chaseLaw.test.ts) the craft alone is framed in the free area as well.
 *
 * The canopies checked are the canopies AS THE EFFECTS DRAW THEM: src/render/vfx/canopyModel.ts' meridian at the
 * inflation, placed as src/render/vfx/chutes.ts places a cluster (its cluster angle, its slack), every point of
 * every canopy's cloth projected with the camera's lens shift.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { CameraInput, CameraState } from '@/core/contracts/render';
import type { DefLibrary } from '@/core/contracts/defs';
import type { ModuleState, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { getSection, loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { chaseSubject, createChaseRig, vesselComRoot, vesselRadiusAboutCom, type ChaseFreeArea } from '@/camera';
import { canopyProfile, canopyRadius, clusterAngle } from '@/render/vfx/canopyModel';
import type { CanopyStyleDef } from '@/render/vfx/data';
import { labVehicleParts, tagLabVehicle, withLabVehicle } from '../../../tests/support/labVehicle';

let defs: DefLibrary;
let base: SimSnapshot;
beforeAll(async () => {
  defs = withLabVehicle(await loadDefs(fsDefSource()));
  base = tagLabVehicle(createFakeSim(defs, { scene: 'chutes', parts: labVehicleParts(defs) }).snapshot());
});

const CAPSULE = 'kestrel-capsule';
const IDLE: CameraInput = { yaw: 0, pitch: 0, zoom: 1 };
const DT = 1 / 60;

type Chute = { state: 'reefed' | 'full' | 'cut'; inflation: number };
type Chutes = { drogue?: Chute; main?: Chute };

/** The chutes scene's vessel as the capsule alone, its parachute modules in the given states (lines along the capsule's apex), `t` seconds on its fall. */
function capsule(chutes: Chutes, t = 0, situation: VesselSnapshot['situation'] = 'flying'): SimSnapshot {
  const def = defs.parts[CAPSULE]!;
  const modules: ModuleState[] = def.modules.map((m): ModuleState => {
    if (m.type !== 'parachute') return { type: 'light', on: false };
    const c = chutes[m.mode];
    return { type: 'parachute', state: c ? c.state : 'stowed', inflation: c ? c.inflation : 0, deployAge: c ? 1 : -1, envelope: 'safe', lineDir: { x: 0, y: 1, z: 0 } };
  });
  const v0 = base.vessels.find((x) => x.id === base.activeVesselId)!;
  const part = { ...v0.parts[0]!, def: CAPSULE, localPos: v3.zero(), localRot: quat.identity(), modules };
  // Falling at 8 m/s along the local vertical.
  const down = v3.normalize(v3.neg(v0.r));
  const v: VesselSnapshot = { ...v0, parts: [part], comLocal: { x: 0, y: 1, z: 0 }, boundingRadius: 3.2, situation, rRoot: v3.addScaled(v0.rRoot, down, 8 * t), r: v3.addScaled(v0.r, down, 8 * t) };
  return { ...base, vessels: [v, ...base.vessels.filter((x) => x.id !== v0.id)] };
}

/** Picture coordinates (NDC: x right, y up, -1..1), the lens shift included, for a picture of `aspect`. */
function project(c: CameraState, p: Vec3, aspect: number): { x: number; y: number } {
  const q = quat.rotateInv(c.qViewToRoot, v3.sub(p, c.positionRoot));
  if (q.z >= 0) return { x: Infinity, y: Infinity };
  const t = Math.tan(c.fovY / 2);
  const shift = c.lensShift ?? [0, 0];
  return { x: q.x / (-q.z * t * aspect) + shift[0], y: q.y / (-q.z * t) + shift[1] };
}

/** The free rectangle in NDC. */
function ndcOf(a: ChaseFreeArea): { left: number; right: number; top: number; bottom: number } {
  return { left: (2 * a.x0) / a.width - 1, right: (2 * a.x1) / a.width - 1, top: 1 - (2 * a.y0) / a.height, bottom: 1 - (2 * a.y1) / a.height };
}

/** Every point of the drawn canopies of `mode` (the cloth's meridian at 33 samples x 16 azimuths, each canopy of the cluster), ROOT. */
function canopyPoints(s: SimSnapshot, mode: 'drogue' | 'main'): Vec3[] {
  const v = s.vessels[0]!;
  const md = defs.parts[CAPSULE]!.modules.find((m) => m.type === 'parachute' && m.mode === mode)!;
  if (md.type !== 'parachute') throw new Error('not a parachute');
  const st = v.parts[0]!.modules.find((m, i) => m.type === 'parachute' && defs.parts[CAPSULE]!.modules[i] === md)!;
  if (st.type !== 'parachute') throw new Error('no state');
  const style = getSection<{ parachutes: Record<string, CanopyStyleDef> }>(defs, 'visuals/plumes').parachutes[mode]!;
  const R = md.canopyDiameter / 2;
  const prof = canopyProfile(style, st.inflation);
  const rp = R * canopyRadius(style, st.inflation);
  const t = Math.min(1, Math.max(0, (st.inflation - 0.02) / 0.38));
  const slack = 1 - 0.75 * t * t * (3 - 2 * t);
  const alpha = clusterAngle(style, md.count, rp * (1.22 + 0.25 * slack), md.lineLength) * 1.03;
  const toRoot = (p: Vec3): Vec3 => v3.add(v.rRoot, quat.rotate(v.q, p));
  const attach = v3.fromTuple(md.attach);
  const c = { x: 0, y: 1, z: 0 };
  const e1 = { x: 1, y: 0, z: 0 };
  const e2 = v3.cross(c, e1);
  const out: Vec3[] = [];
  for (let k = 0; k < md.count; k++) {
    const psi = (2 * Math.PI * k) / md.count;
    const lateral = v3.add(v3.scale(e1, Math.cos(psi)), v3.scale(e2, Math.sin(psi)));
    const Y = v3.normalize(v3.add(v3.scale(c, Math.cos(alpha)), v3.scale(lateral, Math.sin(alpha))));
    const X = v3.normalize(v3.reject(e1, Y));
    const Z = v3.cross(X, Y);
    const origin = v3.addScaled(attach, Y, md.lineLength);
    for (let i = 0; i < prof.r.length; i++) {
      for (let a = 0; a < 16; a++) {
        const th = (2 * Math.PI * a) / 16;
        const r = prof.r[i]! * R;
        out.push(toRoot(v3.add(origin, v3.add(v3.scale(X, r * Math.cos(th)), v3.add(v3.scale(Y, prof.y[i]! * R), v3.scale(Z, r * Math.sin(th)))))));
      }
    }
  }
  return out;
}

/** The capsule's own sphere's extreme points about its centre of mass (along the picture's axes), ROOT. */
function capsulePoints(s: SimSnapshot, c: CameraState): Vec3[] {
  const v = s.vessels[0]!;
  const r = vesselRadiusAboutCom(defs, v) ?? v.boundingRadius;
  const com = vesselComRoot(v);
  const right = quat.rotate(c.qViewToRoot, { x: 1, y: 0, z: 0 });
  const up = quat.rotate(c.qViewToRoot, { x: 0, y: 1, z: 0 });
  return [com, v3.addScaled(com, up, r), v3.addScaled(com, up, -r), v3.addScaled(com, right, r), v3.addScaled(com, right, -r)];
}

/** The 16:9 pictures of the round (1280 x 720 and 2560 x 1440: the HUD's layout is the same share of both) and a 5:4 one, where the width bounds. */
const AREAS: Record<string, ChaseFreeArea> = {
  '2560x1440': { width: 2560, height: 1440, x0: 388, y0: 155, x1: 2172, y1: 1031 },
  '1280x720': { width: 1280, height: 720, x0: 194, y0: 78, x1: 1086, y1: 515 },
  '1280x1024': { width: 1280, height: 1024, x0: 194, y0: 78, x1: 1086, y1: 819 },
};

/** Fly the rig for `seconds` with the capsule under `chutes` (after `lead` seconds alone), and return the last frame. */
function settle(area: ChaseFreeArea | null, chutes: Chutes, seconds = 6): { s: SimSnapshot; c: CameraState } {
  const rig = createChaseRig({ defs, freeArea: () => area });
  rig.activate(null, capsule({}, 0));
  let last: { s: SimSnapshot; c: CameraState } | null = null;
  const n = Math.round(seconds / DT);
  for (let i = 0; i < n; i++) {
    const s = capsule(chutes, i * DT);
    last = { s, c: rig.update(s, IDLE, DT) };
  }
  return last!;
}

describe('the chase view frames the craft and its canopies in the free area of the picture', () => {
  it('the subject: the capsule alone, larger with the drogues, larger again with the mains, the capsule alone at the splash', () => {
    const r = (s: SimSnapshot): number => vesselRadiusAboutCom(defs, s.vessels[0]!) ?? s.vessels[0]!.boundingRadius;
    const none = capsule({});
    expect(chaseSubject(defs, none.vessels[0]!, r(none))).toMatchObject({ factor: 1, canopies: 0 });
    const dr = capsule({ drogue: { state: 'full', inflation: 1 } });
    const drogues = chaseSubject(defs, dr.vessels[0]!, r(dr));
    const mn = capsule({ drogue: { state: 'cut', inflation: 0 }, main: { state: 'full', inflation: 1 } });
    const mains = chaseSubject(defs, mn.vessels[0]!, r(mn));
    expect(drogues.canopies).toBe(1);
    expect(drogues.factor).toBeGreaterThan(3);
    expect(mains.factor).toBeGreaterThan(2 * drogues.factor);
    const up = quat.rotate(mn.vessels[0]!.q, { x: 0, y: 1, z: 0 });
    expect(v3.dot(v3.normalize(mains.offset), up)).toBeGreaterThan(0.99);
    const splashed = capsule({ main: { state: 'full', inflation: 1 } }, 0, 'splashed');
    expect(chaseSubject(defs, splashed.vessels[0]!, r(splashed))).toMatchObject({ factor: 1, canopies: 0 });
  });

  const STATES: [string, Chutes, 'drogue' | 'main'][] = [
    ['the drogues reefed (0.4)', { drogue: { state: 'reefed', inflation: 0.4 } }, 'drogue'],
    ['the drogues full', { drogue: { state: 'full', inflation: 1 } }, 'drogue'],
    ['the mains streaming (0.02)', { drogue: { state: 'cut', inflation: 0 }, main: { state: 'reefed', inflation: 0.02 } }, 'main'],
    ['the mains reefed (0.08: THE PICTURE THAT MISSED)', { drogue: { state: 'cut', inflation: 0 }, main: { state: 'reefed', inflation: 0.08 } }, 'main'],
    ['the mains reefed (0.3)', { drogue: { state: 'cut', inflation: 0 }, main: { state: 'reefed', inflation: 0.3 } }, 'main'],
    ['the mains full', { drogue: { state: 'cut', inflation: 0 }, main: { state: 'full', inflation: 1 } }, 'main'],
  ];
  for (const [pic, area] of Object.entries(AREAS)) {
    for (const [name, chutes, mode] of STATES) {
      it(`${pic}, ${name}: every drawn point of the canopies and the capsule inside the free area`, () => {
        const { s, c } = settle(area, chutes);
        const f = ndcOf(area);
        const aspect = area.width / area.height;
        let worst = { margin: Infinity, at: '' };
        for (const [what, pts] of [['canopies', canopyPoints(s, mode)], ['capsule', capsulePoints(s, c)]] as const) {
          for (const p of pts) {
            const q = project(c, p, aspect);
            const m = Math.min(q.x - f.left, f.right - q.x, q.y - f.bottom, f.top - q.y);
            if (m < worst.margin) worst = { margin: m, at: `${what} ${JSON.stringify(q)}` };
          }
        }
        expect(worst.margin, `the closest point to the free area's edge (${worst.at}; free ${JSON.stringify(f)})`).toBeGreaterThan(0);
        // ...and the subject fills a fair part of it (not lost small in the middle).
        const ys = canopyPoints(s, mode).map((p) => project(c, p, aspect).y);
        const span = Math.max(...ys) - Math.min(...capsulePoints(s, c).map((p) => project(c, p, aspect).y));
        expect(span / (f.top - f.bottom), 'the subject spans at least half the free area\'s height').toBeGreaterThan(0.5);
      });
    }
  }

  it('THE FLIGHT\'S LAW (2026-12-15): the craft alone is framed in the free area too (the view axis at its centre); a rig without a free area keeps no lens shift', () => {
    const area = AREAS['2560x1440']!;
    const a = createChaseRig({ defs, freeArea: () => area });
    const b = createChaseRig({ defs });
    a.activate(null, capsule({}, 0));
    b.activate(null, capsule({}, 0));
    const f = ndcOf(area);
    let ca: CameraState | null = null;
    for (let i = 0; i < 120; i++) {
      const s = capsule({}, i * DT);
      ca = a.update(s, IDLE, DT);
      expect(b.update(s, IDLE, DT).lensShift).toBeUndefined();
    }
    expect(ca!.lensShift![0]).toBeCloseTo((f.left + f.right) / 2, 6);
    expect(ca!.lensShift![1]).toBeCloseTo((f.top + f.bottom) / 2, 6);
  });

  it('eased in without a jump and back at the splash; her zoom stays a factor', () => {
    const area = AREAS['2560x1440']!;
    const rig = createChaseRig({ defs, freeArea: () => area });
    const seq: { s: SimSnapshot; c: CameraState }[] = [];
    let t = 0;
    const run = (seconds: number, at: (t: number) => SimSnapshot, input: CameraInput = IDLE): void => {
      const n = Math.round(seconds / DT);
      for (let i = 0; i < n; i++) {
        t += DT;
        const s = at(t);
        seq.push({ s, c: rig.update(s, input, DT) });
      }
    };
    rig.activate(null, capsule({}, 0));
    run(1, (t) => capsule({}, t));
    run(0.25, (t) => capsule({}, t), { ...IDLE, zoom: 1.02 });
    run(1, (t) => capsule({}, t));
    const zoom = rig.offsets.zoom;
    expect(zoom).toBeGreaterThan(1.05);
    const deployAt = seq.length;
    const t0 = t;
    const drogue = (t: number): Chute => (t - t0 < 4 ? { state: 'reefed', inflation: 0.4 } : { state: 'full', inflation: Math.min(1, 0.4 + 0.4 * (t - t0 - 4)) });
    run(7, (t) => capsule({ drogue: drogue(t) }, t));
    expect(rig.offsets.zoom).toBeCloseTo(zoom, 9);
    const t1 = t;
    const main = (t: number): Chute => (t - t1 < 6 ? { state: 'reefed', inflation: 0.08 } : t - t1 < 12 ? { state: 'reefed', inflation: 0.3 } : { state: 'full', inflation: Math.min(1, 0.3 + 0.25 * (t - t1 - 12)) });
    run(16, (t) => capsule({ drogue: { state: 'cut', inflation: 0 }, main: main(t) }, t));
    expect(rig.subject.factor).toBeGreaterThan(8);
    expect(rig.offsets.zoom).toBeCloseTo(zoom, 9);
    // The splash: the canopies collapse; the view eases back to the capsule within three seconds.
    run(3, (t) => capsule({ main: { state: 'full', inflation: 1 } }, t, 'splashed'));
    expect(rig.subject.factor).toBeLessThan(1.1);
    expect(v3.len(rig.subject.offset)).toBeLessThan(1);
    const f = ndcOf(area);
    expect(seq[seq.length - 1]!.c.lensShift![1], 'the view axis at the free area\'s centre (the law)').toBeCloseTo((f.top + f.bottom) / 2, 6);
    // No jump anywhere: the eye relative to the capsule moves smoothly (no frame's step beyond 2.2 times its
    // neighbours' plus a centimetre), and the first frame after the deploy barely moves.
    const rel = (i: number): Vec3 => v3.sub(seq[i]!.c.positionRoot, vesselComRoot(seq[i]!.s.vessels[0]!));
    const steps: number[] = [];
    for (let i = 1; i < seq.length; i++) steps.push(v3.dist(rel(i - 1), rel(i)));
    for (let i = 1; i < steps.length - 1; i++) expect(steps[i]!, `frame ${i}`).toBeLessThanOrEqual(2.2 * Math.max(steps[i - 1]!, steps[i + 1]!) + 0.01);
    expect(steps[deployAt - 1]!).toBeLessThan(0.05);
  });
});
