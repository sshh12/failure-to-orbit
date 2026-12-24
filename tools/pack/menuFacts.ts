/** The table of ships and places for the menu (src/shell/facts.ts), written into a build as assets/menu-facts-<hash>.json. */
import fs from 'node:fs';
import path from 'node:path';
import type { DefLibrary, VehicleDef } from '../../src/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '../../src/core/contracts/net';
import { hashLibrary } from '../../src/core/defs/hash';
import { padsOf } from '../../src/core/defs/sites';
import type { MenuFacts, PictureRef, VehicleFacts } from '../../src/shell/facts';
import { offeredVehicles } from '../../src/shell/screens';
import { deltaVToOrbit } from '../../src/sim/nav/reach';
import { analyzeVehicle } from '../../src/sim/vessel/analyze';
import { contentHashOf } from './packer';

/** What data/defs/visuals/vehicles says of a vehicle. */
interface Words {
  title?: string;
  tagline?: string;
  description?: string;
  difficulty?: string;
  badge?: string;
}

/** Pictures of what the menu shows, by 'vehicle:<id>' and 'place:<site>'. */
export type MenuPictures = Readonly<Record<string, readonly PictureRef[]>>;

export function menuFacts(defs: DefLibrary, pictures: MenuPictures = {}): MenuFacts {
  const costs = new Map<string, { flyby: number; orbit: number } | null>();
  const reachCost = (body: string, refuelled: boolean): { flyby: number; orbit: number } | null => {
    if (refuelled) return null;
    let cost = costs.get(body);
    if (cost === undefined) {
      const { legs, total } = deltaVToOrbit(defs, body);
      cost = Number.isFinite(total) ? { flyby: Math.max(0, total - (legs.at(-1)?.deltaV ?? 0)), orbit: total } : null;
      costs.set(body, cost);
    }
    return cost;
  };
  const rules = defs.rules?.['local'] ?? DEFAULT_UNIVERSE_RULES;
  const factsOf = (vehicle: VehicleDef): VehicleFacts => {
    const can = analyzeVehicle(defs, vehicle, { rules, reachCost });
    const words = (defs.sections[`visuals/vehicles/${vehicle.id}`] ?? {}) as Words;
    const flies = can.stages.length > 0;
    return {
      id: vehicle.id,
      name: words.title ?? vehicle.name,
      kind: vehicle.kind,
      tagline: words.tagline ?? '',
      blurb: words.description ?? '',
      badge: words.badge ?? null,
      difficulty: words.difficulty ?? null,
      massKg: Math.round(can.massWet),
      heightM: Math.round(can.height * 10) / 10,
      diameterM: Math.round(can.diameter * 10) / 10,
      seats: can.crewCapacity,
      stages: can.stages.length,
      deltaV: flies ? Math.round(can.deltaVTotal) : null,
      reach: can.reach.filter((r) => r.bodyId !== defs.rootBodyId && r.kind === 'orbit' && r.margin >= 0 && !r.needsRefuel).map((r) => r.bodyId),
      padClass: flies ? can.padClass : null,
      picture: pictures[`vehicle:${vehicle.id}`]?.[0] ?? null,
    };
  };
  return {
    v: 1,
    defsHash: hashLibrary(defs),
    vehicles: offeredVehicles(defs).map(factsOf),
    places: Object.values(defs.sites)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((site) => ({ id: site.id, name: site.name, bodyName: defs.bodies[site.bodyId]!.name, pads: padsOf(site).map((p) => ({ id: p.id, name: p.name, padClass: p.class })), pictures: [...(pictures[`place:${site.id}`] ?? [])] })),
  };
}

/** Write it into the assets of a build; returns the file's name. */
export function writeMenuFacts(facts: MenuFacts, assets: string): string {
  const text = JSON.stringify(facts);
  const name = `menu-facts-${contentHashOf(Buffer.from(text)).slice(0, 16)}.json`;
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, name), text);
  return name;
}
