/**
 * THE PRESENTATION VESSEL (the lead's decision of 2026-12-03): `presentationVessel`
 * of src/sim/view (exported by src/session) states a vehicle of the library standing on a pad as a vessel
 * snapshot, for the menu's turntable on the universe with nobody in it. It is held against the vessel a
 * session states of the same vehicle on the same pad: the same members with the same types, the same parts,
 * the same pose. And the consumers the contract names leave it out: the audio model and the map's scene.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { parseAudioConfig } from '@/audio/config';
import { SoundModel } from '@/audio/model';
import { buildAudioListener } from '@/camera/listener';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { SceneBuilder } from '@/map/scene';
import { createLocalSession, presentationVessel, presentationVesselId, PRESENTATION_PIECE_GAP, stagePieces } from '@/session';
import { active, controls, flatTerrain, loadLibrary } from './fixtures';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

/** The members of a value with their types, by path (arrays by their first element): what a reader of a snapshot relies on. */
function shape(value: unknown, at = '', out = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(value)) {
    out.set(at, 'array');
    if (value.length > 0) shape(value[0], `${at}[]`, out);
  } else if (value !== null && typeof value === 'object') {
    out.set(at, 'object');
    for (const [k, x] of Object.entries(value)) shape(x, `${at}.${k}`, out);
  } else out.set(at, value === null ? 'null' : typeof value);
  return out;
}
function nonFinite(value: unknown, at = ''): string[] {
  if (typeof value === 'number') return Number.isFinite(value) ? [] : [`${at} = ${value}`];
  if (Array.isArray(value)) return value.flatMap((x, i) => nonFinite(x, `${at}[${i}]`));
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([k, x]) => nonFinite(x, `${at}.${k}`));
  return [];
}
const bodyOf = (s: SimSnapshot, id: string) => s.bodies.find((b) => b.id === id)!;

async function onThePad(): Promise<{ s: SimSnapshot; real: VesselSnapshot }> {
  const sim = createLocalSession(defs, 'lunar-direct', { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }) });
  await sim.ready;
  const s = sim.peek();
  sim.dispose();
  return { s, real: active(s) };
}

describe('presentationVessel(defs, vehicleId, { body, site, pad })', () => {
  it("is the vessel a session states of the same vehicle on the same pad, member for member: the same members and types, the same parts in the same poses, the same place and attitude; and says what it is: presentation, not controllable, nobody at the helm", async () => {
    const { s, real } = await onThePad();
    const sc = defs.scenarios['lunar-direct']!;
    const p = presentationVessel(defs, sc.vehicle, { body: bodyOf(s, real.bodyId), site: sc.site, pad: sc.pad! });
    expect(p).toMatchObject({ id: presentationVesselId(sc.vehicle), presentation: true, controllable: false, vehicleId: sc.vehicle, name: defs.vehicles[sc.vehicle]!.name, bodyId: real.bodyId, tier: 'full', situation: 'prelaunch', translationMode: 'landed', presence: 'solid', timeOffset: 0, thrust: 0 });
    expect(p.helm).toMatchObject({ accountId: null, callsign: null });
    expect(nonFinite(p)).toEqual([]);
    // WHATEVER A SESSION'S VESSEL SNAPSHOT IS, IT IS: every member a session states, with the same type (and one more, the flag).
    // (But the stage figures: delta-v and thrust-to-weight "now" are of an environment, and it has none; its craft lists no stages.)
    const mine = shape(p);
    const theirs = shape(real);
    expect(p.crafts.map((c) => c.staging.stages)).toEqual(real.crafts.map(() => []));
    expect([...theirs.keys()].filter((k) => !mine.has(k) && !k.startsWith('.crafts[].staging.stages[]'))).toEqual([]);
    expect([...mine.keys()].filter((k) => !theirs.has(k))).toEqual(['.presentation']);
    expect([...theirs].filter(([k, t]) => mine.get(k) !== t && !(k === '.helm.accountId' || k === '.helm.callsign' || k.startsWith('.crafts[].staging.stages[]')))).toEqual([]);
    // The same stack: every part, in order, with its definition and its pose in the vessel; the same craft block.
    expect(p.parts.map((x) => [x.instanceId, x.def])).toEqual(real.parts.map((x) => [x.instanceId, x.def]));
    expect(p.parts.map((x) => [x.localPos, x.localRot])).toEqual(real.parts.map((x) => [x.localPos, x.localRot]));
    expect(p.crafts.map((c) => [c.vehicleId, c.name === undefined])).toEqual(real.crafts.map((c) => [c.vehicleId, c.name === undefined]));
    expect(p.mass).toBeCloseTo(real.mass, 6);
    expect(p.boundingRadius).toBeCloseTo(real.boundingRadius, 9);
    // On the pad's mount, in the pad's frame: where the session's craft stands, as it stands.
    // (Within a millimetre: the session places its craft by the body's orientation at the tick, the snapshot states the body's presented one.)
    expect(v3.dist(p.r, real.r)).toBeLessThan(1e-3);
    expect(v3.dist(p.rRoot, real.rRoot)).toBeLessThan(1e-3);
    expect(v3.dist(p.v, real.v)).toBeLessThan(1e-6);
    expect(Math.abs(p.q.x * real.q.x + p.q.y * real.q.y + p.q.z * real.q.z + p.q.w * real.q.w)).toBeGreaterThan(1 - 1e-10);
    // A pure function: asked again it states the same, and the library is as it was.
    expect(presentationVessel(defs, sc.vehicle, { body: bodyOf(s, real.bodyId), site: sc.site, pad: sc.pad! })).toEqual(p);
  });

  it('every presentable pad and vehicle: another pad of the site is another place; an unknown vehicle, site or pad and a body that is not the site\'s are refused by name', async () => {
    const { s, real } = await onThePad();
    const sc = defs.scenarios['lunar-direct']!;
    const body = bodyOf(s, real.bodyId);
    const other = defs.sites[sc.site]!.pads.find((x) => x.id !== sc.pad)!.id;
    const there = presentationVessel(defs, sc.vehicle, { body, site: sc.site, pad: other });
    expect(v3.dist(there.r, real.r)).toBeGreaterThan(100);
    for (const id of Object.keys(defs.vehicles)) expect(nonFinite(presentationVessel(defs, id, { body, site: sc.site, pad: sc.pad! })), id).toEqual([]);
    expect(() => presentationVessel(defs, 'no-such-rocket', { body, site: sc.site, pad: sc.pad! })).toThrow(/unknown vehicle "no-such-rocket"/);
    expect(() => presentationVessel(defs, sc.vehicle, { body, site: 'nowhere', pad: sc.pad! })).toThrow(/unknown site "nowhere"/);
    expect(() => presentationVessel(defs, sc.vehicle, { body, site: sc.site, pad: 'lc-99' })).toThrow(/has no pad "lc-99"/);
    expect(() => presentationVessel(defs, sc.vehicle, { body: bodyOf(s, 'moon'), site: sc.site, pad: sc.pad! })).toThrow(/the body snapshot is of "moon"/);
  });

  it('explode in 0..1 draws the stage pieces apart along the stack\'s axis: the lowest piece stays, each piece above is lifted by its rank times a tenth of the stack\'s height, in proportion', async () => {
    const { s, real } = await onThePad();
    const sc = defs.scenarios['lunar-direct']!;
    const at = { body: bodyOf(s, real.bodyId), site: sc.site, pad: sc.pad! };
    const whole = presentationVessel(defs, sc.vehicle, at);
    const { pieceOf, pieces } = stagePieces(defs, sc.vehicle);
    expect(pieces).toBeGreaterThan(2);
    expect(new Set(pieceOf.values()).size).toBe(pieces);
    let low = 0;
    let high = 0;
    for (const x of whole.parts) {
      const b = defs.parts[x.def]!.bounds;
      low = Math.min(low, x.localPos.y + b.yMin);
      high = Math.max(high, x.localPos.y + b.yMax);
    }
    const gap = (high - low) * PRESENTATION_PIECE_GAP;
    for (const k of [0.5, 1, 7]) {
      const apart = presentationVessel(defs, sc.vehicle, at, { explode: k });
      const share = Math.min(1, k);
      apart.parts.forEach((x, i) => {
        const base = whole.parts[i]!;
        expect(x.localPos.y - base.localPos.y, x.instanceId).toBeCloseTo(pieceOf.get(x.instanceId)! * gap * share, 9);
        expect([x.localPos.x, x.localPos.z, x.localRot]).toEqual([base.localPos.x, base.localPos.z, base.localRot]);
      });
      // Nothing but the parts' places along the axis moved.
      expect({ ...apart, parts: [] }).toEqual({ ...whole, parts: [] });
    }
    expect(presentationVessel(defs, sc.vehicle, at, { explode: 0 })).toEqual(whole);
    expect(presentationVessel(defs, sc.vehicle, at, { explode: -3 })).toEqual(whole);
  });
});

describe('the consumers the contract names ignore a vessel with presentation: true', () => {
  /** A session in flight (the engines burning), and beside its snapshot the same one with a second, equally loud vessel 300 m away. */
  async function scene(): Promise<{ base: SimSnapshot; withIt: (presentation: boolean) => SimSnapshot; camera: CameraState }> {
    const sim = createLocalSession(defs, 'lunar-direct', { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }) });
    await sim.ready;
    sim.setControls(controls({ throttle: 1 }));
    sim.commands.stage();
    for (let k = 0; k < 600; k++) sim.step();
    const base = sim.snapshot();
    sim.dispose();
    const real = active(base);
    expect(real.thrust).toBeGreaterThan(0);
    const beside = (presentation: boolean): VesselSnapshot => ({ ...real, id: presentationVesselId(real.vehicleId), name: 'On the turntable', controllable: false, rRoot: v3.add(real.rRoot, { x: 300, y: 0, z: 0 }), ...(presentation ? { presentation: true } : {}) });
    const camera = { mode: 'chase', kind: 'external', positionRoot: v3.add(real.rRoot, { x: 0, y: 0, z: 120 }), qViewToRoot: quat.identity(), fovY: 0.8, insideVesselId: null, focusVesselId: real.id, focusBodyId: real.bodyId, exposureCompensation: 0, minEv100: null, fillLight: 0 } as unknown as CameraState;
    return { base, withIt: (presentation) => ({ ...base, vessels: [...base.vessels, beside(presentation)] }), camera };
  }

  it('THE AUDIO MODEL: what is heard with a presentation vessel in the snapshot is what is heard without it; the same vessel without the flag is heard', async () => {
    const { base, withIt, camera } = await scene();
    const config = parseAudioConfig(defs);
    const hear = (s: SimSnapshot) => new SoundModel(config, defs).update({ snapshot: s, listener: buildAudioListener(defs, s, camera), realDt: 1 / 60, warpFactor: 1, paused: false });
    const alone = hear(base);
    expect(JSON.stringify(hear(withIt(true)))).toBe(JSON.stringify(alone));
    expect(JSON.stringify(hear(withIt(false)))).not.toBe(JSON.stringify(alone));
    // With nothing in view but the turntable's vessel (the menu on the empty universe) it is silence, as without it.
    const menu: SimSnapshot = { ...base, vessels: [withIt(true).vessels.at(-1)!], activeVesselId: null, followedVesselId: null };
    const nobody: SimSnapshot = { ...menu, vessels: [] };
    expect(JSON.stringify(hear(menu))).toBe(JSON.stringify(hear(nobody)));
  });

  it("THE MAP'S SCENE: no item and no orbit of a presentation vessel; the same vessel without the flag is an item", async () => {
    const { base, withIt, camera } = await scene();
    const labels = new Proxy({}, { get: () => () => ({ label: [], details: [] }) }) as ConstructorParameters<typeof SceneBuilder>[1];
    const view = { ...camera, mode: 'map', kind: 'map' } as unknown as CameraState;
    const build = (s: SimSnapshot, debrisOrbits: boolean) => new SceneBuilder(defs, labels).build(s, view, { width: 1280, height: 720, pxScale: 1 }, { atIntercept: false, debrisOrbits, highlightVesselId: null });
    const id = presentationVesselId(active(base).vehicleId);
    for (const debrisOrbits of [false, true]) {
      const alone = build(base, debrisOrbits);
      const shown = build(withIt(true), debrisOrbits);
      expect(shown.vessels.map((v) => v.vesselId)).toEqual(alone.vessels.map((v) => v.vesselId));
      expect(shown.vessels.some((v) => v.vesselId === id)).toBe(false);
      expect(shown.lines.length).toBe(alone.lines.length);
      expect(build(withIt(false), debrisOrbits).vessels.some((v) => v.vesselId === id)).toBe(true);
    }
  });
});
