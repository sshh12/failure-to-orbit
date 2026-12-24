/** All packs of things and places: which there are, making them, and whether those on record are of today's definitions and tiles. */
import fs from 'node:fs';
import path from 'node:path';
import type { DefLibrary } from '../../src/core/contracts/defs';
import type { PlaceDef } from '../../src/core/contracts/things';
import { padsOf } from '../../src/core/defs/sites';
import { kindOf, PACK_LIMITS, type ListedPack, type PackList } from '../../src/core/packs';
import { createTerrainProvider, type TerrainAuthority } from '../../src/terrain';
import { createFsTileSource } from '../../src/terrain/fsTileSource';
import { loadLibrary, repoRoot, tilesRoot } from '../sim/realWorld';
import { bakeKit, kitPrint, type KitSources } from './kit';
import { structureLookId, structuresOf, vehicleLookId } from './look';
import { LookStore, warm } from './lookStore';
import { contentHashOf } from './packer';
import { bakePlace, needOf, padLooksId, placePrint, spotsOf, type Spot } from './place';
import { writePack, type BakedPack } from './writePack';

export const PLACE_PACKS_FILE = path.join(repoRoot, 'deploy', 'place-packs.json');
export const PLACE_PACKS_OUT = path.join(repoRoot, 'out', 'bake', 'packs');
const KIT: KitSources = { assets: path.join(repoRoot, 'public', 'assets'), stars: path.join(repoRoot, 'data', 'sky', 'stars.f32') };
/** Terrain at full detail within 600 m and coarser to 35 km. */
const TERRAIN_BYTES = 768 * 2 ** 20;

/** One pack there should be: the looks it holds, or the spot it is of. */
interface Wanted {
  of: string;
  looks: string[];
  spot?: Spot;
}

/** Everything the library calls for, what others need first. */
export function wantedPacks(defs: DefLibrary, extra: readonly Spot[] = []): Wanted[] {
  const parts = Object.keys(defs.parts).sort();
  const vehicles = Object.keys(defs.vehicles).sort().map(vehicleLookId);
  const pads = Object.values(defs.sites).flatMap((site) => padsOf(site).map((pad) => ({ site: site.id, pad: pad.id })));
  const { places } = (defs as DefLibrary & { world?: { places: Record<string, PlaceDef> } }).world ?? {};
  return [
    { of: 'kit', looks: [] },
    ...parts.map((id) => ({ of: `look:${id}`, looks: [id] })),
    ...vehicles.map((id) => ({ of: `look:${id}`, looks: [id] })),
    ...pads.map(({ site, pad }) => ({ of: `look:${padLooksId(site, pad)}`, looks: structuresOf(defs, site, pad).map((i) => structureLookId(site, pad, i)) })).filter((p) => p.looks.length > 0),
    { of: 'far', looks: [...parts, ...vehicles] },
    ...[...spotsOf(defs, places), ...extra].map((spot) => ({ of: `place:${spot.id}`, looks: [], spot })),
  ];
}

class Bakery {
  readonly looks: LookStore;
  private readonly terrain = new Map<string, Promise<TerrainAuthority>>();
  private readonly source = createFsTileSource(tilesRoot);

  constructor(readonly defs: DefLibrary) {
    this.looks = new LookStore(defs);
  }

  tileset(body: string): string {
    const terrain = this.defs.bodies[body]?.terrain;
    if (!terrain) throw new Error(`"${body}" has no ground`);
    return terrain.tileset;
  }

  async print({ of, looks, spot }: Wanted): Promise<string> {
    if (of === 'kit') return kitPrint(KIT);
    if (spot) return placePrint(this.defs, spot, this.looks, (await this.source.manifest(this.tileset(spot.body))).contentHash);
    return contentHashOf(Buffer.from(looks.map((id) => this.looks.print(id)).join()));
  }

  async bake({ of, looks, spot }: Wanted, packs: ReadonlyMap<string, BakedPack>): Promise<BakedPack> {
    if (of === 'kit') return bakeKit(KIT);
    if (spot) {
      let terrain = this.terrain.get(spot.body);
      if (!terrain) {
        // One body at a time: each holds hundreds of megabytes.
        this.terrain.clear();
        terrain = createTerrainProvider(this.defs, this.source, { bodies: [spot.body], cacheBytes: TERRAIN_BYTES });
        this.terrain.set(spot.body, terrain);
      }
      const set = this.tileset(spot.body);
      return bakePlace(this.defs, spot, { terrain: await terrain, manifest: await this.source.manifest(set), tiles: path.join(tilesRoot, set), looks: this.looks, packs });
    }
    const made = looks.map((id) => ({ id, ...this.looks.levels(id) }));
    const levels = made.flatMap((m) => (of === 'far' ? m.levels.filter((l) => (l.entry as { level: number }).level === 3) : m.levels));
    // A whole vehicle comes apart into its parts when one stands before it.
    const vehicle = of.startsWith('look:vehicle:') ? this.defs.vehicles[of.slice('look:vehicle:'.length)]! : null;
    const parts = [...new Set(vehicle?.parts.map((p) => p.def))].sort();
    return writePack(of, levels, { looks: Object.fromEntries(made.map((m) => [m.id, m.print])), ground: null }, ['kit', ...parts.map((p) => `look:${p}`)].map((n) => needOf(n, packs)));
  }
}

export const readPackList = (file = PLACE_PACKS_FILE): PackList => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as PackList) : { v: 1, packs: {} });

export interface BakeRequest {
  /** Only these and what they need; absent = all. */
  only?: readonly string[];
  /** Spots beside those the library names. */
  extra?: readonly Spot[];
  cores: number;
  log: (line: string) => void;
}

const kB = (n: number): string => (n / 1000).toFixed(1).padStart(8);

export async function bakePlacePacks({ only, extra, cores, log }: BakeRequest): Promise<Map<string, BakedPack>> {
  const defs = await loadLibrary();
  const bakery = new Bakery(defs);
  const all = wantedPacks(defs, extra);
  for (const of of only ?? []) if (!all.some((w) => w.of === of)) throw new Error(`there is no pack "${of}"`);
  // A place leans on the looks round it, and which those are comes out while it is made: with one place, all but the other places.
  const asked = (w: Wanted): boolean => !only || only.includes(w.of) || (!w.spot && only.some((o) => o === 'far' || o.startsWith('place:') || o.startsWith('look:vehicle:')));
  const wanted = all.filter((w) => asked(w) || w.of === 'kit');
  const missing = [...new Set(wanted.flatMap((w) => w.looks))];
  log(`levels of ${missing.length} looks`);
  await warm(missing, cores);
  const packs = new Map<string, BakedPack>();
  const list = readPackList();
  fs.mkdirSync(PLACE_PACKS_OUT, { recursive: true });
  log(`${'pack'.padEnd(44)}    file kB  wire kB  of its limit`);
  for (const w of wanted) {
    const pack = await bakery.bake(w, packs);
    packs.set(w.of, pack);
    list.packs[w.of] = { hash: pack.hash, bytes: pack.bytes, br: pack.br, from: await bakery.print(w) } satisfies ListedPack;
    fs.writeFileSync(path.join(PLACE_PACKS_OUT, `${pack.hash}.pack`), pack.file);
    fs.writeFileSync(path.join(PLACE_PACKS_OUT, `${pack.hash}.br`), pack.wire);
    log(`${w.of.padEnd(44)} ${kB(pack.bytes)} ${kB(pack.br.bytes)}  ${Math.round((100 * pack.br.bytes) / PACK_LIMITS[kindOf(w.of)])}%`);
  }
  if (!only) for (const of of Object.keys(list.packs)) if (!packs.has(of)) delete list.packs[of];
  list.packs = Object.fromEntries(Object.entries(list.packs).sort(([a], [b]) => (a < b ? -1 : 1)));
  fs.writeFileSync(PLACE_PACKS_FILE, `${JSON.stringify(list, null, 1)}\n`);
  const kept = new Set(Object.values(list.packs).map((p) => p.hash));
  for (const f of fs.readdirSync(PLACE_PACKS_OUT)) if (!kept.has(f.split('.')[0]!)) fs.rmSync(path.join(PLACE_PACKS_OUT, f));
  return packs;
}

/** The packs on record that are missing or of other definitions or tiles than those here. Makes nothing. */
export async function stalePlacePacks(list = readPackList()): Promise<string[]> {
  const defs = await loadLibrary();
  const bakery = new Bakery(defs);
  const out: string[] = [];
  for (const w of wantedPacks(defs)) if (list.packs[w.of]?.from !== (await bakery.print(w))) out.push(w.of);
  return out;
}
