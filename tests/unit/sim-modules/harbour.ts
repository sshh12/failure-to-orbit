/** A sea with a pier in it, calm about the pier, and the game's own ships on it with somebody at their helms. */
import { expect } from 'vitest';
import type { ActionArg, ControlProfile, SetPoint } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SettlementDoc } from '@/core/contracts/settlement';
import { fullSteps } from '@/core/controls/bind';
import { numberedProfiles } from '@/core/defs/controls';
import type { SwellComponent } from '@/core/geo/oceanSwell';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { type AppliedOp, createIsland, decodeIsland, type Island, type StepMode } from '@/sim/island';
import { bodyOf } from '@/sim/settlement/build';
import { setOfForm } from '@/sim/support/set';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import type { StationRuntime } from '@/sim/vessel/types';
import { said, type Say } from '../../support/said';
import { flatTerrain } from '../session/fixtures';
import { makersOf, moduleOfClass } from '../settlement/kit';
import { replicaAgrees, setup, stepBoth, TICK0, type Setup } from '../sim-island/helpers';

export const SEA = 'earth';
const PIER = 'the-pier';
const SPAN = 33;
/** The deck of the pier over the water, and how far its fenders stand out from the middle of a span, m. */
const DECK = 6.5;
export const FACE = 27.68;

const LAT = 19;
const LON = -158;
/** The middle of the pier, rad. */
export const MIDDLE = { lat: LAT * DEG, lon: LON * DEG };
const up = dirFromLatLon(MIDDLE.lat, MIDDLE.lon);
const east = v3.normalize(v3.cross(v3.unitZ(), up));
/** East, north and up of the harbour. */
const Q: Quat = quat.fromBasis(east, v3.cross(up, east), up);

export interface Harbour extends Setup {
  radius: number;
  /** Steps of the wire at full throw, by channel; and the number of the ships' profile. */
  profile: ControlProfile;
  number: number;
}

/** `swell`: the wave heights of the game's sea times this; `depth` of it, m. */
export function harbour(defs: DefLibrary, swell = 1, depth = 60, calm = true): Harbour {
  const body = defs.bodies[SEA]!;
  const own = body.ocean!.swell.map((c: SwellComponent) => ({ ...c, amplitude: c.amplitude * swell }));
  const site = Object.values(defs.sites).find((s) => s.bodyId === SEA)!;
  const calms = calm ? [{ latDeg: LAT, lonDeg: LON, inner: 700, outer: 1200, factor: 0.1 }] : [];
  const mine: DefLibrary = { ...defs, bodies: { ...defs.bodies, [SEA]: { ...body, ocean: { ...body.ocean!, swell: own } } }, sites: { ...defs.sites, 'the-harbour': { ...site, id: 'the-harbour', calms } } };
  const s = setup(mine);
  const town = bodyOf(pier(body.radius), { ...makersOf(mine), solid: (p) => setOfForm({ ...p.def, form: p.def.form! }, mine.surfaces) });
  const profiles = numberedProfiles(mine);
  const number = profiles.findIndex((p) => p.id === 'ship');
  return {
    ...s,
    radius: body.radius,
    profile: profiles[number]!,
    number,
    deps: { ...s.deps, terrain: flatTerrain(mine, { [SEA]: -depth }), settlements: (id, revision) => (id === PIER && revision === 1 ? town : null) },
  };
}

/** Ten spans from south to north, their fenders to the east. */
export function pier(radius: number): SettlementDoc {
  const modules = Array.from({ length: 10 }, (_, k) => {
    const p = v3.addScaled(quat.rotate(Q, { x: 0, y: SPAN * (k - 4.5), z: DECK }), up, radius);
    return { ...moduleOfClass('dock-pier', `span-${k}`, 'harbour'), root: 'span', p: [p.x, p.y, p.z], q: [Q.x, Q.y, Q.z, Q.w] };
  });
  return { format: 1, id: PIER, name: 'Pier', body: SEA, revision: 1, plan: null, site: null, owner: 'harbour', access: modules[0]!.access, modules, links: [], claims: [] } as unknown as SettlementDoc;
}

let seq = 0;
/** The page that follows a server hears whatever is said there. */
const pages = new WeakMap<Island, Island>();
export function say(island: Island, i: Say, who = 'host'): ReturnType<Island['applyInput']> {
  const what = said({ ...i, tick: island.tick, accountId: who, seq: ++seq });
  pages.get(island)?.applyInput(what);
  return island.applyInput(what);
}

export function seaAt(h: Harbour, mode: StepMode = 'authoritative', withPier = true): Island {
  const island = createIsland(h.deps, { id: 'i-1', tick: TICK0, bodyId: SEA, mode });
  if (withPier) say(island, { kind: 'fixture', id: PIER, revision: 1 });
  return island;
}

/** Where a ship's origin is put: metres east and north of the pier's middle; her bow `heading` rad from north to the east; m/s ahead. */
export interface Lie {
  x: number;
  y: number;
  heading?: number;
  speed?: number;
  /** Over her waterline. */
  z?: number;
}

export function ship(h: Harbour, vehicle: string, id: string, { x, y, heading = 0, speed = 0, z = 0 }: Lie): Vessel {
  const v = assembleVessel(h.defs, vehicle, { stagesAlreadyFired: 0, craft: { craftId: id, ownerId: `o-${id}`, joinedTick: TICK0, ids: seededCraftIds() } });
  computeMassProps(v);
  v.surface = 'none';
  v.hold = null;
  const ut = utOfTick(TICK0);
  const turned = h.system.orientation(SEA, ut);
  const spin = h.system.spin(SEA);
  // (On the curve of the sea, level there.)
  const n = v3.normalize(v3.addScaled(quat.rotate(Q, { x, y, z: 0 }), up, h.radius));
  const own = quat.mul(quat.mul(quat.fromTo(up, n), Q), quat.fromAxisAngle(v3.unitZ(), -heading));
  v.r = quat.rotate(turned, v3.scale(n, h.radius + z));
  v.q = quat.normalize(quat.mul(turned, own));
  v.v = v3.add(v3.cross(spin, v.r), quat.rotate(v.q, { x: 0, y: speed, z: 0 }));
  v.w = quat.rotateInv(v.q, spin);
  return v;
}

/** A place aboard in the harbour's axes: metres east and north of the pier's middle and over the sea; and how she lies. */
export function seen(h: Harbour, island: Island, id: string, at: Vec3 = v3.zero()): { p: Vec3; q: Quat; heading: number; heel: number; trim: number } {
  const v = island.member(id)!.vessel;
  const turned = h.system.orientation(SEA, utOfTick(island.tick));
  const fixed = quat.rotateInv(turned, v3.add(v.r, quat.rotate(v.q, at)));
  const p = quat.rotateInv(Q, fixed);
  const n = v3.normalize(fixed);
  const own = quat.mul(quat.conj(quat.mul(quat.fromTo(up, n), Q)), quat.mul(quat.conj(turned), v.q));
  const bow = quat.rotate(own, v3.unitY());
  const side = quat.rotate(own, v3.unitX());
  return { p: { x: p.x, y: p.y, z: v3.len(fixed) - h.radius }, q: own, heading: Math.atan2(bow.x, bow.y), heel: -Math.asin(side.z), trim: Math.asin(bow.z) };
}

/** Speed ahead, to starboard and up over the ground, m/s, of the origin. */
export function way(h: Harbour, island: Island, id: string): Vec3 {
  const v = island.member(id)!.vessel;
  return quat.rotateInv(v.q, v3.sub(v.v, v3.cross(h.system.spin(SEA), v.r)));
}

export const run = (island: Island, seconds: number, each?: (t: number) => void): void => {
  for (let k = 0; k < Math.round(seconds * 120); k++) {
    island.step();
    each?.((k + 1) / 120);
  }
};

/** Somebody sits down at the helm. */
export function board(island: Island, id: string, who: string): void {
  const r = say(island, { kind: 'station', account: who, vesselId: id, craftId: null, key: null, item: null, number: 1 }, who);
  if (!r.accepted) throw new Error(`nobody gets to the helm of ${id}: ${r.reason}`);
}

export const helm = (island: Island, id: string): StationRuntime => island.member(id)!.vessel.parts.flatMap((p) => p.stations ?? [])[0]!;

/** The levers of whoever sits at the helm, -1..1 by channel; the others at rest. */
export function hands(h: Harbour, island: Island, who: string, levers: Readonly<Record<string, number>>): void {
  const values = h.profile.channels.map((c) => Math.round((levers[c.id] ?? 0) * fullSteps(c)));
  const r = say(island, { kind: 'controls', station: 1, controls: { profile: h.number, values } }, who);
  if (!r.accepted) throw new Error(r.reason ?? 'the levers are refused');
}

export function act(h: Harbour, island: Island, who: string, id: string, value?: number | { craft: string; part: string }): void {
  const arg: ActionArg = value === undefined ? { kind: 'none' } : typeof value === 'number' ? { kind: 'number', value } : { kind: 'part', key: value };
  const r = say(island, { kind: 'act', station: 1, action: h.profile.actions.findIndex((a) => a.id === id), arg }, who);
  if (!r.accepted) throw new Error(`"${id}" is refused: ${r.reason}`);
}

/** The span of the pier whose middle is `y` metres north. */
export const spanAt = (y: number): { craft: string; part: string } => ({ craft: `span-${Math.round(y / SPAN + 4.5)}`, part: 'span' });

export const pointAt = (s: StationRuntime, id: string): SetPoint | undefined => s.setPoints.find((p) => p.id === id);

/** A server and a page that follows it, tick for tick. */
export function follow(h: Harbour, server: Island): { page: Island; told: string[]; run(seconds: number, each?: (t: number) => void): void } {
  server.recordOps = true;
  const page = decodeIsland(h.deps, server.encode(), { mode: 'predict' });
  const pending: AppliedOp[] = [];
  pages.set(server, page);
  const told: string[] = [];
  return {
    page,
    told,
    run(seconds, each) {
      for (let k = 1; k <= seconds * 120; k++) {
        for (const o of stepBoth(server, page, pending).server.ops) if (o.body.op === 'outcome') told.push(...o.body.outcomes);
        if (k % 4 === 0 && server.replicatedHash() !== page.replicatedHash()) expect(replicaAgrees(server, page), `+${k / 120} s`).toBeNull();
        each?.(k / 120);
      }
    },
  };
}

/** The height of the highest third of the waves of the game's sea, m. */
export const waves = (d: DefLibrary): number => 4 * Math.sqrt(d.bodies[SEA]!.ocean!.swell.reduce((s, c) => s + c.amplitude ** 2 / 2, 0));

/** The farthest any of the places watched was put in one tick from where the way of the tick before or of the one after takes it, m. */
export function watch(h: Harbour, island: Island, places: readonly (readonly [id: string, at: Vec3])[]): { most: number; look(): void } {
  const was = places.map((): Vec3[] => []);
  const w = {
    most: 0,
    look() {
      places.forEach(([id, at], i) => {
        const p = was[i]!;
        p.push(seen(h, island, id, at).p);
        if (p.length > 4) p.shift();
        if (p.length < 4) return;
        const [before, now, after] = [1, 2, 3].map((k) => v3.sub(p[k]!, p[k - 1]!)) as [Vec3, Vec3, Vec3];
        w.most = Math.max(w.most, Math.min(v3.dist(now, before), v3.dist(now, after)));
      });
    },
  };
  return w;
}

export const holdOf = (island: Island, id: string): string | undefined => island.member(id)!.vessel.hold?.kind;

/**
 * A ship `gap` metres off the pier's fenders is told to lie along the span before her, does so within `within` seconds and is taken off
 * again by the harbour's tugs, on the server and on a page that follows it. With her bow to the north the pier is to port.
 */
export function berthAndLeave(h: Harbour, id: string, gap: number, heading: number, within: number): void {
  const { beam, length } = h.defs.vehicles[id]!.handling! as { beam: number; length: number };
  const island = seaAt(h);
  island.add(ship(h, id, id, { x: FACE + beam / 2 + gap, y: 16, heading }));
  run(island, 1);
  board(island, id, 'pilot');
  const off = (): number => seen(h, island, id).p.x - FACE - beam / 2;
  const { page, told, run: go } = follow(h, island);
  const quay = Math.cos(heading) > 0 ? -1 : 1;
  const at = watch(h, island, [[id, { x: (quay * beam) / 2, y: length / 2.5, z: 0 }], [id, { x: (quay * beam) / 2, y: -length / 2.5, z: 0 }]]);
  act(h, island, 'pilot', 'berth', spanAt(16));
  let landed = 0;
  let before = Infinity;
  go(within, () => {
    at.look();
    const now = off();
    if (now < 0 && before >= 0 && landed === 0) landed = (before - now) * 120;
    before = now;
  });
  expect(holdOf(island, id), 'her lines are fast').toBe('moored');
  expect(holdOf(page, id), 'and the page knows').toBe('moored');
  expect(told).toContain('asleep');
  expect(landed, 'm/s on to the fenders').toBeLessThan(0.15);
  expect(Math.abs(off())).toBeLessThan(0.3);
  expect(Math.abs(Math.sin(seen(h, island, id).heading))).toBeLessThan(DEG);
  hands(h, island, 'pilot', { sway: -quay });
  go(60, at.look);
  expect(holdOf(island, id)).toBeUndefined();
  expect(off()).toBeGreaterThan(5);
  expect(at.most, 'm she jumped in all this').toBeLessThan(1e-3);
}
