/**
 * The craft of a snapshot for a phone. Each craft is a thing of its own (things.ts), also one of two that are docked, and stands in
 * the axes of its first part: a dock, a stage that leaves and a centre of mass that wanders move nothing of what stays.
 */
import { isPresentableVessel, presentableVehicles } from '@/core/access/presentable';
import { observeFrame, rebaseHeldAt } from '@/core/access/frameAccess';
import { cabinOf, craftIdOf, craftOf } from '@/core/access/snapshotAccess';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { FrameContext, RenderFeature } from '@/core/contracts/render';
import type { PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { jointPose } from '@/core/form/pose';
import { FrameEpochTracker, rebasePoint, rebaseVelocity } from '@/core/math/frame';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { engineMounts } from '../../vehicle/mounts';
import { PartHistory } from '../../vehicle/partHistory';
import { channelsAlike, posedAlike, type PartAnim, type PartVisual, type PoseInput } from '../../vehicle/parts/types';
import type { Ride } from '../../vehicle/people';
import { departedVessels, fairingPanelOf } from '../../vehicle/vesselFeature';
import type { LookStore } from '../../shared/looks';
import type { Passage } from '../../shared/rooms';
import { GLOWS_FROM, type LiteMeshes } from '../meshes';
import type { LiteEffects } from '../renderer';
import type { HousePart, LiteRooms } from '../rooms';
import type { GeneratedLooks } from './generated';
import { glowOfLamps } from './lamps';
import type { LitePeople } from './people';
import { moved, posedAt, roomsShow, setPose, type DrawnPart, type DrawnThing, type Posed, type ThingDrawer, type ThingStats } from './things';
import { LiteTunnels, tunnelKey } from './tunnels';
import { wearOn } from './wear';

/** Seconds a craft that has expired takes to fade. */
const FADE_SECONDS = 1.2;
/** A part's bounds hold it as it is stowed; what unfolds stays within this factor. */
const UNFOLDS = 1.2;

export interface LiteVesselStats extends ThingStats {
  /** Vessels of the snapshot of which nothing can be drawn. */
  notShown: number;
  /** Looks on their way. */
  building: number;
  /** People in the picture. */
  people: number;
}

export interface LiteVessels extends RenderFeature {
  readonly stats: LiteVesselStats;
  /** Resolves when a vehicle's looks and their maps are in; without an id: what every vehicle is drawn with from afar. */
  askTextures(vehicleId?: string): Promise<void>;
}

/** A part from frame to frame. */
interface Entry {
  drawn: DrawnPart;
  def: PartDef;
  anim: PartAnim;
  /** The engines mounted on it. */
  engines: PartAnim[];
  visual: PartVisual | null;
  input: PoseInput;
  /** What it was posed from. */
  posedFrom: { modules: PoseInput['modules']; anim: PartAnim; channels: readonly number[] } | null;
  glows: boolean;
  /** As the rooms know it; null: it has neither rooms nor lamps of its look. */
  house: HousePart | null;
}

interface Craft {
  /** The parts it was made for. */
  key: string;
  thing: DrawnThing;
  entries: Entry[];
  /** The vessel it was drawn in last. */
  vesselId: string;
}

/** A thing that stands about, as a vessel of one craft: another one when something of it is otherwise. */
interface Stands {
  of: Pick<StandingSnapshot, 'parts' | 'channels'>;
  vessel: VesselSnapshot;
  posed: boolean;
}

const alike = (a: PartAnim, b: PartAnim): boolean =>
  Math.abs(a.nozzleTemp - b.nozzleTemp) < 5 && Math.abs(a.soot - b.soot) < 0.02 && Math.abs(a.frost - b.frost) < 0.02 && a.clamp === b.clamp && a.antenna === b.antenna && a.lamp === b.lamp;

export function createLiteVessels(defs: DefLibrary, looks: LookStore, generated: GeneratedLooks, drawer: ThingDrawer, { rooms, effects, meshes, people }: { rooms: LiteRooms; effects: Pick<LiteEffects, 'sprite'>; meshes: LiteMeshes; people: LitePeople }): LiteVessels {
  const tunnels = new LiteTunnels(defs, meshes, rooms);
  const history = new PartHistory();
  const crafts = new Map<string, Craft>();
  const stands = new Map<string, Stands>();
  const epochs = new FrameEpochTracker();
  let ghosts: { vessel: VesselSnapshot; since: number; ut: number }[] = [];
  let lastUt = NaN;
  let parts = 0;
  const wholeVehicles = new Map<string, string>();
  for (const v of Object.values(defs.vehicles)) wholeVehicles.set(v.id, v.parts.map((p) => p.def).sort().join());
  const stats: LiteVesselStats = Object.assign(drawer.stats, { notShown: 0, building: 0, people: 0 });

  /** What a part is drawn from: a generator of its own, or its form and the look over it. */
  const byForm = (def: PartDef): boolean => !!def.form && (def.look ? !('generator' in def.look.model) : !def.visual);
  /** (A part of a later library, or one nobody has given a look: the rest of its craft is there without it.) */
  const drawable = ({ def }: PartSnapshot): boolean => defs.parts[def] !== undefined && (defs.parts[def].visual !== null || byForm(defs.parts[def]));

  const make = (snapshot: SimSnapshot, vessel: VesselSnapshot, id: string, list: readonly PartSnapshot[], key: string, before: Craft | undefined): Craft | null => {
    const known = new Map(before?.entries.map((e) => [e.drawn.key, e]));
    const mounts = engineMounts(defs, list, () => id);
    const anims = list.map((p) => history.of(snapshot, vessel, p));
    const entries: Entry[] = [];
    let ready = true;
    list.forEach((p, i) => {
      const def = defs.parts[p.def]!;
      const visual = byForm(def) ? null : (generated.poser(p.def) as PartVisual | null);
      if (!visual && !byForm(def)) ready = false;
      // (Asked for all at once, so that a craft is not held up by one part after the other.)
      looks.at(p.def, 3);
      const panel = fairingPanelOf(p);
      const anim = anims[i]!;
      const had = known.get(p.instanceId);
      const { bounds: b } = def;
      const half = (b.yMax - b.yMin) / 2;
      entries.push({
        drawn: had?.drawn ?? { key: p.instanceId, look: p.def, p: v3.zero(), q: quat.identity(), centre: v3.zero(), radius: Math.hypot(b.radius, half) * UNFOLDS, posed: null, broken: panel !== null, version: 0, changedAt: -Infinity, temperature: 0, soot: 0, frost: 0, form: byForm(def) && def.form!.zones.length > 0 ? def.form! : null, room: `${id}/${p.instanceId}` },
        def,
        anim,
        engines: (mounts.get(i) ?? []).map((e) => anims[e]!),
        visual,
        input: { def, modules: p.modules, panel, anim },
        posedFrom: had?.posedFrom ?? null,
        glows: had?.glows ?? false,
        house: byForm(def) && (def.form!.zones.length > 0 || def.look?.lamps.length) ? { key: `${id}/${p.instanceId}`, craft: id, form: def.form!, channels: null, p: v3.zero(), q: quat.identity(), lamps: def.look?.lamps ?? [], power: 1, near: false } : null,
      });
    });
    if (!ready) return null;
    const vehicle = craftOf(vessel, id)?.vehicleId ?? vessel.vehicleId;
    const complete = wholeVehicles.get(vehicle) === list.map((p) => p.def).sort().join();
    return { key, entries, vesselId: vessel.id, thing: { id, origin: v3.zero(), q: quat.identity(), centre: v3.zero(), radius: 1, parts: entries.map((e) => e.drawn), whole: complete ? { look: `vehicle:${vehicle}`, from: 2 } : null, tint: null, ground: '', fade: 1, inside: false } };
  };

  /** The craft of a vessel as they are now; false: one of them waits for something. `still`: all of it is as it was. */
  const update = (frame: FrameContext, vessel: VesselSnapshot, at: { originRelCam: Vec3; q: Quat }, elapsed: number, fade: number, out: DrawnThing[], still = false, power = 1): boolean => {
    let whole = true;
    const lists = new Map<string, PartSnapshot[]>();
    for (const p of vessel.parts) {
      if (!drawable(p)) continue;
      const id = craftIdOf(vessel, p);
      const list = lists.get(id);
      if (list) list.push(p);
      else lists.set(id, [p]);
    }
    for (const [id, list] of lists) {
      const key = list.map((p) => p.instanceId).join();
      let craft = crafts.get(id);
      let same = still;
      if (!craft || craft.key !== key) {
        same = false;
        const made = make(frame.snapshot, vessel, id, list, key, craft);
        if (!made) {
          stats.waiting++;
          whole = false;
          continue;
        }
        crafts.set(id, (craft = made));
      }
      craft.vesselId = vessel.id;
      if (!same) place(craft, list, frame.realTime);
      for (let i = 0; i < list.length && !same; i++) {
        const e = craft.entries[i]!;
        if (e.visual && fade === 1) wearOn(e.anim, e.visual, list[i]!, vessel, e.engines, elapsed);
        pose(e, list[i]!, frame.realTime);
      }
      const { thing } = craft;
      thing.origin = v3.add(at.originRelCam, quat.rotate(at.q, list[0]!.localPos));
      thing.q = quat.mul(at.q, list[0]!.localRot);
      thing.fade = fade;
      thing.inside = frame.camera.insideVesselId === vessel.id;
      out.push(thing);
      const near = roomsShow(thing);
      craft.entries.forEach((e, i) => {
        shine(frame, thing, e);
        if (!e.house) return;
        const { drawn, house } = e;
        houses.push(Object.assign(house, { channels: list[i]!.channels ?? null, p: v3.add(thing.origin, quat.rotate(thing.q, drawn.p)), q: quat.mul(thing.q, drawn.q), power, near }));
      });
    }
    return whole;
  };

  /** What the frame has of rooms and lamps. */
  let houses: HousePart[] = [];
  let passages: Passage[] = [];

  /** What stands about and is no vessel, drawn as one. */
  const standAbout = (frame: FrameContext, out: DrawnThing[]): void => {
    const { snapshot } = frame;
    const there = new Set<string>();
    for (const t of snapshot.standing ?? []) {
      const at = frame.vesselPose(t.craft);
      if (!at) continue;
      there.add(t.craft);
      let s = stands.get(t.craft);
      if (s?.of.parts !== t.parts || s.of.channels !== t.channels) stands.set(t.craft, (s = { of: t, vessel: asVessel(t), posed: false }));
      s.posed = update(frame, s.vessel, at, 0, 1, out, s.posed, t.power ?? 1);
      if (roomsShow({ origin: at.originRelCam, radius: t.radius })) t.tunnels?.forEach((rings, i) => passages.push({ key: tunnelKey(t.craft, i), rings: rings.map((ring) => ring.map((x) => v3.add(at.originRelCam, quat.rotate(at.q, x)))) }));
    }
    for (const id of stands.keys()) if (!there.has(id)) stands.delete(id);
  };

  /** What carries whoever is on a craft; null: nothing of it is in this picture. */
  const rideOf = ({ snapshot, camera, vesselPose }: FrameContext, craft: string): Ride | null => {
    const vessel = snapshot.vessels.find((v) => v.crafts.some((c) => c.id === craft)) ?? stands.get(craft)?.vessel;
    const made = drawer.has(craft) ? crafts.get(craft) : undefined, at = vessel && vesselPose(vessel.id);
    if (!vessel || !made || !at) return null;
    const cabin = vessel.id === camera.insideVesselId ? cabinOf(vessel) : null;
    return {
      pose: { p: v3.add(camera.positionRoot, at.originRelCam), q: at.q },
      parts: vessel.parts.filter((p) => craftIdOf(vessel, p) === craft).map((p) => ({ instanceId: p.instanceId, def: defs.parts[p.def] ?? {}, part: p, input: p })),
      roomsShown: roomsShow(made.thing),
      cabin: cabin?.craft.id === craft ? cabin.part.instanceId : null,
    };
  };

  /** Where the parts stand in the axes of the first one. */
  const place = ({ thing, entries }: Craft, list: readonly PartSnapshot[], now: number): void => {
    const first = list[0]!;
    let changed = thing.radius === 1;
    entries.forEach(({ drawn, def }, i) => {
      const p = quat.rotateInv(first.localRot, v3.sub(list[i]!.localPos, first.localPos));
      const q = quat.mul(quat.conj(first.localRot), list[i]!.localRot);
      const apart = Math.abs(q.x - drawn.q.x) + Math.abs(q.y - drawn.q.y) + Math.abs(q.z - drawn.q.z) + Math.abs(q.w - drawn.q.w);
      if (v3.dist(p, drawn.p) < 1e-3 && apart < 2e-4 && drawn.version > 0) return;
      drawn.p = p;
      drawn.q = q;
      drawn.centre = v3.add(p, quat.rotate(q, { x: 0, y: (def.bounds.yMin + def.bounds.yMax) / 2, z: 0 }));
      moved(drawn, now);
      changed = true;
    });
    if (changed) Object.assign(thing, ballRound(thing.parts));
  };

  const pose = (e: Entry, part: PartSnapshot, now: number): void => {
    const { drawn, anim, input } = e;
    drawn.temperature = part.tempSkin;
    drawn.soot = anim.soot;
    drawn.frost = Math.max(anim.frost, 0);
    if (part.tempSkin > GLOWS_FROM !== e.glows) {
      e.glows = !e.glows;
      moved(drawn, now);
    }
    if (e.posedFrom && posedAlike(e.posedFrom.modules, part.modules) && alike(e.posedFrom.anim, anim) && channelsAlike(e.posedFrom.channels, part.channels)) return;
    e.posedFrom = { modules: part.modules, anim: { ...anim }, channels: Array.from(part.channels?.values ?? []) };
    input.modules = part.modules;
    input.channels = part.channels ?? null;
    const posed: Posed[] = [];
    if (e.visual) {
      e.visual.pose(input, (joint, p, q, o = {}) =>
        posed.push({ ...posedAt(joint, p, q, o.scale), temperature: o.temperature ?? 0, cold: o.cold === true, fade: o.fade ?? 1, emissive: o.emissive ?? null, soot: o.soot ?? null, frost: o.frost ?? null, casts: o.castShadow !== false, standIn: false }),
      );
    } else {
      for (const { id } of e.def.form!.joints) {
        const { p, q } = jointPose(e.def.form!, id, part.channels ?? null, { p: v3.zero(), q: quat.identity() });
        posed.push({ ...posedAt(id, [p.x, p.y, p.z], [q.x, q.y, q.z, q.w], undefined), temperature: 0, cold: false, fade: 1, emissive: null, soot: null, frost: null, casts: true, standIn: false });
      }
    }
    setPose(drawn, posed, now);
  };

  /** The lamps of a part: also of a craft out of the picture, whose light may be in it. */
  const shine = (frame: FrameContext, thing: DrawnThing, e: Entry): void => {
    for (const l of e.visual?.lights?.(e.input) ?? []) {
      const { drawn } = e;
      const posRelCam = v3.add(thing.origin, quat.rotate(thing.q, v3.add(drawn.p, quat.rotate(drawn.q, v3.fromTuple(l.pos)))));
      const common = { posRelCam, intensity: l.intensity, range: l.range, radius: l.radius ?? 0 };
      if (l.dir) frame.lights.push({ kind: 'spot', ...common, dirRelCam: v3.normalize(quat.rotate(thing.q, quat.rotate(drawn.q, v3.fromTuple(l.dir)))), cone: l.cone ?? [0, Math.PI / 4] });
      else frame.lights.push({ kind: 'point', ...common });
    }
  };

  /** Craft that have expired go on as they went while they fade. */
  const remember = (frame: FrameContext): void => {
    const { snapshot, prevSnapshot } = frame;
    const change = observeFrame(epochs, snapshot.frame);
    if (change.kind === 'drop') ghosts = [];
    else if (change.kind === 'rebase') {
      for (const g of ghosts) {
        const held = rebaseHeldAt(change.rebase, snapshot.ut - g.ut);
        g.vessel = { ...g.vessel, rRoot: rebasePoint(g.vessel.rRoot, held), vRoot: rebaseVelocity(g.vessel.vRoot, held) };
      }
    }
    if (prevSnapshot !== snapshot) for (const vessel of departedVessels(prevSnapshot, snapshot)) if (!ghosts.some((g) => g.vessel.id === vessel.id)) ghosts.push({ vessel, since: frame.realTime, ut: prevSnapshot.ut });
    ghosts = ghosts.filter((g) => frame.realTime - g.since < FADE_SECONDS && !snapshot.vessels.some((v) => v.id === g.vessel.id));
  };

  return {
    id: 'vehicle',
    stats,
    init: () => generated.finish(),

    async askTextures(vehicleId) {
      const wanted = presentableVehicles(defs).filter((v) => vehicleId === undefined || v.id === vehicleId);
      const ids = [...new Set(wanted.flatMap((v) => v.parts.map((p) => p.def)))];
      const levels = vehicleId === undefined ? ([3] as const) : ([3, 2, 1] as const);
      for (const id of ids) if (!byForm(defs.parts[id]!)) generated.poser(id);
      await Promise.all(ids.flatMap((id) => levels.map((level) => drawer.mapsOf(id, level, ''))));
    },

    prepare(frame) {
      const { snapshot } = frame;
      const elapsed = Number.isFinite(lastUt) ? Math.max(0, snapshot.ut - lastUt) : 0;
      lastUt = snapshot.ut;
      looks.begin(frame.frameIndex);
      generated.step(frame.frameIndex);
      stats.notShown = 0;
      const waiting = (stats.waiting = 0);
      remember(frame);
      const things: DrawnThing[] = [];
      houses = [];
      passages = [];
      for (const vessel of snapshot.vessels) {
        const at = frame.vesselPose(vessel.id);
        if (!at) continue;
        if (!isPresentableVessel(defs, vessel)) stats.notShown++;
        else update(frame, vessel, at, elapsed, 1, things);
      }
      standAbout(frame, things);
      const there = new Set(things.map((t) => t.id));
      for (const g of ghosts) {
        const originRelCam = v3.sub(v3.addScaled(g.vessel.rRoot, g.vessel.vRoot, snapshot.ut - g.ut), frame.camera.positionRoot);
        const left = { ...g.vessel, parts: g.vessel.parts.filter((p) => !there.has(craftIdOf(g.vessel, p)) && crafts.has(craftIdOf(g.vessel, p))) };
        update(frame, left, { originRelCam, q: g.vessel.q }, 0, 1 - (frame.realTime - g.since) / FADE_SECONDS, things);
      }
      const unmade = stats.waiting - waiting;
      for (const lamp of rooms.look(frame, houses, passages)) glowOfLamps(frame, lamp, effects.sprite);
      tunnels.draw(frame, snapshot.standing ?? []);
      drawer.draw(frame, things);
      stats.waiting += unmade;
      people.draw(frame, (craft) => rideOf(frame, craft), stats.waiting > 0);
      stats.people = people.stats.people;
      stats.building = looks.pending;
      forget(snapshot, things);
    },
    drawShadow(_frame, pass) {
      drawer.drawShadow(pass);
      tunnels.batch.drawShadow(pass);
      people.batch.drawShadow(pass);
    },
    drawGBuffer(_frame, pass) {
      drawer.drawPicture(pass);
      tunnels.batch.drawGBuffer(pass);
      people.batch.drawGBuffer(pass);
    },
    isIdle: () => drawer.idle && stats.waiting === 0 && looks.pending === 0 && generated.idle,
    dispose() {
      tunnels.dispose();
      people.dispose();
      drawer.dispose();
    },
  };

  /** What is no longer anywhere, when there is something to forget. */
  function forget(snapshot: SimSnapshot, things: readonly DrawnThing[]): void {
    const now = things.reduce((n, t) => n + t.parts.length, 0);
    if (now === parts) return;
    parts = now;
    const there = new Set(things.map((t) => t.id));
    for (const id of crafts.keys()) if (!there.has(id)) crafts.delete(id);
    history.prune(snapshot, [...ghosts, ...stands.values()].map((g) => g.vessel));
  }
}

function asVessel({ craft, vehicleId, parts, channels }: StandingSnapshot): VesselSnapshot {
  return {
    id: craft,
    vehicleId,
    situation: 'landed',
    crafts: [{ id: craft, vehicleId, name: '', parent: null }],
    parts: parts.map((p) => ({ ...p, craftId: craft, ...(channels[p.instanceId] && p.channels ? { channels: { names: p.channels.names, values: Float64Array.from(channels[p.instanceId]!) } } : {}) })),
  } as unknown as VesselSnapshot;
}

/** A ball that holds all of the balls. */
export function ballRound(balls: readonly { centre: Vec3; radius: number }[]): { centre: Vec3; radius: number } {
  const lo = { x: Infinity, y: Infinity, z: Infinity };
  const hi = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const { centre: c, radius: r } of balls) {
    for (const a of ['x', 'y', 'z'] as const) {
      lo[a] = Math.min(lo[a], c[a] - r);
      hi[a] = Math.max(hi[a], c[a] + r);
    }
  }
  const centre = v3.scale(v3.add(lo, hi), 0.5);
  return { centre, radius: Math.max(...balls.map((b) => v3.dist(b.centre, centre) + b.radius), 1e-3) };
}
