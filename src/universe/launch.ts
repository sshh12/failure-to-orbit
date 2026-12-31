/**
 * WHAT A LAUNCH PUTS ON A PAD: the rows of the craft that go up, the vehicle first and then every load, each a craft of its own with
 * its own id from here on. Until a host has built the vessel the rows say where each load rides; the build reads it there, so that
 * what a store kept is built as well as what was asked for just now.
 */
import type { DefLibrary, VehicleDef } from '@/core/contracts/defs';
import type { AccountId } from '@/core/contracts/ids';
import type { SpawnRequest } from '@/core/contracts/session';
import type { LoadRequest } from '@/core/contracts/things';
import type { CraftRow } from '@/core/contracts/universe';
import { composeLaunch, type LaunchBuild } from '@/core/defs/loads';
import { ownerAsked } from '@/core/rights';
import { assemblyId } from '@/sim/vessel/ids';
import type { UniverseCore } from './core';
import { slotRefusal } from './keep';
import { kindOf } from './kinds';
import type { VehicleFacts } from './records';

/** What a launch says beside its vehicle and its pad. */
export type Launched = Pick<SpawnRequest, 'owner' | 'access' | 'load'>;

interface Load extends Pick<LoadRequest, 'bay' | 'resources'> {
  vehicle: string;
  name: string;
  /** Which craft of the launch carries it: 0 is the launched vehicle, 1 the first load. */
  by: number;
}

/** Every load of a launch, each followed by what it carries: the order they are built in. */
export function loadsOf(defs: Pick<DefLibrary, 'vehicles'>, load: readonly LoadRequest[] = []): Load[] {
  const out: Load[] = [];
  const add = (by: number, list: readonly LoadRequest[]): void => {
    for (const l of list) {
      out.push({ vehicle: l.vehicle, name: l.name?.trim() || (defs.vehicles[l.vehicle]?.name ?? l.vehicle), bay: l.bay, by, ...(l.resources ? { resources: l.resources } : {}) });
      add(out.length, l.load ?? []);
    }
  };
  add(0, load);
  return out;
}

/** The craft of a launch as the row of its vessel holds them. An owner is a wish, asked again when the pad is there: who has left the crew by then has it themselves. */
export function craftsOfLaunch(u: UniverseCore, accountId: AccountId | null, name: string, facts: VehicleFacts, launched: Launched, tick: number): { id: string; crafts: CraftRow[] } {
  const loads = loadsOf(u.defs, launched.load);
  const ids = [facts, ...loads.map((l) => ({ vehicleId: l.vehicle }))].map((v) => u.craftIds.next(v.vehicleId));
  const ownerId = accountId === null ? null : (ownerAsked(accountId, launched.owner, u.crews) ?? accountId);
  const row = (craftId: string, vehicleId: string, called: string, command: boolean): CraftRow => ({
    craftId, parent: null, ownerId, vehicleId, name: called, command, station: false, advanceLimit: null, abandonedBy: null, joinedTick: tick,
    ...(launched.access ? { access: launched.access } : {}),
    ...(ownerId !== null && ownerId !== accountId ? { placedBy: accountId! } : {}),
  });
  const crafts = [row(ids[0]!, facts.vehicleId, name, facts.command)];
  loads.forEach((l, i) => crafts.push({ ...row(ids[i + 1]!, l.vehicle, l.name, isFlown(u.defs, l.vehicle)), stowed: { by: ids[l.by]!, bay: l.bay, ...(l.resources ? { resources: l.resources } : {}) } }));
  return { id: ids.length === 1 ? ids[0]! : assemblyId(ids[0]!, ids[1]!, tick), crafts };
}

const isFlown = (defs: Pick<DefLibrary, 'vehicles' | 'parts'>, vehicle: string): boolean => defs.vehicles[vehicle]?.parts.some((p) => defs.parts[p.def]?.modules.some((m) => m.type === 'command')) === true;

/** The launch the rows of a vessel nobody has built yet describe; null when they describe none, or one that this library cannot build. */
export function launchOfRows(defs: DefLibrary, crafts: readonly Readonly<Pick<CraftRow, 'craftId' | 'vehicleId' | 'name' | 'stowed'>>[]): LaunchBuild | null {
  const [carrier, ...loads] = crafts;
  const vehicle = carrier && defs.vehicles[carrier.vehicleId];
  if (!vehicle || loads.some((c) => c.stowed === undefined)) return null;
  const inside = (craftId: string): LoadRequest[] => loads.filter((c) => c.stowed!.by === craftId).map(({ stowed, ...c }) => ({ bay: stowed!.bay, vehicle: c.vehicleId, name: c.name, ...(stowed!.resources ? { resources: stowed!.resources } : {}), load: inside(c.craftId) }));
  const build = composeLaunch(vehicle, inside(carrier.craftId), defs);
  if (typeof build === 'string' || build.crafts.length !== crafts.length) return null;
  build.crafts.forEach((c, i) => (c.craftId = crafts[i]!.craftId));
  return build;
}

/** What a pad is asked to take of a vehicle with loads, from what it is asked to take of the vehicle alone. A string: why it does not go up like this. */
export function ladenFacts(defs: DefLibrary, vehicle: VehicleDef, load: readonly LoadRequest[], bare: VehicleFacts): VehicleFacts | string {
  const build = composeLaunch(vehicle, load, defs);
  const empty = composeLaunch(vehicle, [], defs);
  if (typeof build === 'string') return build;
  if (typeof empty === 'string') return empty;
  const diameter = bare.diameter + (build.diameter - empty.diameter);
  return { ...bare, massKg: bare.massKg + (build.mass - empty.mass), diameter, radius: Math.max(bare.radius, build.height / 2, diameter / 2) };
}

/** Why an account has no room for a launch and all it carries, or null. */
export function launchRefusal(u: UniverseCore, accountId: AccountId, vehicleId: string, load?: readonly LoadRequest[]): string | null {
  const all = [vehicleId, ...loadsOf(u.defs, load).map((l) => l.vehicle)];
  const [ships, structures] = [false, true].map((built) => all.filter((v) => (kindOf(u, v) === 'structure') === built));
  for (const kind of [ships!, structures!]) {
    const no = kind.length === 0 ? null : slotRefusal(u, accountId, kind[0]!, kind.length);
    if (no !== null) return no;
  }
  return null;
}
