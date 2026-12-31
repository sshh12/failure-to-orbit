/** TWO PILOTS' SHIPS MEET ON CROSSING ORBITS, each behind a 150 ms link: both see one and the same collision, and nobody's page or the server ends of it. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { FlightLossWatch } from '@/pilot/flightLoss';
import { library } from '../../net/client/harness/world';
import { EGRET, KESTREL, meet, own, PELICAN, STILL, type Friend, type ShipKind } from './meetScene';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await library();
}, 120_000);

interface Seen {
  collisions: string[];
  watch: FlightLossWatch;
}

async function crash(speed: number, ships: { ann: ShipKind; bob: ShipKind }) {
  const m = await meet(defs, ships, { crossing: { speed, seconds: 45 } });
  const see = (f: Friend): Seen => {
    const seen: Seen = { collisions: [], watch: new FlightLossWatch(defs.bodies) };
    f.bot.pilot = () => STILL;
    f.bot.onFrame = (s) => {
      seen.watch.update(s);
      for (const e of s.events as SimEvent[]) if (e.type === 'collision') seen.collisions.push(`${e.vesselId} ${e.relSpeed.toFixed(2)} ${[...e.partsDestroyed].sort().join(',')}`);
    };
    return seen;
  };
  const seen = { ann: see(m.ann), bob: see(m.bob) };
  await m.world.run(60);
  return { ...m, seen, seat: (f: Friend) => m.world.server.u.pilots.get(f.bot.accountId)?.vesselId ?? null };
}

describe('two pilots collide in orbit', () => {
  it('at walking pace: a bump that both feel, both ships whole and still flown', async () => {
    const c = await crash(1, { ann: KESTREL, bob: PELICAN });
    expect(c.seen.ann.collisions.length).toBeGreaterThan(0);
    expect(c.seen.ann.collisions).toEqual(c.seen.bob.collisions);
    for (const f of [c.ann, c.bob]) {
      const s = f.bot.session.peek();
      expect(own(s)!.id).toBe(f.vesselId);
      expect(s.mission.failed).toBe(false);
      expect(f.bot.stats).toMatchObject({ reversals: 0, resyncsAsked: 0 });
      expect(f.bot.session.commands.setSasMode('prograde').ok).toBe(true);
    }
    expect(c.seen.ann.watch.damage).toBeNull();
    await c.world.run(1);
    for (const f of [c.ann, c.bob]) expect(f.bot.session.peek().readouts.sasMode).toBe('prograde');
  }, 120_000);

  it('at 60 m/s: both ships are lost, and the card of each names the other pilot and the speed', async () => {
    const c = await crash(60, { ann: KESTREL, bob: PELICAN });
    expect(c.seen.ann.collisions.length).toBeGreaterThan(0);
    expect(c.seen.ann.collisions).toEqual(c.seen.bob.collisions);
    expect(c.seen.ann.watch.loss?.cause).toBe("Collided with BOB's Tern (seeded) at 60 m/s");
    expect(c.seen.bob.watch.loss?.cause).toBe("Collided with ANN's Heron (seeded) at 60 m/s");
    for (const f of [c.ann, c.bob]) {
      expect(c.seat(f)).toBeNull();
      expect(f.bot.session.stores.link.get().state).toBe('online');
    }
  }, 120_000);

  it('the one whose ship ended still sees where the other flies: her ship as the server has it, and what she does with it', async () => {
    const c = await crash(45, { ann: EGRET, bob: PELICAN });
    expect(c.seen.bob.watch.loss?.cause).toBe("Collided with ANN's Heron (seeded) at 45 m/s");
    expect(own(c.ann.bot.session.peek())!.id).toBe(c.ann.vesselId);
    c.ann.bot.session.commands.setRcsEnabled(true);
    c.ann.bot.pilot = () => ({ ...STILL, translate: { x: 0, y: 1, z: 0 } });
    await c.world.run(8);
    await c.world.run(0.5);
    const state = c.bob.bot.session.memberStates()!;
    const r = { ...state.states.get(c.ann.vesselId)!.r };
    await c.world.run(1);
    expect(v3.dist(r, c.world.server.poses.get(`${c.ann.vesselId}@${state.tick}`)!.r)).toBeLessThan(0.5);
  }, 120_000);

  it('hard enough to break them apart: the pilot whose cockpit broke off sits in that piece, by the page and by the server, and knows what broke the ship', async () => {
    const c = await crash(18, { ann: PELICAN, bob: PELICAN });
    expect(c.seen.ann.collisions).toEqual(c.seen.bob.collisions);
    const piece = own(c.ann.bot.session.peek())!;
    expect(piece.id).not.toBe(c.ann.vesselId);
    expect(piece.parts.some((p) => p.craftId.startsWith(c.ann.craftId))).toBe(true);
    expect(c.seat(c.ann)).toBe(piece.id);
    expect(c.seen.ann.watch.damage?.cause).toBe("Collided with BOB's Tern (seeded) at 18 m/s");
  }, 120_000);
});
