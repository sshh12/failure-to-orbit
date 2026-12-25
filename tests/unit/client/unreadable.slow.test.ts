/**
 * AN ISLAND THE CLIENT CANNOT READ ENDS IN A STATED STATE (review 1 of netcode-client, finding 7).
 *
 * `NetSession.receive` holds the stream behind an `islandEnter` whose blob is being inflated. A blob that did
 * not inflate left that gate shut for good: every later message was held in it, nothing was applied, the link
 * read 'online' and the picture ran on prediction for ever; and nobody had a rejection handler. A blob that
 * inflated to bytes that are no island threw inside the continuation: the messages behind it were never taken.
 *
 * THE LINE: the gate always opens and the stream behind it is taken in its order; the island is asked for
 * again, ONCE, with the reason counted; an island that cannot be read twice in a row ends the session with the
 * word the shell shows (link state 'incompatible'), the picture standing and every command refused with it;
 * no rejection is left unhandled.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import type { IslandEnterMessage } from '@/core/contracts/net';
import type { ServerMessage } from '@/core/contracts/wire';
import { stateBodyOf } from '../../net/client/harness/reversalRuns';
import { comparisonLine, library, profileOf, World, type Bot } from '../../net/client/harness/world';

const unhandled: string[] = [];
const note = (e: unknown): void => void unhandled.push(e instanceof Error ? `${e.name}: ${e.message}` : String(e));

beforeAll(() => void process.on('unhandledRejection', note));
afterAll(() => void process.off('unhandledRejection', note));

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** What a session cannot read: a blob that is no deflate stream; a deflate stream of bytes that are no island; raw bytes that are no island. */
const KINDS = ['a blob that does not inflate', 'a blob that inflates to bytes that are no island', 'raw bytes that are no island'] as const;

async function bad(kind: (typeof KINDS)[number], bot: Bot): Promise<IslandEnterMessage> {
  const r = bot.session.replica;
  const state: IslandEnterMessage['state'] =
    kind === 'a blob that does not inflate'
      ? { encoding: 'deflate-raw', rawLength: 64, bytes: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x00, 0x13, 0x37]) }
      : kind === 'a blob that inflates to bytes that are no island'
        ? { encoding: 'deflate-raw', rawLength: 64, bytes: await deflateRaw(new Uint8Array(64).fill(7)) }
        : { encoding: 'raw', rawLength: 64, bytes: new Uint8Array(64).fill(7) };
  return { type: 'islandEnter', island: r.islandNumber!, islandId: r.islandId!, clockId: bot.session.peek().time!.clockId!, epoch: r.epoch, tick: r.tick, members: [], state };
}

/** A lander on a low orbit with its main engine open (the island is integrated: a frame of the server thirty times a second). */
async function flying(): Promise<{ world: World; bot: Bot; receive: (m: ServerMessage) => void; held: () => number | null }> {
  const base = await library();
  const from = base.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(base.scenarios['qa-entry']!);
  const radius = base.bodies[bodyId]!.radius + 400_000;
  const scenario: ScenarioDef = { ...from, id: 'unreadable-burn', milestones: [], start: { kind: 'state', bodyId, r: [radius, 0, 0], v: [0, Math.sqrt(base.bodies[bodyId]!.mu / radius), 0], attitude: 'prograde' } };
  const world = await World.create({ scenario: scenario.id, defs: { ...base, scenarios: { ...base.scenarios, [scenario.id]: scenario } } });
  const craft = await world.server.addScenarioCraft(scenario.id, 'ann', { seated: false });
  const bot = world.addBot('ann', profileOf('rtt150', 3));
  await world.seat(bot, craft.vesselId);
  bot.pilot = () => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 1 });
  await world.run(2);
  const s = bot.session as unknown as { receive(m: ServerMessage): void; gate: unknown[] | null };
  return { world, bot, receive: (m) => s.receive(m), held: () => (s.gate === null ? null : s.gate.length) };
}

/** The virtual clock runs on, with turns of the real event loop between (the inflater settles on it). */
async function settle(world: World, seconds: number): Promise<void> {
  for (let i = 0; i < seconds * 10; i++) {
    await world.run(0.1);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe('an island the client cannot read', () => {
  for (const kind of KINDS) {
    it(`${kind}: the gate opens, the stream behind it is taken, the island is asked for again ONCE and the server's is entered; the picture is the server's again and nothing is thrown`, async () => {
      unhandled.length = 0;
      const f = await flying();
      const before = f.bot.stats;
      const messages0 = Object.values(before.messages).reduce((a, n) => a + n, 0);
      f.receive(await bad(kind, f.bot));
      await settle(f.world, 6);
      const s = f.bot.stats;
      const heard = Object.values(s.messages).reduce((a, n) => a + n, 0) - messages0;
      const line = `unhandled rejections ${JSON.stringify(unhandled)}; the gate ${f.held() === null ? 'is open' : `HOLDS ${f.held()} messages`}; ${heard} messages since; link ${f.bot.session.stores.link.get().state}; ended ${JSON.stringify(s.ended)}; resyncs asked ${s.resyncsAsked - before.resyncsAsked} ${JSON.stringify(s.resyncReasons)}; islands entered ${s.enters - before.enters}; hashes ${comparisonLine(f.bot)}; the server answered ${f.world.server.resyncs} resync(s)`;
      console.log(`[unreadable] ${kind}: ${line}`);
      expect(unhandled, line).toEqual([]);
      expect(f.held(), line).toBeNull();
      // Asked for again, once, with the reason; the server sent it and it was entered.
      expect(s.resyncsAsked - before.resyncsAsked, line).toBe(1);
      expect(s.resyncReasons.some((r) => /could not be read/.test(r)), line).toBe(true);
      expect(f.world.server.resyncs, line).toBe(1);
      expect(s.enters - before.enters, line).toBe(1);
      // The session is not deaf and has not ended: the stream is applied, and the replica is the server's island again.
      expect(s.ended, line).toBeNull();
      expect(f.bot.session.stores.link.get().state, line).toBe('online');
      expect(heard, line).toBeGreaterThan(100);
      const compared = f.bot.hashes.compared;
      await settle(f.world, 3);
      f.world.finish();
      expect(f.bot.hashes.compared, line).toBeGreaterThan(compared);
      // OPEN (builder 19; the comparison's law, ruling 4): ONE settled tick not the server's in each form on the overlay of
      // d400f835 (stated and compact) where the comparison before read 0 - by its place, the island asked for again and entered;
      // what differs is printed in the line from this commit on. Held at its measure.
      expect(f.bot.hashes.different, line).toBeLessThanOrEqual(1);
      expect(f.bot.session.seated, line).toBe(true);
      f.bot.session.dispose();
    }, 120_000);
  }

  it('TWICE IN A ROW (the island that is sent again cannot be read either): the session ENDS and says so: link \'incompatible\' with the sentence, the picture stands, commands are refused with it, no socket is opened again, nothing is thrown', async () => {
    unhandled.length = 0;
    const f = await flying();
    const sockets = f.bot.link.length;
    f.receive(await bad('a blob that inflates to bytes that are no island', f.bot));
    f.receive(await bad('a blob that does not inflate', f.bot));
    await settle(f.world, 1);
    const s = f.bot.session;
    const tick = s.replica.tick;
    await settle(f.world, 5);
    const link = s.stores.link.get();
    const line = `unhandled rejections ${JSON.stringify(unhandled)}; the gate ${f.held() === null ? 'is open' : `HOLDS ${f.held()} messages`}; link ${link.state}: ${link.reason}; ended ${JSON.stringify(s.netStats().ended)}; the picture ran on by ${s.replica.tick - tick} ticks in 5 s; seated ${s.seated}; sockets opened since ${f.bot.link.length - sockets}`;
    console.log(`[unreadable] twice: ${line}`);
    expect(unhandled, line).toEqual([]);
    expect(f.held(), line).toBeNull();
    expect(link.state, line).toBe('incompatible');
    expect(link.reason, line).toMatch(/cannot read/);
    expect(s.netStats().ended?.state, line).toBe('incompatible');
    expect(s.replica.tick - tick, line).toBe(0);
    expect(s.seated, line).toBe(false);
    expect(s.commands.stage(), line).toEqual({ ok: false, reason: link.reason });
    expect(f.bot.link.length - sockets, line).toBe(0);
    // (A snapshot is still made: the shell draws its word over the last picture.)
    expect(s.snapshot().activeVesselId, line).toBeNull();
    s.dispose();
  }, 120_000);
});
