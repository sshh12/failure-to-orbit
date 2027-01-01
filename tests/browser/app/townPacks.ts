/** Makes the looks of the town of tests/render/liteScenes.ts as a bake makes them; prints where a page finds each. */
import fs from 'node:fs';
import { LookStore } from '../../../tools/pack/lookStore';
import { writePack } from '../../../tools/pack/writePack';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { TOWN } from '../../render/liteScenes';

const defs = await loadLibrary();
const store = new LookStore(defs);
const vehicles = [...new Set(TOWN.flat())];
const looks = new Set(vehicles.flatMap((v) => [`vehicle:${v}`, ...defs.vehicles[v]!.parts.map((p) => p.def)]));
const dir = 'out/bake/town';
fs.mkdirSync(dir, { recursive: true });
const packs: Record<string, string> = {};
for (const look of looks) {
  const { file, hash } = writePack(`look:${look}`, store.levels(look).levels, { looks: {}, ground: null });
  fs.writeFileSync(`${dir}/${hash}.pack`, file);
  packs[`look:${look}`] = `/${dir}/${hash}.pack`;
}
console.log(JSON.stringify(packs));
