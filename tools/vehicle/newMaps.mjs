/**
 * The maps of decks, rooms, plants and solar sheets, made by code: 512 px, seamless (a leaf card has edges), with their
 * reduced copies. Prints the mean of each for `MAP_MEANS` (src/render/vehicle/materials.ts).
 *
 *   npx tsx tools/vehicle/newMaps.mjs [nonskid|floor|solar|leaf ...]
 */
import path from 'node:path';
import { ASSETS_DIR, libraryFile, writeCoarse } from './coarse.ts';
import { Field, Image, cavity, clamp, fbm, hash, linear, mix, normalMap, smooth, srgb, worley } from './texlib.ts';

const S = 512;

function save(name, img) {
  const file = libraryFile(name);
  const bytes = img.save(path.join(ASSETS_DIR, file));
  writeCoarse(file, img);
  const sum = [0, 0, 0];
  for (let i = 0; i < img.data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += name.endsWith('_albedo') ? linear(img.data[i + c] / 255) : img.data[i + c] / 255;
  console.log(`${name}: [${sum.map((x) => +(x / S / S).toFixed(3)).join(', ')}], ${(bytes / 1024).toFixed(0)} kB`);
}
/** Distance to the nearest line of a grid of `n` cells a tile, in cells. */
const toLine = (x, n) => Math.abs(((x * n + 0.5) % 1) - 0.5);

const recipes = {
  // Tile 2.4 m: grit in dark resin, laid with a roller in ridges across the deck. Nothing in it is larger than a hand: a deck is a
  // hundred tiles long, and a stain that comes back in each of them is a weave from the air. The ridges are low: under a low Sun
  // they would be stripes from one end of the deck to the other.
  nonskid() {
    const grit = Field.from(S, S, (u, v) => smooth(0.55, 0.1, worley(u, v, 170, 170, 11, 1).f1));
    const ridge = (u, v) => 0.5 + 0.5 * Math.sin(2 * Math.PI * (v * 60 + 1.2 * fbm(u, v, 6, 6, 3, 12)));
    const height = Field.from(S, S, (u, v, x, y) => 0.0003 * ridge(u, v) * fbm(u, v, 24, 24, 2, 13) + 0.0007 * grit.at(x, y));
    const ao = cavity(height, 2, 90);
    const mottle = (u, v) => fbm(u, v, 32, 32, 3, 15);
    save('nonskid_n', normalMap(height, 2.4, 0.7));
    save('nonskid_albedo', Image.from(S, S, (u, v, x, y) => {
      const k = 0.0575 * (0.75 + 0.4 * mottle(u, v)) * (0.8 + 0.35 * grit.at(x, y)) * (0.7 + 0.3 * ao.at(x, y));
      return [srgb(k), srgb(k * 1.02), srgb(k * 1.06)];
    }));
    save('nonskid_orm', Image.from(S, S, (u, v, x, y) => [0.6 + 0.4 * ao.at(x, y), 0.962 - 0.1 * mottle(u, v), 1]));
  },
  // Tile 0.6 m, one floor tile: round studs 25 mm across every 50 mm, a seam round the tile.
  floor() {
    const stud = (u, v) => smooth(0.29, 0.22, Math.hypot(((u * 12) % 1) - 0.5, ((v * 12) % 1) - 0.5));
    const seam = (u, v) => 1 - smooth(0.002, 0.005, Math.min(toLine(u, 1), toLine(v, 1)));
    const height = Field.from(S, S, (u, v) => 0.0012 * stud(u, v) - 0.0015 * seam(u, v) + 0.00004 * fbm(u, v, 90, 90, 2, 21));
    const ao = cavity(height, 3, 160);
    save('floor_n', normalMap(height, 0.6, 0.8));
    save('floor_albedo', Image.from(S, S, (u, v, x, y) => {
      const k = (0.2 + 0.03 * fbm(u, v, 7, 7, 4, 22) + 0.03 * stud(u, v)) * (0.65 + 0.35 * ao.at(x, y)) * (1 - 0.6 * seam(u, v));
      return [srgb(k * 0.97), srgb(k), srgb(k * 1.02)];
    }));
    save('floor_orm', Image.from(S, S, (u, v, x, y) => [0.5 + 0.5 * ao.at(x, y), 0.95 - 0.12 * stud(u, v) + 0.05 * (fbm(u, v, 40, 40, 2, 23) - 0.5), 1]));
  },
  // Tile 0.64 m: 8 x 4 cells with clipped corners on a white backing, two silver busbars down each.
  solar() {
    const cell = (u, v) => {
      const [a, b] = [Math.abs(((u * 8) % 1) - 0.5) * 80, Math.abs(((v * 4) % 1) - 0.5) * 160];
      return smooth(0.6, -0.6, Math.max(a - 38.8, b - 78.8, (a + b - 111) / Math.SQRT2));
    };
    const wire = (u, v) => {
      const a = Math.abs((((u * 16) % 1) - 0.5) * 40);
      return Math.max(smooth(1.3, 0.5, a), 0.12 * smooth(0.5, 0.2, toLine(v, 160)));
    };
    save('solar_albedo', Image.from(S, S, (u, v) => {
      const [c, w] = [cell(u, v), wire(u, v)];
      const tone = 0.8 + 0.4 * hash(Math.floor(u * 8), Math.floor(v * 4), 31);
      const dark = [0.008 * tone, 0.013 * tone, 0.042 * tone];
      return dark.map((d) => srgb(mix(0.42, mix(d, 0.5, w), c)));
    }));
    save('solar_orm', Image.from(S, S, (u, v) => [1, mix(0.95, 0.5, cell(u, v)), mix(0, 0.9, cell(u, v))]));
  },
  // One card 0..1: a sprig with leaves in pairs, stem at the bottom of the picture.
  leaf() {
    const leaves = Array.from({ length: 13 }, (_, i) => {
      const t = i === 12 ? 1 : Math.floor(i / 2) / 6;
      const side = i === 12 ? 0 : i % 2 ? 1 : -1;
      const r = hash(i, 0, 41);
      return { x: 0.5 + 0.02 * side, y: 0.86 - 0.62 * t - 0.03 * r, a: side * (1.15 - 0.45 * t + 0.2 * (r - 0.5)), l: (i === 12 ? 0.21 : 0.4 - 0.14 * t) * (0.9 + 0.2 * r), tone: 0.75 + 0.5 * hash(i, 1, 41) };
    });
    // The leaf on top at a place: how far across it (-1..1), how far along (0..1), its tone.
    const at = (u, v) => {
      let hit = null;
      for (const q of leaves) {
        const [dx, dy] = [u - q.x, q.y - v];
        const [s, c] = [Math.sin(q.a), Math.cos(q.a)];
        const along = (dx * s + dy * c) / q.l;
        if (along <= 0 || along >= 1) continue;
        const half = 0.3 * Math.sin(Math.PI * along ** 0.75) * q.l;
        const across = (dx * c - dy * s) / Math.max(half, 1e-6);
        if (Math.abs(across) < 1) hit = { across, along, tone: q.tone };
      }
      return hit;
    };
    const stem = (u, v) => v > 0.22 && Math.abs(u - 0.5) < 0.008 + 0.006 * v;
    const img = Image.from(S, S, (u, v) => {
      const q = at(u, v);
      // Outside the leaves too the picture is green: what is cut away must not bleed into the edge.
      const k = (q ? q.tone * (0.85 + 0.35 * Math.abs(q.across)) * (Math.abs(q.across) < 0.07 ? 1.5 : 1) : 1) * (0.85 + 0.3 * fbm(u, v, 24, 24, 3, 42));
      return [srgb(0.062 * k), srgb(0.15 * k), srgb(0.03 * k)];
    }).alpha((u, v) => (stem(u, v) || at(u, v) ? 1 : 0));
    save('leaf_albedo', img);
  },
};

const asked = process.argv.slice(2);
for (const name of asked) if (!recipes[name]) throw new Error(`no map "${name}" (${Object.keys(recipes).join(', ')})`);
for (const [name, make] of Object.entries(recipes)) if (asked.length === 0 || asked.includes(name)) make();
