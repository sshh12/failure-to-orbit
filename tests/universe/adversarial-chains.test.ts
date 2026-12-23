/**
 * The adversarial case of docs/ARCHITECTURE.md 28.2 about FORECAST CHAINS, written whole (builder 3D):
 *
 *   "a debris piece on a free-return orbit viewed and claimed at +10 days (forecast chain across two
 *    sphere-of-influence changes; a viewer past the chain's end sees 'not computed this far ahead')".
 *   U14: "The directory extends a passive vessel's forecast chain lazily, up to the furthest tick that a
 *   subscribed viewer, a screening or a horizon search needs, at most 16 patches". U2: the window is
 *   `head <= t <= min(horizon, limit, chainEnd)`. 5.1: the horizon is "searched over its forecast chain".
 *
 * On directory records: the claim is the directory's decision (admit, reserve, the first touch); an island
 * that far from every surface coasts, and its report is the one the rule suites make.
 */
import { describe, expect, it } from 'vitest';
import { v3, type Vec3 } from '@/core/math/vec3';
import { chainHorizon, chainPatchAt, chainStateAt } from '@/sim/orbit/conjunction';
import { solidWindow, viewOf } from '@/universe/solid';
import { DAY, TPS, YEAR, aboutBody, beside, debris, fly, rig, rulesWith, ship, type Rig, LENT } from './fixtures';

/**
 * A state at `tick` at a low periapsis on an ellipse whose apoapsis is `over` times as far as the root body's
 * first moon, aimed at where that moon will be when the piece gets there: `over` 1 runs into the moon; a
 * little more swings round it and comes back (a free return that misses the air and goes round again).
 */
function aimed(rg: Rig, tick: number, over: number, lead = 0): { r: Vec3; v: Vec3 } {
  const rp = 6_771_000;
  let half = 5 * 86400;
  let out = { r: v3.zero(), v: v3.zero() };
  for (let i = 0; i < 4; i++) {
    // (`lead`: aimed at where the moon is that many seconds after the piece gets there: it passes ahead of it or behind.)
    const moonAt = rg.system.stateRelParent(rg.moon, tick / TPS + half + lead);
    const a = (rp + v3.len(moonAt.r) * over) / 2;
    half = Math.PI * Math.sqrt((a * a * a) / rg.mu);
    const dir = v3.normalize(moonAt.r);
    const n = v3.normalize(v3.cross(moonAt.r, moonAt.v));
    out = { r: v3.scale(dir, -rp), v: v3.scale(v3.cross(n, v3.scale(dir, -1)), Math.sqrt(rg.mu * (2 / rp - 1 / a))) };
  }
  return out;
}

describe('a debris piece on a free-return orbit, viewed and claimed ten days ahead (28.2; U2, U4, U14)', () => {
  it('the chain crosses two spheres of influence and is extended to what each viewer needs and no further (at most 16 patches); the horizon is searched over it; a viewer past its end sees "not computed this far ahead"; the claim ten days ahead is inside its owner\'s limit, and one 31 days ahead is not',
    async () => {
      const rg = await rig(LENT);
      const t = rg.u.rules.time;
      const now = rg.u.liveTick();
      // A spent stage of own's launch (debris: nobody can command it; it is attributed to its launcher, whose limit is the default 30 days).
      const piece = debris(rg, 'piece', aimed(rg, now, 1.1), now, 'own', null);
      rg.u.account('own');

      // ---- VIEWED: each viewer's need extends the chain as far as the patch that holds its tick. THE SEARCH EXTENDS BY
      // DOUBLING (1, 2, 4, 8, 16 patches: `extendChain`), so a viewer gets that patch and at most as many again, never
      // the whole chain: a look three days ahead costs one patch, 6.5 days two, ten days the third and with it the fourth.
      const lengths: number[] = [];
      const holds: number[] = [];
      for (const days of [3, 6.5, 10]) {
        const need = now + Math.round(days * DAY);
        const w = solidWindow(rg.u, piece, 'vic', need);
        const chain = rg.u.chains.get('piece')!;
        expect(w.toTick).toBeGreaterThanOrEqual(need);
        expect(chain.endTick).toBeGreaterThanOrEqual(need);
        const at = chain.patches.indexOf(chainPatchAt(chain, need)!);
        expect(chain.patches.length, `a viewer ${days} days ahead got ${chain.patches.length} patches for one in patch ${at + 1}`).toBeLessThanOrEqual(2 * (at + 1));
        lengths.push(chain.patches.length);
        holds.push(at);
      }
      // One patch about the root body, a second about its moon, a third about the root body again: TWO sphere-of-influence changes before day ten.
      expect(holds).toEqual([0, 1, 2]);
      expect(lengths).toEqual([1, 2, 4]);
      const chain = rg.u.chains.get('piece')!;
      expect(chain.patches.map((p) => [p.bodyId, p.endReason]).slice(0, 2)).toEqual([[rg.earth, 'soiEnter'], [rg.moon, 'soiExit']]);
      expect(chain.patches[2]!.bodyId).toBe(rg.earth);
      const t10 = now + 10 * DAY;
      expect(chain.patches[1]!.toTick).toBeLessThan(t10);
      expect(chainStateAt(chain, t10)).toMatchObject({ bodyId: rg.earth });
      // THE HORIZON SEARCH over the chain: it came back and missed the air, so there is none as far as the chain is computed.
      expect(chainHorizon(chain)).toMatchObject({ kind: 'unknown' });
      expect(viewOf(rg.u, piece, rg.u.live, 'vic', now).presence).toBe('solid');
      // The forecast is published as worldline segments, one per patch, with their validity.
      rg.u.flush();
      const forecast = rg.storage.writes('worldline').filter((w) => w.row.vesselId === 'piece' && w.row.kind === 'forecast');
      expect(new Set(forecast.map((w) => w.row.fromTick)).size).toBe(4);

      // ---- A VIEWER PAST THE CHAIN'S END. Its owner looks a hundred years ahead (no limit applies to her): the chain
      // is extended as far as it is computed, never past the cap of 16 patches, and past its end the piece is "not
      // computed this far ahead". (This return meets the moon a few times and then goes round for longer than a chain
      // searches, 2,048 revolutions: its chain is cut there, before the sixteenth patch.)
      // (FIVE THOUSAND YEARS, since the activation of the 32 bodies: about a root that is the home body the return
      // goes round the home body for good and its chain is cut inside a century; on the Sun-rooted library it
      // leaves the home body's sphere after its third pass of the moon, 201 days out, and goes round the Sun, where
      // 2,048 revolutions are some 2,075 years. Whichever it is, the viewer looks past the end of what is computed.)
      const beyond = now + 5000 * YEAR;
      const far = solidWindow(rg.u, piece, 'own', beyond);
      const capped = rg.u.chains.get('piece')!;
      expect(capped.patches.length).toBeLessThanOrEqual(t.forecastMaxPatches);
      expect(capped.patches.length).toBeGreaterThan(4);
      expect(capped.capped).toBe(true);
      expect(capped.endTick).toBeLessThan(beyond);
      expect(far).toMatchObject({ endsBy: 'chainEnd', toTick: capped.endTick });
      expect(viewOf(rg.u, piece, rg.u.live, 'own', capped.endTick).presence).toBe('solid');
      expect(viewOf(rg.u, piece, rg.u.live, 'own', capped.endTick + 1)).toMatchObject({ presence: 'projectedEcho', label: 'notComputed' });
      // THE CAP ITSELF, on the same piece under rules that allow three patches: the third is the last, whoever asks and however far.
      const three = await rig(rulesWith({ time: { forecastMaxPatches: 3 } }));
      const same = debris(three, 'piece', aimed(three, now, 1.1), now, 'own', null);
      const cut = solidWindow(three.u, same, 'own', now + 5 * YEAR);
      const short = three.u.chains.get('piece')!;
      expect(short.patches.length).toBe(3);
      expect(short.capped).toBe(true);
      expect(short.endTick).toBe(capped.patches[2]!.toTick);
      expect(cut).toMatchObject({ endsBy: 'chainEnd', toTick: short.endTick });
      expect(viewOf(three.u, same, three.u.live, 'own', short.endTick + 1).label).toBe('notComputed');
      // For anybody else the window ends long before that, at the owner's limit over the live clock: "not available this far ahead".
      const stranger = solidWindow(rg.u, piece, 'vic', now + 40 * DAY);
      expect(stranger).toMatchObject({ endsBy: 'limit', toTick: rg.u.liveTick() + t.advanceLimitDefault * TPS });
      expect(viewOf(rg.u, piece, rg.u.live, 'vic', now + 40 * DAY)).toMatchObject({ presence: 'projectedEcho', label: 'notAvailable' });

      // ---- THE HORIZON, searched across a sphere-of-influence change: the same launch aimed at the moon itself.
      const lost = debris(rg, 'lost', aimed(rg, now, 1), now, 'own', null);
      const ends = solidWindow(rg.u, lost, 'vic', t10);
      const lostChain = rg.u.chains.get('lost')!;
      expect(lostChain.patches.map((p) => p.bodyId)).toEqual([rg.earth, rg.moon]);
      expect(lostChain.terminal).toBe('impact');
      expect(ends).toMatchObject({ endsBy: 'horizon', toTick: lostChain.horizonTick });
      expect(ends.toTick).toBeGreaterThan(now + 4 * DAY);
      expect(ends.toTick).toBeLessThan(now + 7 * DAY);
      expect(viewOf(rg.u, lost, rg.u.live, 'vic', t10)).toMatchObject({ presence: 'projectedEcho', label: 'fatePending' });

      // ---- CLAIMED AT +10 DAYS. A pilot ten days ahead on a clock of her own, 150 m from where the piece is then.
      const at10 = aboutBody(rg, piece, t10)!;
      expect(at10.bodyId).toBe(rg.earth);
      ship(rg, 'tug', 'vic', beside({ r: at10.r, v: at10.v }, { x: 150, y: 0, z: 0 }), t10);
      const vic = fly(rg, 'vic', 'tug');
      expect(vic.clockId).not.toBe('live');
      const island = rg.u.islands.get(vic.islandId!)!;
      expect(island.tick).toBe(t10);
      // One 31 days ahead, at the same place relative to it: past its owner's limit, there is nothing to admit, nor the piece that ran into the moon.
      const at31 = aboutBody(rg, piece, now + 31 * DAY)!;
      ship(rg, 'late', 'wes', beside({ r: at31.r, v: at31.v }, { x: 150, y: 0, z: 0 }), now + 31 * DAY);
      const wes = fly(rg, 'wes', 'late');
      expect(rg.u.admit(wes.islandId!, 'piece')).toMatchObject({ ok: false, reason: 'Not available this far ahead' });
      expect(rg.u.admit(island.id, 'lost')).toMatchObject({ ok: false, reason: 'Fate pending' });
      // Inside the limit: admitted, reserved (the head has not moved), touched: the head is ten days ahead and the forecast is discarded.
      const head = piece.headTick;
      expect(rg.u.admit(island.id, 'piece')).toMatchObject({ ok: true });
      expect(rg.u.reserve(island.id, island.epoch, 'piece')).toMatchObject({ ok: true });
      expect(piece.headTick).toBe(head);
      expect(rg.u.chains.has('piece')).toBe(true);
      expect(rg.u.commit(island.id, island.epoch, 'piece')).toMatchObject({ ok: true });
      expect(piece).toMatchObject({ headTick: t10, status: 'unattended', bodyId: rg.earth, islandId: island.id });
      expect(v3.dist({ x: piece.x, y: piece.y, z: piece.z }, at10.r)).toBeLessThan(1e-3);
      expect(rg.u.chains.has('piece')).toBe(false);
      expect(piece.headTick).toBeLessThanOrEqual(rg.u.liveTick() + t.advanceLimitDefault * TPS);
      // The other pilot, 31 days ahead, still has nothing: the piece is behind her on another clock now.
      expect(rg.u.admit(wes.islandId!, 'piece')).toMatchObject({ ok: false });
    },
    120_000,
  );
});
