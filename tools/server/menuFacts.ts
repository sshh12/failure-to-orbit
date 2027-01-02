/** The table of ships and places for the menu (src/shell/facts.ts). A build carries it as assets/menu-facts-<hash>.json (menuPlugin.ts). */
import type { DefLibrary, VehicleDef } from '../../src/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '../../src/core/contracts/net';
import type { VehicleCapabilities } from '../../src/core/contracts/vehicle';
import { hashLibrary } from '../../src/core/defs/hash';
import { padsOf } from '../../src/core/defs/sites';
import { firmSpotOf, groundPackOf, type PackList } from '../../src/core/packs';
import type { MenuFacts, PictureRef, VehicleFacts } from '../../src/shell/facts';
import { menuLibraryOf } from '../../src/shell/library';
import { offeredVehicles } from '../../src/shell/screens';
import { deltaVToOrbit } from '../../src/sim/nav/reach';
import { analyzeVehicle, idealDeltaV } from '../../src/sim/vessel/analyze';
import { DIAMETER_TOLERANCE, LIMIT_TOLERANCE } from '../../src/sim/vessel/validate';
import { fliesFromPad } from '../../src/universe/kinds';
import placePacks from '../../deploy/place-packs.json';

const packs: Readonly<Record<string, Pick<PackList['packs'][string], 'hash'>>> = placePacks.packs;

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

/** The mass that uses up what a ship has left in low orbit when every stage carries it too, and with which it still leaves its pad. */
function payloadOf({ stages, deltaVInOrbit }: VehicleCapabilities): number | null {
  if (deltaVInOrbit === null) return null;
  const toOrbit = idealDeltaV(stages) - deltaVInOrbit;
  const first = stages.find((s) => s.massStart > s.massEnd)!;
  const carries = (kg: number): boolean => {
    const loaded = stages.map((s) => {
      if (s.massStart <= s.massEnd) return s;
      const less = Math.log((s.massStart + kg) / (s.massEnd + kg)) / Math.log(s.massStart / s.massEnd);
      return { ...s, deltaVVac: s.deltaVVac * less, deltaVSeaLevel: s.deltaVSeaLevel * less };
    });
    return idealDeltaV(loaded) >= toOrbit && first.twrSeaLevel * first.massStart > first.massStart + kg;
  };
  let [least, most] = [0, first.massStart];
  while (most - least > 1) {
    const kg = (least + most) / 2;
    if (carries(kg)) least = kg;
    else most = kg;
  }
  return least;
}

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
  // (One table for every universe a page may meet: it holds while they classify a craft alike.)
  const limits = JSON.stringify(rules.pads.classLimits);
  for (const other of Object.values(defs.rules ?? {})) if (JSON.stringify(other.pads.classLimits) !== limits) throw new Error(`menu facts: the rules ${other.id} have other pad classes than ${rules.id}`);
  const library = menuLibraryOf(defs);
  // (A lost ship is launched again whether or not the menu offers its like.)
  const asked = Object.values(defs.vehicles).filter((v) => library.shown.includes(v.id) || fliesFromPad(v));
  const capabilities = Object.fromEntries(asked.map((v) => [v.id, analyzeVehicle(defs, v, { rules, reachCost })]));
  const factsOf = (vehicle: VehicleDef): VehicleFacts => {
    const can = capabilities[vehicle.id]!;
    const words = (defs.sections[`visuals/vehicles/${vehicle.id}`] ?? {}) as Words;
    const flies = can.stages.length > 0;
    const payload = flies ? payloadOf(can) : null;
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
      payloadKg: payload === null ? null : Math.round(payload / 100) * 100,
      reach: can.reach.filter((r) => r.bodyId !== defs.rootBodyId && r.kind === 'orbit' && r.margin >= 0 && !r.needsRefuel).map((r) => r.bodyId),
      padClass: flies ? can.padClass : null,
      picture: pictures[`vehicle:${vehicle.id}`]?.[0] ?? null,
    };
  };
  return {
    v: 1,
    defsHash: hashLibrary(defs),
    vehicles: offeredVehicles(library).map((v) => factsOf(defs.vehicles[v.id]!)),
    places: Object.values(defs.sites)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((site) => ({ id: site.id, name: site.name, bodyName: defs.bodies[site.bodyId]!.name, pads: padsOf(site).map((p) => ({ id: p.id, name: p.name, padClass: p.class })), pictures: [...(pictures[`place:${site.id}`] ?? [])] })),
    library,
    grounds: Object.fromEntries(
      Object.keys(library.places).flatMap((place) => {
        const spot = firmSpotOf(defs, place);
        const pack = spot && packs[groundPackOf(spot)];
        return pack ? [[place, pack.hash]] : [];
      }),
    ),
    capabilities,
    padLimitTolerance: { massShare: LIMIT_TOLERANCE, diameter: DIAMETER_TOLERANCE },
  };
}
