/** Islands that stand for ground: the waits, their news, and the ground booked before a landing. */
import { refusalText } from '@/sim/island';
import type { HostImpl } from '../host';
import type { HostedIsland, TerrainWait } from './api';
import { reportIsland } from './formation';
import { epochOf } from './journal';
import { awaitsMoveIn } from './transfers';

/** Half a second: what an island makes good on its own clock when its ground comes in. */
export const TERRAIN_GRACE_TICKS = 60;

export const WAIT_NEWS_KEPT = 64;

/** True while the island waits for the ground of a body: it does not move. Asking is the request. */
export function waitsForTerrain(host: HostImpl, h: HostedIsland): boolean {
  // AN ISLAND WAITS FOR THE GROUND ITS OWN MEMBERS NEED. An object of its clock's far set whose body is not in waits by itself
  // where its last event left it (`FarSet.lagging`) and holds nobody: a spent stage on its way into a moon whose ground the store
  // refused may not throw every island of the live clock behind.
  if (h.island.terrainHeld()) return true;
  // (A vessel of its own waits in a far set for its body, `moveIn`: the island waits for that ground too.)
  return host.movingIn.size > 0 && awaitsMoveIn(host, h);
}

/** The island stands for ground in this pass. Counted while it lasts: an outage is seen by whoever watches the counts, not when it is over. */
export function countWait(host: HostImpl, h: HostedIsland, upMs: number): void {
  const counts = host.terrainWaits;
  counts.passes++;
  if (h.standing === undefined) {
    h.standing = { since: upMs, seen: upMs, behind: false };
    counts.waits++;
    counts.standing++;
  }
  lengthen(host, h.standing, upMs);
  if (h.terrainHold !== true || h.standing.behind) return;
  h.standing.behind = true;
  counts.behind++;
  newsOfWait(host, h, h.standing, false);
}

/** It stands no more: its ground is in (`upMs`), or the island is gone. */
export function endWait(host: HostImpl, h: HostedIsland, upMs: number | null): void {
  const wait = h.standing;
  if (wait === undefined) return;
  if (upMs !== null) lengthen(host, wait, upMs);
  h.standing = undefined;
  host.terrainWaits.standing--;
  newsOfWait(host, h, wait, true);
}

export function lengthen(host: HostImpl, wait: { since: number; seen: number }, upMs: number): void {
  host.terrainWaits.ms += Math.max(0, upMs - wait.seen);
  wait.seen = Math.max(wait.seen, upMs);
  host.terrainWaits.longestMs = Math.max(host.terrainWaits.longestMs, wait.seen - wait.since);
}

export function newsOfWait(host: HostImpl, h: HostedIsland, wait: { since: number; seen: number; behind: boolean }, over: boolean): void {
  host.waitNews.push({ islandId: h.id, vesselIds: h.island.members.map((m) => m.vessel.id), ms: wait.seen - wait.since, behind: wait.behind, over });
  if (host.waitNews.length > WAIT_NEWS_KEPT) host.waitNews.shift();
}

/** The waits for ground that put an island behind or ended since the last call (the newest `WAIT_NEWS_KEPT`), for the caller's log. */
export function takeTerrainWaits(host: HostImpl): TerrainWait[] {
  return host.waitNews.splice(0);
}

/** U18: an island held for terrain leaves onto a clock of its own that stands; its pilots are told, with the provider's refusal when that is why. */
export function holdForTerrain(host: HostImpl, h: HostedIsland, text: string | null): void {
  const rec = host.u.islands.get(h.id);
  if (!rec) return;
  if (!h.terrainHold) {
    h.terrainHold = true;
    h.behind = true;
    // (Its clock begins where it stands, not at its last report: as for an overload, `runPass`.)
    if (rec.tick < h.island.tick) reportIsland(host, h);
    host.u.holder.fallBehind(h.id, 0, 'terrain', epochOf(host, h.id));
  }
  if (text === null || text === h.terrainText) return;
  h.terrainText = text;
  host.u.clockHeldText(rec.clockId, text);
  const accountIds: string[] = [];
  for (const p of host.u.pilots.values()) if (p.vesselId !== null && rec.vessels.has(p.vesselId)) accountIds.push(p.accountId);
  host.u.effect({ kind: 'notice', accountIds: accountIds.sort(), notice: 'behind', text, vesselIds: [...rec.vessels].sort(), untilUpMs: null });
}

/**
 * What holds for terrain that the provider REFUSED for its byte budget: the islands and the clocks whose objects wait, each with
 * the provider's sentence. A refused request is ANSWERED: nothing is pending for it (`terrainPending`), and the island or the clock
 * holds all the same. Its owner's looks ask again, in every pass: a caller that must know what holds for memory asks this.
 */
export function terrainRefusals(host: HostImpl): { islandId: string | null; clockId: string; bodyId: string; text: string }[] {
  const out: { islandId: string | null; clockId: string; bodyId: string; text: string }[] = [];
  for (const h of [...host.islands.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const r = h.island.terrainRefusal();
    if (r) out.push({ islandId: h.id, clockId: h.clockId, bodyId: r.bodyId, text: refusalText(r) });
  }
  for (const [clockId, far] of [...host.fars].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const r = far.terrainRefusal();
    if (r) out.push({ islandId: null, clockId, bodyId: r.bodyId, text: refusalText(r) });
  }
  return out;
}

/**
 * THE GROUND OF A LANDING IS BOOKED BEFORE THE BURN (`TerrainPolicy.book`): who flies a vessel down asks until the answer is
 * `ok`, and does not begin the descent before it. The booking stands until the vessel has landed on that body, is gone, or
 * it is taken back; before a hop it is asked for on the ground. It is memory, not state: after a restart it is asked for
 * again. `refusal`: the authority's sentence; null while the body is being read.
 */
export function bookLanding(host: HostImpl, vesselId: string, bodyId: string): { ok: boolean; refusal: string | null } {
  if (!host.u.vessels.has(vesselId)) return { ok: false, refusal: `There is no vessel ${vesselId}` };
  const b = host.policy.book(`vessel:${vesselId}`, bodyId, true);
  return { ok: b.state === 'in', refusal: b.refusal === null ? null : refusalText(b.refusal) };
}

export function unbookLanding(host: HostImpl, vesselId: string): void {
  host.policy.unbook(`vessel:${vesselId}`);
}
