/**
 * The body library of data/defs: the 32 bodies resolve through the loader about one Sun, each has a sphere of influence
 * and appears in a body snapshot; every credit stands under a group of the Credits screen and names what it must.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '../../../src/core/contracts/defs';
import { fsDefSource } from '../../../src/core/defs/fsSource';
import { loadDefs } from '../../../src/core/defs/loader';
import { createBodySystem, type BodySystem } from '../../../src/sim/bodies/bodySystem';
import { BODY_LIST, repoRoot, utOf } from './fixtures';

const DEFS = path.join(repoRoot, 'data', 'defs');
/** The planet bake's own list of its sources: its output, merged into the library's credits by the activation. */
const BAKE_CREDITS = path.join(repoRoot, 'data', 'staged', 'credits.json');

interface CreditEntry {
  id: string;
  category?: string;
  title: string;
  bodies: string[];
}
const credits = (file: string): CreditEntry[] => (JSON.parse(readFileSync(file, 'utf8')) as { entries: CreditEntry[] }).entries;
/** An entry without the group of the Credits screen, which the merge added (tools/bodies/activate.mjs). */
const bare = (e: CreditEntry): string => JSON.stringify(Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'category')));

let live: DefLibrary;
let system: BodySystem;
beforeAll(async () => {
  live = await loadDefs(fsDefSource(DEFS));
  system = createBodySystem(live);
});

describe('data/defs is the library, by itself', () => {
  it('data/defs/bodies holds exactly the 32 bodies and the table of radii', () => {
    const files = readdirSync(path.join(DEFS, 'bodies')).sort();
    expect(files).toEqual([...BODY_LIST.map((id) => `${id}.json`), 'radii.json'].sort());
    expect(Object.keys(live.bodies).length).toBe(32);
  });

  it('the credits: every entry grouped, no id twice, and the bake\'s own list wholly among them', () => {
    const mine = credits(path.join(DEFS, 'visuals', 'credits.json'));
    const ids = mine.map((e) => e.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    expect(mine.filter((e) => e.category === undefined).map((e) => e.id)).toEqual([]);
    expect(mine.length).toBeGreaterThanOrEqual(53);
    if (existsSync(BAKE_CREDITS)) {
      const have = new Set(mine.map(bare));
      expect(credits(BAKE_CREDITS).filter((e) => !have.has(bare(e))).map((e) => e.id)).toEqual([]);
    }
  });
});

describe('the live library: the Sun-rooted set of 32 bodies', () => {
  it('holds the 32 bodies and its root is the Sun as star and attractor', () => {
    expect(Object.keys(live.bodies).sort()).toEqual([...BODY_LIST].sort());
    expect(live.rootBodyId).toBe('sun');
    expect(live.bodies[live.rootBodyId]!.emission).not.toBeNull();
    expect(system.rootId).toBe('sun');
    expect(system.starId).toBe('sun');
    expect(Object.values(live.bodies).filter((b) => b.terrain !== null).length).toBe(27);
  });

  it('every body resolves through the loader, has a sphere of influence and appears in a body snapshot', () => {
    const ut = utOf(2030, 1, 1);
    const snapshot = system.buildBodySnapshots(ut);
    expect(snapshot.map((b) => b.id).sort()).toEqual([...BODY_LIST].sort());
    for (const id of BODY_LIST) {
      const def = live.bodies[id]!;
      expect(def.id, id).toBe(id);
      const info = system.body(id);
      if (id === system.rootId) {
        expect(info.parentId, id).toBeNull();
        continue;
      }
      // outside its own surface, inside its distance from its parent, and inside its parent's sphere
      expect(Number.isFinite(info.soiRadius), id).toBe(true);
      expect(info.soiRadius, id).toBeGreaterThan(def.radius);
      const rel = system.stateRelParent(id, ut).r;
      const distance = Math.hypot(rel.x, rel.y, rel.z);
      expect(info.soiRadius, id).toBeLessThan(distance);
      const parent = system.body(info.parentId!);
      if (parent.id !== system.rootId) expect(distance, id).toBeLessThan(parent.soiRadius!);
      const shown = snapshot.find((b) => b.id === id)!;
      expect([shown.rRoot.x, shown.rRoot.y, shown.rRoot.z, shown.sunDistance].every(Number.isFinite), id).toBe(true);
      expect(shown.soiRadius, id).toBe(info.soiRadius);
    }
  });

  it('every body that came with the activation and has baked data is named by the credits of its data', () => {
    const mine = credits(path.join(DEFS, 'visuals', 'credits.json'));
    const before = new Set(['earth', 'moon', 'sun']);
    const withMaps = readdirSync(path.join(DEFS, 'render'))
      .filter((f) => f.endsWith('.maps.json'))
      .map((f) => f.slice(0, -'.maps.json'.length));
    const baked = Object.values(live.bodies).filter((b) => !before.has(b.id) && (b.terrain !== null || withMaps.includes(b.id)));
    expect(baked.length).toBe(29);
    const tiles = path.join(repoRoot, 'data', 'tiles');
    for (const b of baked) {
      const named = mine.filter((e) => e.bodies.includes(b.name));
      // the table of radii and orientations names every body
      expect(named.length, `${b.id}: credits that name ${b.name}`).toBeGreaterThanOrEqual(1);
      // a giant's maps are a source of their own beside it
      if (withMaps.includes(b.id)) expect(named.length, `${b.id}: its maps`).toBeGreaterThanOrEqual(2);
      // a baked tile set states its sources (the manifest's attribution, one line a source): as many credits name the body
      const manifest = b.terrain ? path.join(tiles, b.terrain.tileset, 'manifest.json') : null;
      if (manifest && existsSync(manifest)) {
        const attribution = (JSON.parse(readFileSync(manifest, 'utf8')) as { attribution: string[] }).attribution;
        expect(named.length, `${b.id}: ${attribution.length} sources in its tile set's manifest`).toBeGreaterThanOrEqual(attribution.length);
      }
    }
  });
});
