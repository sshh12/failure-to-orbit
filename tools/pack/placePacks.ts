/** All packs of things and places: which there are, making them, and whether those on record are of today's definitions and tiles. */
import fs from 'node:fs';
import path from 'node:path';
import type { DefLibrary } from '../../src/core/contracts/defs';
import { padsOf } from '../../src/core/defs/sites';
import { FAR_TRIANGLES, firmSpots, groundPackOf, kindOf, MID_TRIANGLES, PACK_LIMITS, type FirmSpot, type ListedPack, type PackList } from '../../src/core/packs';
import { createTerrainProvider } from '../../src/terrain';
import { createFsTileSource } from '../../src/terrain/fsTileSource';
import { loadLibrary, repoRoot, tilesRoot } from '../sim/realWorld';
import { bakeFirm, firmPrint } from './firm';
import { bakeKit, kitPrint, type KitSources } from './kit';
import { structureLookId, structuresOf, vehicleLookId } from './look';
import { codePrint, LookStore, warm } from './lookStore';
import { contentHashOf } from './packer';
import { bakePlace, needOf, padLooksId, placePrint, spotsOf, type PlaceSources, type Spot } from './place';
import { writePack, type BakedPack } from './writePack';

export const PLACE_PACKS_FILE = path.join(repoRoot, 'deploy', 'place-packs.json');
export const PLACE_PACKS_OUT = path.join(repoRoot, 'out', 'bake', 'packs');
const KIT: KitSources = { assets: path.join(repoRoot, 'public', 'assets'), stars: path.join(repoRoot, 'data', 'sky', 'stars.f32') };
/** The programs that make them, beside those of the looks. */
const KIT_MAKERS = ['kit.ts', 'images.ts', 'images.py', 'writePack.ts'];
const PLACE_MAKERS = ['place.ts', 'ground.ts', 'images.ts', 'images.py', '../../src/core/packs/rings.ts'];
const FIRM_MAKERS = ['firm.ts', 'ground.ts', '../../src/core/packs/rings.ts', '../../src/core/packs/firmSpots.ts'];
/** Terrain at full detail within 600 m and coarser to 35 km. */
const TERRAIN_BYTES = 768 * 2 ** 20;

/** One pack there should be: the looks it holds, or the spot it is of, or the place one can stand at. */
interface Wanted {
  of: string;
  looks: string[];
  spot?: Spot;
  firm?: FirmSpot;
}

/** Everything the library calls for, what others need first. */
export function wantedPacks(defs: DefLibrary, extra: readonly Spot[] = []): Wanted[] {
  const parts = Object.keys(defs.parts).sort();
  const vehicles = Object.keys(defs.vehicles).sort().map(vehicleLookId);
  const pads = Object.values(defs.sites).flatMap((site) => padsOf(site).map((pad) => ({ site: site.id, pad: pad.id })));
  return [
    { of: 'kit', looks: [] },
    ...parts.map((id) => ({ of: `look:${id}`, looks: [id] })),
    ...vehicles.map((id) => ({ of: `look:${id}`, looks: [id] })),
    ...pads.map(({ site, pad }) => ({ of: `look:${padLooksId(site, pad)}`, looks: structuresOf(defs, site, pad).map((i) => structureLookId(site, pad, i)) })).filter((p) => p.looks.length > 0),
    { of: 'far', looks: [...parts, ...vehicles] },
    ...[...spotsOf(defs, defs.world?.places), ...extra].map((spot) => ({ of: `place:${spot.id}`, looks: [], spot })),
    ...firmSpots(defs).map((firm) => ({ of: groundPackOf(firm), looks: [], firm })),
  ];
}

class Bakery {
  readonly looks: LookStore;
  private readonly source = createFsTileSource(tilesRoot);

  constructor(readonly defs: DefLibrary) {
    this.looks = new LookStore(defs);
  }

  tileset(body: string): string {
    const terrain = this.defs.bodies[body]?.terrain;
    if (!terrain) throw new Error(`"${body}" has no ground`);
    return terrain.tileset;
  }

  async print({ of, looks, spot, firm }: Wanted): Promise<string> {
    const word = (...of: string[]): string => contentHashOf(Buffer.from(of.join()));
    if (of === 'kit') return word(codePrint(KIT_MAKERS), kitPrint(KIT));
    if (spot) return word(this.looks.makers, codePrint(PLACE_MAKERS), placePrint(this.defs, spot, this.looks, (await this.source.manifest(this.tileset(spot.body))).contentHash));
    if (firm) return word(codePrint(FIRM_MAKERS), firmPrint(this.defs, firm, (await this.source.manifest(this.tileset(firm.body))).contentHash));
    return word(this.looks.makers, ...looks.map((id) => this.looks.print(id)));
  }

  async bake({ of, looks, spot, firm }: Wanted, packs: PlaceSources['packs']): Promise<BakedPack> {
    if (of === 'kit') return bakeKit(KIT);
    const at = spot ?? firm;
    if (at) {
      // A provider of its own: one that still held tiles of another place would answer from those, and the same place come out another pack.
      const terrain = await createTerrainProvider(this.defs, this.source, { bodies: [at.body], cacheBytes: TERRAIN_BYTES });
      const set = this.tileset(at.body);
      const ground = { terrain, manifest: await this.source.manifest(set), tiles: path.join(tilesRoot, set) };
      return firm ? bakeFirm(this.defs, firm, ground) : bakePlace(this.defs, spot!, { ...ground, looks: this.looks, packs });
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
  /** Only these, and those that lean on one that comes out another; absent = all. */
  only?: readonly string[];
  /** Spots beside those the library names. */
  extra?: readonly Spot[];
  cores: number;
  log: (line: string) => void;
}

const kB = (n: number): string => (n / 1000).toFixed(1).padStart(8);

/** The packs that lean on one which is not, or no longer, the one on the list. */
export const outOfStep = ({ packs }: PackList): string[] => Object.keys(packs).filter((of) => Object.entries(packs[of]!.needs).some(([need, hash]) => packs[need]?.hash !== hash));

/** Triangles drawn at each level of the pack's look, and which level has more than it should. */
function trianglesIn({ header }: BakedPack): string {
  const count = new Map<number, number>();
  for (const e of header.entries) if (e.kind === 'mesh') count.set(e.level, Math.max(count.get(e.level) ?? 0, e.pieces.reduce((s, p) => s + (p.i[1] / 3) * p.rest.length, 0)));
  const most: Record<number, number> = { 2: MID_TRIANGLES, 3: FAR_TRIANGLES };
  return [...count].sort(([a], [b]) => a - b).map(([level, n]) => `${n}${n > (most[level] ?? Infinity) ? ` (over ${most[level]})` : ''}`).join(' / ');
}

export async function bakePlacePacks({ only, extra, cores, log }: BakeRequest): Promise<Map<string, BakedPack>> {
  const defs = await loadLibrary();
  const bakery = new Bakery(defs);
  const all = wantedPacks(defs, extra);
  for (const of of only ?? []) if (!all.some((w) => w.of === of)) throw new Error(`there is no pack "${of}"`);
  const list = readPackList();
  const made = new Map<string, BakedPack>();
  const packs = new Map<string, Pick<BakedPack, 'hash' | 'br'>>(only ? Object.entries(list.packs) : []);
  const due = (): Wanted[] => {
    const behind = only ? new Set([...only, ...outOfStep(list)]) : null;
    return all.filter((w) => !made.has(w.of) && (!behind || behind.has(w.of)));
  };
  const warmed = new Set<string>();
  fs.mkdirSync(PLACE_PACKS_OUT, { recursive: true });
  // What others need comes first: whoever leans on what has just changed is due by the time it is looked at.
  for (const w of all) {
    const now = due();
    if (!now.includes(w)) continue;
    if (w.looks.some((id) => !warmed.has(id))) {
      const cold = [...new Set(now.flatMap((x) => x.looks))].filter((id) => !warmed.has(id));
      log(`levels of ${cold.length} looks`);
      await warm(cold, cores);
      for (const id of cold) warmed.add(id);
    }
    if (made.size === 0) log(`${'pack'.padEnd(44)}    file kB  wire kB  of its limit  most triangles of one look, by level`);
    const pack = await bakery.bake(w, packs);
    made.set(w.of, pack);
    packs.set(w.of, pack);
    list.packs[w.of] = { hash: pack.hash, bytes: pack.bytes, br: pack.br, from: await bakery.print(w), needs: Object.fromEntries(pack.header.needs.map((n) => [n.of, n.hash])) } satisfies ListedPack;
    fs.writeFileSync(path.join(PLACE_PACKS_OUT, `${pack.hash}.pack`), pack.file);
    fs.writeFileSync(path.join(PLACE_PACKS_OUT, `${pack.hash}.br`), pack.wire);
    log(`${w.of.padEnd(44)} ${kB(pack.bytes)} ${kB(pack.br.bytes)}  ${`${Math.round((100 * pack.br.bytes) / PACK_LIMITS[kindOf(w.of)])}%`.padEnd(12)}  ${trianglesIn(pack)}`);
  }
  if (!only) for (const of of Object.keys(list.packs)) if (!made.has(of)) delete list.packs[of];
  list.packs = Object.fromEntries(Object.entries(list.packs).sort(([a], [b]) => (a < b ? -1 : 1)));
  fs.writeFileSync(PLACE_PACKS_FILE, `${JSON.stringify(list, null, 1)}\n`);
  const kept = new Set(Object.values(list.packs).map((p) => p.hash));
  for (const f of fs.readdirSync(PLACE_PACKS_OUT)) if (!kept.has(f.split('.')[0]!)) fs.rmSync(path.join(PLACE_PACKS_OUT, f));
  return made;
}

/**
 * The packs on record that are missing, made from or with something else than what is here, or that lean on a pack which is
 * not on record. Makes nothing.
 */
export async function stalePlacePacks(list = readPackList()): Promise<string[]> {
  const defs = await loadLibrary();
  const bakery = new Bakery(defs);
  const out = new Set(outOfStep(list));
  for (const w of wantedPacks(defs)) if (list.packs[w.of]?.from !== (await bakery.print(w))) out.add(w.of);
  return [...out].sort();
}
