/**
 * A small tree of made-up terrain under the names the library's home bodies use, for a server where the baked tiles
 * are not (CI): `TILES_DIR=<dir>`. The bodies are the terrain fixtures of the unit suites.
 *
 *   npx tsx tools/dev/synthetic-tiles.ts <dir>
 */
import fs from 'node:fs';
import path from 'node:path';
import { syntheticTileRoot } from '../terrain-core/fixtures';

const out = process.argv[2];
if (!out) {
  console.error('usage: npx tsx tools/dev/synthetic-tiles.ts <dir>');
  process.exit(2);
}
const root = await syntheticTileRoot();
for (const set of ['earth', 'moon']) {
  fs.cpSync(path.join(root, `fixture-${set}`), path.join(out, set), { recursive: true });
  const file = path.join(out, set, 'manifest.json');
  fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as object), tileset: set }));
}
console.log(`synthetic tiles: earth and moon in ${out}`);
