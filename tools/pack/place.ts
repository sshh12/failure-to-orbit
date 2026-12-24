/** A place: its ground, what stands round it, and in which other packs the rest is. */
import type { DefLibrary } from '../../src/core/contracts/defs';
import type { PlaceDef } from '../../src/core/contracts/things';
import { padLocationOf, padOf, padsOf } from '../../src/core/defs/sites';
import { latLonToDir } from '../../src/core/geo/cubeSphere';
import { quat, type Quat } from '../../src/core/math/quat';
import { DEG } from '../../src/core/math/scalar';
import { v3, type Vec3 } from '../../src/core/math/vec3';
import { groundPrint, LEVEL_PIXELS, placeAxes, type Level, type PackNeed, type StandRef } from '../../src/core/packs';
import { assembleVessel } from '../../src/sim/vessel/public';
import { vesselBaseY } from '../../src/sim/vessel/structure';
import { groundContents, type GroundSources } from './ground';
import { structureLookId, structuresOf, vehicleLookId } from './look';
import type { LookStore } from './lookStore';
import { contentHashOf } from './packer';
import { writePack, type BakedPack, type Content } from './writePack';

/** Somewhere a first picture is taken. */
export interface Spot {
  id: string;
  body: string;
  latDeg: number;
  lonDeg: number;
}

/** Every pad, and every place that asks for a picture. A place on something that moves has no ground: it is not among them. */
export function spotsOf(defs: DefLibrary, places: Readonly<Record<string, PlaceDef>> = {}): Spot[] {
  const pads = Object.values(defs.sites).flatMap((site) =>
    padsOf(site).map((pad): Spot => {
      const { latDeg, lonDeg } = padLocationOf(site, pad.id);
      return { id: padSpotId(site.id, pad.id), body: site.bodyId, latDeg, lonDeg };
    }),
  );
  const named = Object.values(places).flatMap((p): Spot[] => (p.picture && 'body' in p.frame ? [{ id: p.id, body: p.frame.body, latDeg: p.frame.lat, lonDeg: p.frame.lon }] : []));
  return [...pads, ...named];
}

export const padSpotId = (site: string, pad: string): string => `${site}/${pad}`;
export const padLooksId = (site: string, pad: string): string => `structures:${site}/${pad}`;

/** Something that stands on a body. */
interface Standing {
  look: string;
  /** The pack that has its finer levels. */
  pack: string;
  at: Vec3;
  q: Quat;
}

const FRAME = (up: Vec3): { x: Vec3; y: Vec3; z: Vec3 } => {
  const { east, north } = placeAxes(up);
  return { x: east, y: up, z: v3.neg(north) };
};

/** All that stands on the pads of a body and never moves, and the vehicles that are always there. */
function standingOn(defs: DefLibrary, body: string): Standing[] {
  const { radius } = defs.bodies[body]!;
  const out: Standing[] = [];
  for (const site of Object.values(defs.sites)) {
    if (site.bodyId !== body) continue;
    for (const pad of padsOf(site)) {
      const where = padLocationOf(site, pad.id);
      if (typeof where.padElevation !== 'number') throw new Error(`the elevation of pad "${pad.id}" of ${site.id} has not been resolved`);
      const up = latLonToDir(where.latDeg * DEG, where.lonDeg * DEG);
      const { east, north } = placeAxes(up);
      const turned = (deg: number): Quat => {
        const h = deg * DEG;
        const ahead = v3.add(v3.scale(east, Math.sin(h)), v3.scale(north, Math.cos(h)));
        return quat.fromBasis(v3.sub(v3.scale(east, Math.cos(h)), v3.scale(north, Math.sin(h))), up, v3.neg(ahead));
      };
      const point = (e: number, n: number, h: number): Vec3 => v3.add(v3.add(v3.scale(up, radius + (where.padElevation as number) + h), v3.scale(east, e)), v3.scale(north, n));
      for (const i of structuresOf(defs, site.id, pad.id)) {
        const s = pad.structures[i]!;
        out.push({ look: structureLookId(site.id, pad.id, i), pack: `look:${padLooksId(site.id, pad.id)}`, at: point(...s.offsetEnu), q: turned(s.headingDeg) });
      }
      for (const { vehicle } of (site.standing ?? []).filter((s) => s.pad === pad.id)) {
        const id = vehicleLookId(vehicle);
        out.push({ look: id, pack: `look:${id}`, at: point(0, 0, padOf(site, pad.id).mountHeight - vesselBaseY(assembleVessel(defs, vehicle))), q: turned(pad.azimuthDeg) });
      }
    }
  }
  return out;
}

/** Pixels a radian covers in a picture 1080 high and 50 degrees wide from top to bottom. */
const PIXELS_PER_RADIAN = 1080 / 2 / Math.tan(25 * DEG);
/** Smaller things are left to the levels that come later. */
const SMALLEST = 4;
/** How far one may walk before the finer packs are there, m. */
const STROLL = 100;
/** Vehicles are the first thing one looks at: near ones come with more than their surroundings. */
const FINEST_STRUCTURE: Level = 2;
const FINEST_VEHICLE: Level = 1;

export interface PlaceSources extends GroundSources {
  looks: LookStore;
  /** The packs made before, by what they are of. */
  packs: ReadonlyMap<string, Pick<BakedPack, 'hash' | 'br'>>;
}

/** Beyond this nothing on a body is four pixels large, m. */
const REACH = 60e3;

const middleOf = (spot: Spot): Vec3 => latLonToDir(spot.latDeg * DEG, spot.lonDeg * DEG);

function near(defs: DefLibrary, spot: Spot): Standing[] {
  const middle = v3.scale(middleOf(spot), defs.bodies[spot.body]!.radius);
  return standingOn(defs, spot.body).filter((s) => v3.dist(s.at, middle) < REACH);
}

/** What a pack of the place made now would be made from. */
export function placePrint(defs: DefLibrary, spot: Spot, looks: LookStore, tilesHash: string): string {
  return contentHashOf(Buffer.from(JSON.stringify([spot, groundPrint(defs, spot.body, tilesHash), near(defs, spot).map((s) => [looks.print(s.look), s.at, s.q])])));
}

export async function bakePlace(defs: DefLibrary, spot: Spot, from: PlaceSources): Promise<BakedPack> {
  const { radius } = defs.bodies[spot.body]!;
  const up = middleOf(spot);
  const ground = await groundContents(defs, spot.body, up, from);
  await from.terrain.loadDisc(spot.body, up, 10, 'place');
  const height = from.terrain.heightAt(spot.body, up);
  from.terrain.release('place');
  const origin = v3.scale(up, radius + height);
  const frame = FRAME(up);
  const turn = quat.conj(quat.fromBasis(frame.x, frame.y, frame.z));

  const list: StandRef[] = [];
  const meshes = new Map<string, Content>();
  const looks: Record<string, string> = {};
  const needs = new Set(['kit']);
  for (const thing of near(defs, spot)) {
    const away = v3.sub(thing.at, origin);
    const { print, levels } = from.looks.levels(thing.look);
    if (levels.length === 0) continue;
    const { radius: size } = levels[0]!.entry as { radius: number };
    const pixels = ((2 * size) / Math.max(size, v3.len(away) - STROLL)) * PIXELS_PER_RADIAN;
    if (pixels < SMALLEST) continue;
    const finest = thing.look.startsWith('vehicle:') ? FINEST_VEHICLE : FINEST_STRUCTURE;
    const wanted = LEVEL_PIXELS.findIndex((least) => pixels >= least) as Level;
    const level = Math.max(finest, wanted);
    // (What is too small for a level that a look has is drawn with the next.)
    const mesh = levels.find((l) => (l.entry as { level: Level }).level === level) ?? levels.at(-1)!;
    meshes.set(mesh.entry.id, mesh);
    looks[thing.look] = print;
    if (wanted < level) needs.add(thing.pack);
    const p = quat.rotate(turn, away);
    const q = quat.mul(turn, thing.q);
    const fine = (x: number, k: number): number => Math.round(x * k) / k + 0;
    list.push({ look: thing.look, p: [fine(p.x, 1e3), fine(p.y, 1e3), fine(p.z, 1e3)], q: [fine(q.x, 1e6), fine(q.y, 1e6), fine(q.z, 1e6), fine(q.w, 1e6)] });
  }
  return writePack(
    `place:${spot.id}`,
    [...ground, { entry: { kind: 'stand', id: 'stand', centre: [up.x, up.y, up.z], height, list }, bytes: new Uint8Array(0) }, ...meshes.values()],
    { looks, ground: groundPrint(defs, spot.body, from.manifest.contentHash) },
    [...needs].map((of) => needOf(of, from.packs)),
  );
}

export function needOf(of: string, packs: PlaceSources['packs']): PackNeed {
  const pack = packs.get(of);
  if (!pack) throw new Error(`the pack "${of}" has not been made`);
  return { of, hash: pack.hash, bytes: pack.br.bytes };
}
