/**
 * THE DEFINITIONS OF THE ISLAND FIXTURES (fixtures/island-defs.json; contact-docking, builder 15, 2026-12-08).
 *
 * A fixture of an island's bytes proves that a reader of an old version decodes it and that the decoded island then
 * behaves as the old one did - a proof that must stand WHATEVER HAPPENS TO THE FLEET'S VEHICLES. The blobs' crafts name
 * PRODUCT vehicles (an Atoll station, a Kestrel ferry, the Meridian lunar stack) by id and content hash, and a decode binds
 * each craft to the library's vehicle of that id: under the day's data/defs a product change moved the fixtures (c9b6ff59,
 * the Kestrel LF's own escape tower: solstice-kestrel's content hash b88c007ce0126e85 -> 757d19a3fb15ef3c, and every
 * fixture's `visitor`, decoded and written again, stated the new hash - the decode and the continuation were the same to
 * the bit). So the fixtures CARRY THEIR DEFINITIONS BESIDE THEM: the vehicles the five blobs name and every part those
 * vehicles are made of, frozen from the library of the commit that wrote island-v5.bin (the file's `commit`), recorded by
 * out/scratch/contact-docking/b15/record-defs.test.ts on that commit's export (it wrote them only because every vehicle hash
 * the blobs state is that library's and every member of every blob decodes and flies on to the record's bytes there).
 *
 * `fixtureLibrary(live)`: the live library with ITS PARTS AND VEHICLES REPLACED BY THE FROZEN ONES - exactly those, nothing
 * of data/defs' parts or vehicles beside them (a part a fixture needs and the file lacks is a decode that fails, naming it).
 * Every frozen definition is held to the hash the file states for it (`vehicleHash`, `partFingerprint`): a file edited by
 * hand, or a change of what the codec hashes of a definition, fails here, naming it. What stays live: the bodies (a change
 * of a body's simulated fields - gravity, rotation, the air - moves these fixtures as it moves the golden flight: the lead's
 * decision), the sites, the rules documents and the sections (nothing of an island in orbit reads
 * them); the resource list is not read by the simulation (a part's resources are kilograms in the vessel).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import { partFingerprint, vehicleHash } from '@/sim/vessel';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'island-defs.json');

export interface FixtureDefs {
  what: string;
  /** The commit whose library the definitions were taken from (the commit that wrote island-v5.bin). */
  commit: string;
  /** That library's hash (`hashLibrary`). */
  library: string;
  vehicles: Record<string, { hash: string; def: VehicleDef }>;
  parts: Record<string, { fingerprint: string; def: PartDef }>;
}

let cached: FixtureDefs | null = null;
/** The file as written (parsed once). */
export function fixtureDefs(): FixtureDefs {
  cached ??= JSON.parse(fs.readFileSync(FILE, 'utf8')) as FixtureDefs;
  return cached;
}

/** The live library with its parts and vehicles replaced by the fixtures' frozen ones (each held to the hash the file states). A new object: `live` is not touched. */
export function fixtureLibrary(live: DefLibrary): DefLibrary {
  const frozen = fixtureDefs();
  const vehicles: Record<string, VehicleDef> = {};
  const parts: Record<string, PartDef> = {};
  // (A fresh copy of each definition: the codec's hash caches are by object, and no test shares the file's objects.)
  for (const [id, v] of Object.entries(frozen.vehicles)) {
    const def = structuredClone(v.def);
    if (def.id !== id) throw new Error(`fixtures/island-defs.json: the vehicle under "${id}" is "${def.id}"`);
    const h = vehicleHash(def);
    if (h !== v.hash) throw new Error(`fixtures/island-defs.json: vehicle "${id}" hashes ${h}, the file states ${v.hash} (the file was edited, or what the vessel codec hashes of a vehicle changed)`);
    vehicles[id] = def;
  }
  for (const [id, p] of Object.entries(frozen.parts)) {
    const def = structuredClone(p.def);
    if (def.id !== id) throw new Error(`fixtures/island-defs.json: the part under "${id}" is "${def.id}"`);
    const f = partFingerprint(def);
    if (f !== p.fingerprint) throw new Error(`fixtures/island-defs.json: part "${id}" has the fingerprint ${f}, the file states ${p.fingerprint} (the file was edited, or what the vessel codec fingerprints of a part changed)`);
    // (What a fairing closes in is a shape, which the frozen file does not state: the live definition's. The bytes go on naming the
    // definition by the fingerprint they were written under, which is kept for the object.)
    const cover = live.parts[id]?.modules.find((m) => m.type === 'fairing')?.cover;
    for (const m of def.modules) if (m.type === 'fairing' && cover) m.cover = cover;
    parts[id] = def;
  }
  return { ...live, parts, vehicles, assemblies: {} };
}
