/**
 * WHAT A SHARD KEEPS RESIDENT OF THE GROUND: the terrain authority is made with
 * NOTHING preloaded, and this file holds, under slots of its own, exactly what the simulation is promised:
 *
 *   the HOME bodies       (the planet systems of the launch sites: `BodyFrames`' own statement, a function of
 *                         the library) while anything can be simulated. The simulation asks a home body's surface
 *                         without holding it (the events of a conic that crosses into its sphere, a piece outside
 *                         an island): "their surface always answers" is this file's to keep. They are held at
 *                         their own resident level, which is what the stable surface IS: nothing here chooses a level.
 *   the LAUNCH bodies     (the home bodies that carry a site) ALSO WHILE THE SHARD RESTS: the warm level of 6.2.
 *   a SITE's pads         from the first request that names the site (a spawn, a seat on a craft that stands on
 *                         one of its pads, a restored row on one) until the shard rests: a craft is put on its pad
 *                         the moment the directory seats it, and a seat cannot wait for a tile, so whoever asks
 *                         for one waits here first (the island of nobody else waits with it).
 *   a SPOT                where somebody comes in on foot, from their request on, for the next ones as well.
 *
 * REST (`rest`): the shard has been quiet for the idle interval. Every site's pads and every home body that
 * carries no site are let go, and the launch bodies are RELEASED AND LOADED AGAIN, which is the one way the
 * authority's present interface gives back the tiles that were pinned once and are only evictable now (discs of
 * vessels that left, pads): a lazily served body drops everything when its last slot goes. After it the store
 * holds the launch bodies' pyramids and nothing else. WAKE (`wake`) holds every home body again, before anything
 * is carried out.
 *
 * A refusal of the authority's budget is an answer, never a throw: a site whose pads do not fit is said to the
 * one who asked (`site` resolves to the refusal); a home body that does not fit is a fault of the configuration
 * (the cap is smaller than what the simulation is promised) and rejects.
 */
import type { TerrainLoadResult, TerrainProvider } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyFrames } from '@/sim/island/frames';
import { AWAY_COLLISION_TILES } from '@/terrain/provider';

export interface PadGround {
  /** `site/pad`. */
  key: string;
  bodyId: string;
  /** Body-fixed unit direction of the pad's point and the radius of the disc that is final there, m. */
  dir: Vec3;
  radius: number;
}

export interface GroundDeps {
  terrain: TerrainProvider;
  /** The home bodies that have ground, sorted; and those among them that carry a launch site. */
  home: readonly string[];
  launch: readonly string[];
  /** The pads of a site with ground under them (empty for a site on a body without terrain). */
  pads: (siteId: string) => PadGround[];
  now: () => number;
  log: (event: string, fields?: Record<string, unknown>) => void;
}

const LOADED: TerrainLoadResult = { ok: true };

/** The ground around a point where somebody comes in on foot, m, and how many such points are held: the ones that were asked about longest ago make room. */
const SPOT_RADIUS = 40;
const SPOTS_HELD = 24;

interface Spot {
  slot: string;
  bodyId: string;
  dir: Vec3;
  /** Its radius as a distance between two directions. */
  near: number;
}
const covers = (s: Spot, bodyId: string, dir: Vec3): boolean => s.bodyId === bodyId && v3.dist(s.dir, dir) <= s.near;

/**
 * The home bodies that have ground, and those of them that carry a launch site, sorted. WHICH BODIES ARE HOME IS
 * `BodyFrames`' STATEMENT OF THE LIBRARY (src/sim/island/frames.ts), read here and decided nowhere in server/.
 */
export function homeGround(frames: BodyFrames): { home: string[]; launch: string[] } {
  const home = frames.system.ids.filter((id) => {
    const base = frames.base(id);
    return base.home && base.hasTerrain && !base.noSurface;
  });
  const siteBodies = new Set(Object.values(frames.system.defs.sites).map((s) => s.bodyId));
  return { home: home.slice().sort(), launch: home.filter((id) => siteBodies.has(id)).sort() };
}

/**
 * THE SETTINGS A SHARD MAKES ITS TERRAIN AUTHORITY WITH (the isolate, and every test that says "the server's
 * provider"): nothing preloaded (this file holds what must be held, so that it can also be let go), the
 * decoded-tile store: `tileStoreBytes` is what it keeps, `tileStoreMaxBytes` how far it grows while more is pinned (several
 * landings at once, each perhaps on a body of its own). The levels are the authority's own: the resident level of a body is what its stable
 * surface IS, and every host of one universe has the same.
 */
export function shardTerrainOptions(tileStoreBytes: number, tileStoreMaxBytes = tileStoreBytes): { preload: readonly string[]; cacheBytes: number; cacheMaxBytes: number; collisionCacheTiles: number } {
  // THE COLLISION MEMO of every body has the capacity the authority gives an away body (512 max-level tiles,
  // 10.3 MiB; its own default for a home body is twice that). A memo is a cache of vertices: its size changes
  // no height (the mission's flight is the golden flight at 1,024, 512 and 128 tiles: tests/unit/server/
  // serverTerrain.test.ts) and 512 is the smallest at which the warm-up before a touchdown is never clamped
  // (src/terrain/provider.ts, AWAY_COLLISION_TILES). A lazily served body's memo is charged to the cap, so on a
  // shard its size decides how many bodies fit.
  return { preload: [], cacheBytes: tileStoreBytes, cacheMaxBytes: tileStoreMaxBytes, collisionCacheTiles: AWAY_COLLISION_TILES };
}

export class ShardGround {
  /** Every home body is held: the simulation may run. */
  private up = false;
  private readonly sites = new Map<string, Promise<TerrainLoadResult>>();
  private readonly sitesIn = new Set<string>();
  /** The one that was asked about last stands last. */
  private readonly spots: Spot[] = [];
  private readonly spotsDue: (Spot & { load: Promise<TerrainLoadResult> })[] = [];
  private spotNo = 0;
  /** Wakes and rests follow one another: each begins when the one before it has ended. */
  private chain: Promise<void> = Promise.resolve();
  readonly counts = { wakes: 0, rests: 0, sitesLoaded: 0, sitesRefused: 0, lastWakeMs: 0, lastRestMs: 0, lastSiteMs: 0 };

  constructor(private readonly deps: GroundDeps) {}

  private slotOf(bodyId: string): string {
    return `shard/resident:${bodyId}`;
  }

  private async hold(bodyId: string): Promise<void> {
    const r = await this.deps.terrain.loadBody(bodyId, this.slotOf(bodyId));
    if (r.ok) return;
    if (r.reason === 'overBudget') throw new Error(`shard: the tile store's cap (${r.budgetBytes} bytes, ${r.usedBytes} in use) does not hold the home body "${bodyId}" (${r.neededBytes} more bytes): TILE_STORE_MAX_MB is smaller than what the simulation is promised`);
    throw new Error(`shard: the hold of the home body "${bodyId}" was released under its own request`);
  }

  get awake(): boolean {
    return this.up;
  }

  /** Every home body held (resolves at once while they are). Awaited before anything is carried out or stepped. */
  wake(): Promise<void> {
    if (this.up) return this.chain;
    this.up = true;
    const next = this.chain.then(async () => {
      const t0 = this.deps.now();
      for (const id of this.deps.home) await this.hold(id);
      this.counts.wakes++;
      this.counts.lastWakeMs = this.deps.now() - t0;
    });
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** The shard rests (the module comment): only the launch bodies' pyramids stay. */
  rest(): Promise<void> {
    if (!this.up) return this.chain;
    this.up = false;
    const next = this.chain.then(async () => {
      const t0 = this.deps.now();
      const terrain = this.deps.terrain;
      for (const { slot } of this.spots.splice(0)) terrain.release(slot);
      for (const site of [...this.sites.keys()]) for (const pad of this.deps.pads(site)) terrain.release(`shard/pad:${pad.key}`);
      this.sites.clear();
      this.sitesIn.clear();
      for (const id of this.deps.home) terrain.release(this.slotOf(id));
      for (const id of this.deps.launch) await this.hold(id);
      this.counts.rests++;
      this.counts.lastRestMs = this.deps.now() - t0;
    });
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** The ground under the pads of `siteId` is in: a craft can be put on one of them at once. */
  siteIn(siteId: string): boolean {
    return this.sitesIn.has(siteId) || this.deps.pads(siteId).length === 0;
  }

  /**
   * Hold the ground under every pad of a site. Resolves to the authority's answer: `ok`, or its refusal (the
   * budget), after which nothing of the site is held and a later request asks again.
   */
  site(siteId: string): Promise<TerrainLoadResult> {
    const running = this.sites.get(siteId);
    if (running) return running;
    const pads = this.deps.pads(siteId);
    if (pads.length === 0) return Promise.resolve(LOADED);
    const t0 = this.deps.now();
    const mine = (): boolean => this.sites.get(siteId) === job;
    const load = async (): Promise<TerrainLoadResult> => {
      for (const pad of pads) {
        const r = await this.deps.terrain.loadDisc(pad.bodyId, pad.dir, pad.radius, `shard/pad:${pad.key}`);
        if (r.ok) continue;
        for (const p of pads) this.deps.terrain.release(`shard/pad:${p.key}`);
        if (mine()) this.sites.delete(siteId);
        this.counts.sitesRefused++;
        return r;
      }
      // (A rest that began meanwhile let the slots go: the site is not in, and whoever waits asks again.)
      if (!mine()) return { ok: false, reason: 'released', bodyId: pads[0]!.bodyId, slot: `shard/pad:${pads[0]!.key}` };
      this.sitesIn.add(siteId);
      this.counts.sitesLoaded++;
      this.counts.lastSiteMs = this.deps.now() - t0;
      return LOADED;
    };
    // (Entered before the first tile is asked for: the loads begin a turn later, so `mine` sees this request.)
    const job: Promise<TerrainLoadResult> = Promise.resolve().then(load);
    this.sites.set(siteId, job);
    job.catch(() => {
      if (mine()) this.sites.delete(siteId);
    });
    return job;
  }

  /**
   * The ground where somebody comes in on foot: held around `dir` from here on, for the next ones too. `radius`: of the body, m.
   * Resolves like `site`. Whoever comes in there meanwhile waits for the same ground: a crowd at one place takes the room of one.
   */
  spot(bodyId: string, dir: Vec3, radius: number): Promise<TerrainLoadResult> {
    if (this.spots.some((s) => covers(s, bodyId, dir))) return Promise.resolve(LOADED);
    const due = this.spotsDue.find((s) => covers(s, bodyId, dir));
    if (due) return due.load;
    const spot: Spot = { slot: `shard/spot:${++this.spotNo}`, bodyId, dir, near: SPOT_RADIUS / radius };
    const load = this.loadSpot(spot).finally(() => void this.spotsDue.splice(this.spotsDue.findIndex((s) => s.slot === spot.slot), 1));
    this.spotsDue.push({ ...spot, load });
    return load;
  }

  private async loadSpot(spot: Spot): Promise<TerrainLoadResult> {
    const { terrain } = this.deps;
    const r = await terrain.loadDisc(spot.bodyId, spot.dir, SPOT_RADIUS, spot.slot).catch((e: unknown) => {
      // (Whoever asks again does so under another slot: what this one has in memory would stay for good.)
      terrain.release(spot.slot);
      throw e;
    });
    if (!r.ok || !this.up) {
      terrain.release(spot.slot);
      return r;
    }
    this.spots.push(spot);
    if (this.spots.length > SPOTS_HELD) terrain.release(this.spots.shift()!.slot);
    return r;
  }

  /** The surface feet meet, m over the body's reference radius, where a `spot` is held; null elsewhere: what is said here is final. */
  heightAt(bodyId: string, dir: Vec3): number | null {
    const i = this.spots.findIndex((s) => covers(s, bodyId, dir));
    if (i < 0) return null;
    this.spots.push(...this.spots.splice(i, 1));
    return this.deps.terrain.heightAt(bodyId, dir);
  }

  /** The sites whose pads are held, sorted. */
  heldSites(): string[] {
    return [...this.sitesIn].sort();
  }
}
