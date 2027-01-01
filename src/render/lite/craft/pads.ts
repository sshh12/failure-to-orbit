/**
 * Launch pads for a phone: the structures of a pad as things (things.ts). Near by, a tower is a thing of its own and what is small
 * round it one together; a pad far off is one thing. A tower's arms follow the vessel on the pad, its lamps the Sun.
 */
import type { DefLibrary, LaunchSiteDef, PadDef } from '@/core/contracts/defs';
import type { BodyPose, FrameContext, RenderFeature } from '@/core/contracts/render';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat, type Quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { armFit } from '../../vehicle/site/armFit';
import { inGroundTone, regionGravelAlbedo, type MaterialSetRegions } from '../../vehicle/site/groundTone';
import type { SiteState, SiteVisual } from '../../vehicle/site/types';
import type { LookStore } from '../../shared/looks';
import type { LiteMeshes } from '../meshes';
import type { GeneratedLooks } from './generated';
import { posedAt, setPose, type DrawnPart, type DrawnThing, type Posed, type ThingDrawer, type ThingStats } from './things';
import { ballRound } from './vessels';

/** From this far a pad is in the scene, m: the tallest tower is a few pixels there. */
const REACH = 30_000;
/** Lamps light the ground of pads as near as this, m. */
const LAMP_REACH = 8_000;
/** Near by, so many of the largest structures of a pad are things of their own, where their balls are at least so large, m. */
const LARGEST = 10;
const LARGE = 18;
/** Pads further off than so many of their radii are one thing; nearer than the other number they come apart again. */
const TOGETHER_FROM = 4;
const APART_FROM = 3;
/** Seconds the arms of a tower and the one of its crew take. */
const ARMS_SECONDS = 3.5;
const CREW_ARM_SECONDS = 6;
/** Texels of the shadow map finer than this resolve the members of a lattice, m; above it a stand-in casts for them. */
const LATTICE_TEXEL = 0.1;
const SHADOW_TEXELS = 1024;

export interface LitePads extends RenderFeature {
  readonly stats: ThingStats & { building: number };
  /** Resolves when the structures of a site's pads can be seen; without a pad: of all its pads, without a site: of all sites. */
  askTextures(siteId?: string, padId?: string): Promise<void>;
}

interface Pad {
  site: LaunchSiteDef;
  pad: PadDef;
  /** In the axes of its body. */
  centre: Vec3;
  up: Vec3;
  east: Vec3;
  north: Vec3;
  structures: { look: string; drawn: DrawnPart; visual: SiteVisual | null }[];
  asked: boolean;
  radius: number;
  /** Every structure's look and pose is in. */
  whole: boolean;
  together: boolean;
  things: DrawnThing[];
  state: SiteState;
  /** What the structures were posed for. */
  posedFor: string;
}

export function createLitePads(defs: DefLibrary, assetsUrl: string, looks: LookStore, generated: GeneratedLooks, drawer: ThingDrawer, meshes: LiteMeshes, tones: Map<string, Vec3Tuple | null>, report: (message: string) => void): LitePads {
  const pads: Pad[] = [];
  let lastUt = NaN;
  let toned = false;
  const stats = Object.assign(drawer.stats, { building: 0 });

  const framed = (site: LaunchSiteDef, pad: PadDef): Pad => {
    const at = padLocationOf(site, pad.id);
    if (typeof at.padElevation !== 'number') throw new Error(`site "${site.id}", pad "${pad.id}": its elevation is not resolved`);
    const up = latLonToDir(at.latDeg * DEG, at.lonDeg * DEG);
    const across = v3.cross({ x: 0, y: 0, z: 1 }, up);
    const east = v3.lenSq(across) < 1e-12 ? { x: 0, y: 1, z: 0 } : v3.normalize(across);
    const north = v3.cross(up, east);
    const structures = pad.structures.map((s, i) => {
      const h = s.headingDeg * DEG;
      // Model +X is east turned clockwise by the heading, +Y up, +Z away from the heading.
      const x = v3.sub(v3.scale(east, Math.cos(h)), v3.scale(north, Math.sin(h)));
      const z = v3.neg(v3.add(v3.scale(east, Math.sin(h)), v3.scale(north, Math.cos(h))));
      const p = v3.add(v3.add(v3.scale(east, s.offsetEnu[0]), v3.scale(north, s.offsetEnu[1])), v3.scale(up, s.offsetEnu[2]));
      const look = `structure:${site.id}/${pad.id}/${i}`;
      const drawn: DrawnPart = { key: look, look, p, q: quat.fromBasis(x, up, z), centre: p, radius: 1, posed: null, broken: false, version: 0, changedAt: -Infinity, temperature: 0, soot: 0, frost: 0, form: null, room: '' };
      return { look, drawn, visual: null };
    });
    return { site, pad, centre: v3.scale(up, defs.bodies[site.bodyId]!.radius + at.padElevation), up, east, north, structures, asked: false, radius: pad.flatRadius, whole: false, together: false, things: [], state: { night: 0, arms: -1, crewArm: -1 }, posedFor: '' };
  };

  /** What the ground of each site is made of, from the material set of its body's terrain. */
  const readTones = async (): Promise<void> => {
    const sets = new Map<string, Promise<MaterialSetRegions>>();
    const read = async (id: string): Promise<MaterialSetRegions> => {
      const r = await fetch(`${assetsUrl}/terrain/${id}/set.json`);
      if (!r.ok) throw new Error(`terrain material set "${id}": HTTP ${r.status}`);
      return (await r.json()) as MaterialSetRegions;
    };
    for (const site of Object.values(defs.sites)) {
      const id = defs.bodies[site.bodyId]?.render.surface?.materialSet;
      const first = padsOf(site)[0];
      if (!id || !first) continue;
      if (!sets.has(id)) sets.set(id, read(id));
      const at = padLocationOf(site, first.id);
      tones.set(site.id, regionGravelAlbedo(await sets.get(id)!, at.latDeg, at.lonDeg));
    }
  };

  /** Asks for what is missing of a pad; true when all of it is there. */
  const gather = (rt: Pad): boolean => {
    rt.asked = true;
    if (rt.whole || !toned) return rt.whole;
    let whole = true;
    for (const s of rt.structures) {
      s.visual ??= generated.poser(s.look) as SiteVisual | null;
      const mesh = looks.at(s.look, 3);
      if (!s.visual || (!mesh && !looks.missing(s.look, 3))) whole = false;
      else if (mesh) {
        s.drawn.centre = v3.add(s.drawn.p, quat.rotate(s.drawn.q, v3.fromTuple(mesh.centre)));
        s.drawn.radius = mesh.radius;
      }
    }
    if (whole) {
      rt.whole = true;
      rt.radius = Math.max(...rt.structures.map((s) => v3.len(s.drawn.centre) + s.drawn.radius), 1);
      divide(rt, rt.together);
    }
    return whole;
  };

  /** The things of a pad: all of it as one, or what is large by itself and the rest together. */
  const divide = (rt: Pad, together: boolean): void => {
    rt.together = together;
    const thing = (id: string, parts: DrawnPart[]): DrawnThing => ({ id, origin: v3.zero(), q: quat.identity(), ...ballRound(parts), parts, whole: null, tint: null, ground: rt.site.id, fade: 1, inside: false });
    const id = `${rt.site.id}/${rt.pad.id}`;
    const all = rt.structures.map((s) => s.drawn);
    const large = together ? [] : all.filter((p) => p.radius > LARGE).sort((a, b) => b.radius - a.radius).slice(0, LARGEST);
    const rest = all.filter((p) => !large.includes(p));
    rt.things = [...large.map((p) => thing(p.key, [p])), ...(rest.length > 0 ? [thing(together ? `${id}+` : id, rest)] : [])];
  };

  /** The vessel that stands on a pad, whether it fires, and where it stands. */
  const guest = (rt: Pad, snapshot: SimSnapshot): { vessel: VesselSnapshot; height: number; upright: boolean; firing: boolean } | null => {
    const body = snapshot.bodies.find((b) => b.id === rt.site.bodyId);
    if (!body) return null;
    for (const vessel of snapshot.vessels) {
      if (vessel.bodyId !== rt.site.bodyId || vessel.situation !== 'prelaunch') continue;
      const d = v3.sub(quat.rotateInv(body.qFixedToRoot, v3.sub(vessel.rRoot, body.rRoot)), rt.centre);
      const height = v3.dot(d, rt.up);
      if (v3.len(v3.addScaled(d, rt.up, -height)) > rt.pad.flatRadius * 0.25) continue;
      const upright = v3.dot(quat.rotateInv(body.qFixedToRoot, quat.rotate(vessel.q, v3.unitY())), rt.up) > 0.99;
      return { vessel, height, upright, firing: vessel.parts.some((p) => p.modules.some((m) => m.type === 'engine' && (m.thrust > 0 || (m.active && m.throttleActual > 0.01)))) };
    }
    return null;
  };

  /** Arms, lamps and what of a lattice casts a shadow. */
  const pose = (rt: Pad, frame: FrameContext, body: BodyPose, dt: number): void => {
    const st = rt.state;
    const here = guest(rt, frame.snapshot);
    const back = !here || here.firing ? 1 : 0;
    const first = st.arms < 0;
    const toward = (now: number, seconds: number): number => (first ? back : back > now ? Math.min(back, now + dt / seconds) : Math.max(back, now - dt / seconds));
    st.arms = toward(st.arms, ARMS_SECONDS);
    st.crewArm = toward(st.crewArm, CREW_ARM_SECONDS);
    const sun = Math.asin(clamp(v3.dot(quat.rotate(body.qFixedToRoot, rt.up), body.sunDir), -1, 1)) / DEG;
    st.night = Math.round(clamp((3 - sun) / 4, 0, 1) * 50) / 50;
    const { shadow } = meshes.view;
    const fine = shadow !== null && (2 * shadow.radius) / 1.42 / SHADOW_TEXELS < LATTICE_TEXEL;
    const now = `${st.arms}|${st.crewArm}|${st.night}|${fine}|${here?.upright ? `${here.vessel.id}/${here.vessel.parts.length}` : ''}`;
    if (now === rt.posedFor) return;
    rt.posedFor = now;
    st.fit = here?.upright ? armFit(defs, here.vessel, here.height) : null;
    for (const s of rt.structures) {
      const posed: Posed[] = [];
      s.visual!.pose(
        st,
        (joint, p, q, o = {}) => {
          const casts = o.castShadow !== false && (o.fineShadowOnly ? fine : !o.shadowProxy || !fine);
          if (o.shadowProxy && !casts) return;
          posed.push({ ...posedAt(joint, p, q, undefined), temperature: 0, cold: true, fade: 1, emissive: o.emissive ?? null, soot: o.grime ?? 0, frost: null, casts, standIn: o.shadowProxy === true });
        },
        { arms: st.arms !== back, crewArm: st.crewArm !== back },
      );
      setPose(s.drawn, posed, frame.realTime);
    }
  };

  const shine = (rt: Pad, frame: FrameContext, body: BodyPose): void => {
    const { night } = rt.state;
    if (night <= 0.05 || v3.dist(body.cameraFixed, rt.centre) > LAMP_REACH) return;
    const toCam = (q: Quat, at: Vec3): Vec3 => quat.rotate(body.qFixedToRoot, quat.rotate(q, at));
    const centre = v3.add(body.centerRelCam, quat.rotate(body.qFixedToRoot, rt.centre));
    for (const { visual, drawn } of rt.structures) {
      const from = v3.add(centre, quat.rotate(body.qFixedToRoot, drawn.p));
      for (const l of visual!.lights ?? []) {
        const common = { posRelCam: v3.add(from, toCam(drawn.q, v3.fromTuple(l.pos))), intensity: l.intensity.map((c) => c * night) as Vec3Tuple, range: l.range, radius: l.radius ?? 0 };
        if (l.end) frame.lights.push({ kind: 'capsule', ...common, endRelCam: v3.add(from, toCam(drawn.q, v3.fromTuple(l.end))) });
        else if (l.dir) frame.lights.push({ kind: 'spot', ...common, dirRelCam: v3.normalize(toCam(drawn.q, v3.fromTuple(l.dir))), cone: l.cone ?? [0, Math.PI / 4] });
        else frame.lights.push({ kind: 'point', ...common });
      }
    }
  };

  return {
    id: 'site',
    stats,

    init() {
      for (const site of Object.values(defs.sites)) for (const pad of padsOf(site)) pads.push(framed(site, pad));
      readTones()
        .catch((e: unknown) => report(`the ground of the sites: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => (toned = true));
    },

    async askTextures(siteId, padId) {
      const wanted = pads.filter((rt) => (siteId === undefined || rt.site.id === siteId) && (padId === undefined || rt.pad.id === padId));
      for (const rt of wanted) rt.asked = true;
      await Promise.all(wanted.flatMap((rt) => rt.structures.map((s) => drawer.mapsOf(s.look, 3, rt.site.id))));
    },

    prepare(frame) {
      const { snapshot } = frame;
      const dt = Number.isFinite(lastUt) ? clamp(snapshot.ut - lastUt, 0, 60) : 0;
      lastUt = snapshot.ut;
      looks.begin(frame.frameIndex);
      generated.step(frame.frameIndex);
      stats.building = 0;
      const things: DrawnThing[] = [];
      for (const rt of pads) {
        const body = frame.bodies.find((b) => b.id === rt.site.bodyId);
        const distance = body ? v3.dist(body.cameraFixed, rt.centre) : Infinity;
        const near = distance < REACH;
        // A pad with a vessel on it will be looked at, wherever the camera is yet.
        if (!near && !rt.asked && !guest(rt, snapshot)) continue;
        if (!gather(rt)) {
          stats.building++;
          continue;
        }
        if (!body || !near) continue;
        const far = distance / rt.radius;
        if (rt.together ? far < APART_FROM : far > TOGETHER_FROM) divide(rt, !rt.together);
        pose(rt, frame, body, dt);
        shine(rt, frame, body);
        const origin = v3.add(body.centerRelCam, quat.rotate(body.qFixedToRoot, rt.centre));
        for (const t of rt.things) {
          t.origin = origin;
          t.q = body.qFixedToRoot;
          things.push(t);
        }
      }
      drawer.draw(frame, things);
    },
    drawShadow: (_frame, pass) => drawer.drawShadow(pass),
    drawGBuffer: (_frame, pass) => drawer.drawPicture(pass),
    isIdle: () => toned && stats.building === 0 && drawer.idle && looks.pending === 0 && generated.idle,
    dispose: () => drawer.dispose(),
  };
}

/** A structure's material on the ground of its site: its stone is what the place is made of. */
export function onGround(def: ReturnType<typeof inGroundTone>, tone: Vec3Tuple | null): typeof def {
  if (!tone) return def;
  const whole = inGroundTone(def, tone);
  if (whole !== def) return whole;
  // (The mean of the stone's map stands in its numbers: there it is the tone itself.)
  const base = def.name.replace(/\.mean$/, '');
  return base !== def.name && inGroundTone({ ...def, name: base }, tone).baseColor !== def.baseColor ? { ...def, baseColor: tone } : def;
}
