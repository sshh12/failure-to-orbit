/**
 * THE OBSERVED FLIGHT (brief `netcode-client`, acceptance: "client B watching client A's ascent with staging
 * from a neighbouring pad and a burn at 500 m and 5 km draws A within the bounds of ARCHITECTURE 13.5 per
 * tier against the server's state at the same tick; throttle and ignition within the stated delay; each
 * staging event once; each spent stage visible and continuous in chase view to impact or expiry").
 *
 * `Watch` records what a watching bot drew of everything that is not its own craft, frame by frame:
 *   - PER TIER, the largest distance between what it drew at its tick and the server's state of that vessel
 *     at the same tick (the server's own record: `InProcessServer.poses`, every member of every island at
 *     every tick it stood at, every object outside the islands as the directory has it);
 *   - the engines of one watched craft as the server has them against what the watcher shows, with the delay
 *     of every ignition, shutdown and throttle change;
 *   - the staging events the watcher's view emitted, by vessel and stage;
 *   - of every vessel: the frames it was drawn in, the frames it was missing between its first and its last,
 *     and the largest step of its drawn place between two frames that its drawn velocity does not explain.
 */
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND } from '@/core/contracts/net';
import { NEAR_BLEND_MS } from '@/client/net/near';
import { v3, type Vec3 } from '@/core/math/vec3';
import { anyEngineBurning } from '@/sim/modules/engine';
import type { Vessel } from '@/sim/vessel';
import type { Bot, World } from './world';

/** The tiers of ARCHITECTURE 13.5 for a craft that is not the watcher's own. */
export const OBSERVED_TIERS = ['islandCoasting', 'islandThrusting', 'nearCoasting', 'nearThrusting', 'farCoasting', 'farThrusting', 'outsideIslands', 'atRest'] as const;
export type ObservedTier = (typeof OBSERVED_TIERS)[number];

/** The bounds of 13.5, m: in my island 0.05 coasting and 0.5 under main-engine thrust; near tier 1 coasting, 5 under thrust within 20 km and 50 beyond. */
export const OBSERVED_BOUNDS: Record<ObservedTier, number> = { islandCoasting: 0.05, islandThrusting: 0.5, nearCoasting: 1, nearThrusting: 5, farCoasting: 2, farThrusting: 50, outsideIslands: 1, atRest: 1 };

export interface TierRecord {
  /** Frames compared, the largest error and where it was: the vessel, the tick, the age of the sample drawn from (ticks). */
  compared: number;
  max: number;
  worst: { vesselId: string; tick: number; sampleAge: number; altitude: number } | null;
  /** Errors by size: the 50th, 95th and 99th percentile come from these (`percentile`). */
  errors: number[];
}

export interface PieceRecord {
  vesselId: string;
  firstMs: number;
  lastMs: number;
  frames: number;
  /** Frames between the first and the last in which it was not in the snapshot. */
  missing: number;
  /** The largest step of its drawn place between two frames beyond what its drawn velocity makes of the time between them, m. */
  maxStep: number;
  maxStepAtMs: number;
  /** How it ended on the server ('impact', 'burnedUp', ...; null: it still existed when the run ended) and when the server removed it, ms. */
  fate: string | null;
  fateMs: number | null;
}

interface Pending {
  tick: number;
  id: string;
  r: Vec3;
  tier: 'island' | 'near' | 'far';
  burning: boolean;
  rest: boolean;
  sampleAge: number;
  atMs: number;
}

/** A change of thrust this large is one the watcher is to show, as a share of full thrust; and how near what is shown must come to it. */
const LEVEL_STEP = 0.1;
const LEVEL_NEAR = 0.02;

/** What the burning engines of a vessel give, each as a share of its vacuum thrust, on average: what the near tier states. */
function levelOf(vessel: Vessel): number {
  let sum = 0;
  let n = 0;
  for (const p of vessel.parts) {
    p.modules.forEach((m, i) => {
      const def = p.def.modules[i];
      if (m.type !== 'engine' || def?.type !== 'engine' || !(m.thrust > 0)) return;
      sum += m.thrust / def.thrustVac;
      n++;
    });
  }
  return n === 0 ? 0 : sum / n;
}

export class Watch {
  readonly tiers: Record<ObservedTier, TierRecord>;
  readonly pieces = new Map<string, PieceRecord>();
  /** Frames whose tick the server never recorded for the vessel (its island coasted over it, or it was gone). */
  uncompared = 0;
  /** The engines of `watchedId`: every change on the server (ignition, shutdown, a step of their thrust) with the delay until the watcher showed it, ms (null: never shown), and whether the watcher was told of the craft at the far band's rate then. */
  readonly engineChanges: { atMs: number; what: 'ignition' | 'shutdown' | 'throttle'; from: number; value: number; shownAfterMs: number | null; inTier: boolean; far: boolean }[] = [];
  /** `stageFired` events of the watcher's view, by `<vessel>#<stage>`. */
  readonly stagesShown = new Map<string, number>();
  private readonly pending: Pending[] = [];
  private readonly last = new Map<string, { r: Vec3; v: Vec3; tick: number }>();
  /** When a sample last said that a vessel's engines burn, by vessel. */
  private readonly burnt = new Map<string, number>();
  private serverBurning: boolean | null = null;
  private serverLevel: number | null = null;
  private eventsSeen = 0;
  private readonly radius: number;

  constructor(
    private readonly world: World,
    private readonly bot: Bot,
    /** The craft whose engines are followed (the other pilot's). */
    private readonly watchedId: string,
    bodyRadius: number,
  ) {
    this.radius = bodyRadius;
    this.tiers = Object.fromEntries(OBSERVED_TIERS.map((t) => [t, { compared: 0, max: 0, worst: null, errors: [] }])) as unknown as Record<ObservedTier, TierRecord>;
    const before = bot.onFrame;
    bot.onFrame = (snap, session) => {
      before?.(snap, session);
      this.frame(snap.vessels.map((v) => v.id));
    };
  }

  /** The server's side, once per slice of the world's loop (the caller's `until`): the watched craft's engines as the server has them. */
  server(): void {
    const now = this.world.scheduler.now();
    const hosted = this.world.server.host.islandOfMember(this.watchedId);
    const vessel = hosted?.island.member(this.watchedId)?.vessel;
    if (!vessel) return;
    const burning = anyEngineBurning(vessel);
    const level = levelOf(vessel);
    // (A change of a craft the watcher holds in no tier, out of its reach, is nothing it can show.)
    const s = this.bot.session;
    const inTier = s.near.enginesOf(this.watchedId) !== null || (s.replica.island?.member(this.watchedId) ?? null) !== null;
    const far = s.nearStates()?.states.get(this.watchedId)?.band === 'far';
    if (this.serverBurning !== null && burning !== this.serverBurning) this.engineChanges.push({ atMs: now, what: burning ? 'ignition' : 'shutdown', from: burning ? 0 : 1, value: burning ? 1 : 0, shownAfterMs: null, inTier, far });
    else if (burning && this.serverLevel !== null && Math.abs(level - this.serverLevel) >= LEVEL_STEP) {
      // (A thrust taken back before the next sample of its band was in no sample.)
      const { nearRate, nearFarRate } = DEFAULT_UNIVERSE_RULES.limits;
      const last = this.engineChanges.at(-1);
      if (last?.what === 'throttle' && last.shownAfterMs === null && now - last.atMs < 1000 / (far ? nearFarRate : nearRate) && last.value > last.from !== level > last.value) this.engineChanges.pop();
      this.engineChanges.push({ atMs: now, what: 'throttle', from: this.serverLevel, value: level, shownAfterMs: null, inTier, far });
    } else if (this.serverBurning === burning) return;
    this.serverBurning = burning;
    this.serverLevel = level;
  }

  /** The server's side, now and then: a vessel the watcher drew that no island and no far set holds any more has met its fate (an impact, a burn-up, an expiry). */
  fates(): void {
    const host = this.world.server.host;
    const far = host.far(this.world.server.u.live.id);
    for (const p of this.pieces.values()) {
      if (p.fateMs !== null || host.islandOfMember(p.vesselId) !== null || far.objects.some((o) => !o.removed && o.vessel.id === p.vesselId)) continue;
      p.fateMs = this.world.scheduler.now();
      p.fate = 'gone';
    }
  }

  private frame(drawnIds: string[]): void {
    const s = this.bot.session;
    const now = this.world.scheduler.now();
    const own = s.activeVesselId;
    const drawn = new Set(drawnIds);
    // What was drawn of the others: the members of the watcher's island, then the near tier.
    const members = s.memberStates();
    const states = new Map<string, { r: Vec3; v: Vec3; tick: number }>();
    if (members) {
      for (const [id, st] of members.states) {
        if (id === own) continue;
        this.pending.push({ tick: members.tick, id, r: st.r, tier: 'island', burning: st.thrusting, rest: false, sampleAge: 0, atMs: now });
        states.set(id, { r: st.r, v: st.v, tick: members.tick });
      }
    }
    const near = s.nearStates();
    if (near) {
      for (const [id, st] of near.states) {
        if (!st.drawn) continue;
        if (st.burning) this.burnt.set(id, now);
        // (What a thrust did between two samples is still being eased away for `NEAR_BLEND_MS` after the first that says it is over.)
        const burning = now - (this.burnt.get(id) ?? -Infinity) <= NEAR_BLEND_MS + 1000 / 60;
        this.pending.push({ tick: near.tick, id, r: st.r, tier: st.band, burning, rest: st.rest, sampleAge: near.tick - st.sampleTick, atMs: now });
        states.set(id, { r: st.r, v: st.v, tick: near.tick });
      }
    }
    // Every vessel on screen: is it there in every frame from its first to its last, and does its place move as its velocity says.
    for (const [id, st] of states) {
      if (!drawn.has(id)) continue;
      let p = this.pieces.get(id);
      if (!p) this.pieces.set(id, (p = { vesselId: id, firstMs: now, lastMs: now, frames: 0, missing: 0, maxStep: 0, maxStepAtMs: now, fate: null, fateMs: null }));
      p.frames++;
      p.lastMs = now;
      const before = this.last.get(id);
      if (before && st.tick > before.tick) {
        const dt = (st.tick - before.tick) / TICKS_PER_SECOND;
        const step = v3.len(v3.sub(v3.sub(st.r, before.r), v3.scale(v3.add(st.v, before.v), dt / 2)));
        if (step > p.maxStep) {
          p.maxStep = step;
          p.maxStepAtMs = now;
        }
      }
      this.last.set(id, st);
    }
    for (const p of this.pieces.values()) if (!drawn.has(p.vesselId) || !states.has(p.vesselId)) this.last.delete(p.vesselId);
    // The watched craft's engines as the watcher shows them.
    const shown = s.near.enginesOf(this.watchedId);
    const member = s.replica.island?.member(this.watchedId)?.vessel;
    const burning = member ? anyEngineBurning(member) : shown ? shown.burning : null;
    const level = member ? levelOf(member) : shown ? shown.throttle : null;
    if (burning !== null && level !== null) {
      for (const c of this.engineChanges) {
        if (c.shownAfterMs !== null) continue;
        if (c.what === 'throttle' ? (c.value > c.from ? level >= c.value - LEVEL_NEAR : level <= c.value + LEVEL_NEAR) : burning === (c.value === 1)) c.shownAfterMs = now - c.atMs;
      }
    }
    // The staging events of the view.
    for (; this.eventsSeen < this.bot.events.length; this.eventsSeen++) {
      const e = this.bot.events[this.eventsSeen]!.event;
      if (e.type === 'stageFired') this.stagesShown.set(`${e.vesselId}#${e.stageIndex}`, (this.stagesShown.get(`${e.vesselId}#${e.stageIndex}`) ?? 0) + 1);
    }
    this.compare(false);
  }

  /** Compare what was drawn with the server's state at the same tick, as far as the server has come. */
  compare(final: boolean): void {
    const server = this.world.server;
    const serverTick = Math.floor(server.u.liveTick());
    let kept = 0;
    for (const d of this.pending) {
      if (!final && d.tick > serverTick) {
        this.pending[kept++] = d;
        continue;
      }
      const truth = server.poses.get(`${d.id}@${d.tick}`);
      if (!truth) {
        this.uncompared++;
        continue;
      }
      const error = v3.dist(truth.r, d.r);
      const thrusting = truth.thrusting || d.burning;
      const outside = d.tier !== 'island' && server.host.islandOfMember(d.id) === null;
      const tier: ObservedTier = d.tier === 'island' ? (thrusting ? 'islandThrusting' : 'islandCoasting') : d.rest ? 'atRest' : outside ? 'outsideIslands' : d.tier === 'near' ? (thrusting ? 'nearThrusting' : 'nearCoasting') : thrusting ? 'farThrusting' : 'farCoasting';
      const rec = this.tiers[tier];
      rec.compared++;
      rec.errors.push(error);
      if (error > rec.max) {
        rec.max = error;
        rec.worst = { vesselId: d.id, tick: d.tick, sampleAge: d.sampleAge, altitude: v3.len(truth.r) - this.radius };
      }
    }
    this.pending.length = kept;
  }

  /** The end of the run: the last comparisons, the frames missing of every vessel, and how each ended on the server. */
  finish(): void {
    this.compare(true);
    const frameMs = 1000 / 60;
    for (const p of this.pieces.values()) {
      p.missing = Math.max(0, Math.round((p.lastMs - p.firstMs) / frameMs) + 1 - p.frames);
      for (const e of this.world.server.events) {
        if (e.event.type !== 'vesselRemoved' || e.event.vesselId !== p.vesselId) continue;
        p.fate = e.event.reason;
      }
    }
  }
}

/** The p-th percentile (0..1) of a tier's errors, m. */
export function percentile(rec: TierRecord, p: number): number {
  if (rec.errors.length === 0) return 0;
  const sorted = [...rec.errors].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

/** One line per tier that was drawn: frames, the median, the 99th percentile and the largest error, m, with the bound of 13.5. */
export function tierLines(w: Watch): string[] {
  const out: string[] = [];
  for (const t of OBSERVED_TIERS) {
    const r = w.tiers[t];
    if (r.compared === 0) continue;
    out.push(`${t}: ${r.compared} frames, median ${percentile(r, 0.5).toFixed(3)} m, p99 ${percentile(r, 0.99).toFixed(3)} m, largest ${r.max.toFixed(3)} m (bound ${OBSERVED_BOUNDS[t]} m)${r.worst ? ` at ${r.worst.vesselId}@${r.worst.tick}, sample ${r.worst.sampleAge} ticks old, ${(r.worst.altitude / 1000).toFixed(1)} km up` : ''}`);
  }
  return out;
}
