/** A deploy that waits: how long a server stays that is told to go, and what its shard says is still under way. */
import { describe, expect, it } from 'vitest';
import type { Seed, UnderWay } from '../../../server/link/messages';
import { Leaving } from '../../../server/roles/leaving';
import { board, input, launch, levers } from '../../support/words';
import { makeRig } from './rig';

/** A server that flies version 1, on a clock of the test. `wanted`: what the server that waits says it flies. */
function server(wanted: string | null) {
  const s = { now: 0, ends: Infinity, over: null as (() => void) | null, stays: [] as number[], log: [] as { event: string; [k: string]: unknown }[] };
  const say = (event: string, fields: Record<string, unknown> = {}): void => void s.log.push({ event, ...fields });
  const leaving = new Leaving({
    flight: '1',
    wanted: () => (wanted === 'broken' ? Promise.reject(new Error('the database is away')) : Promise.resolve(wanted)),
    maxS: 600,
    lastS: 20,
    now: () => s.now,
    timer: (ms, fn) => {
      s.ends = s.now + ms;
      s.over = fn;
      return () => void (s.over = null);
    },
    stay: (until) => void s.stays.push(until),
    log: { info: say, warn: say },
  });
  const stop = async (deadlineMs: number): Promise<{ gone: () => Promise<boolean> }> => {
    let gone = false;
    void leaving.wait(deadlineMs).then(() => void (gone = true));
    const settled = (): Promise<void> => new Promise((r) => setImmediate(r));
    await settled();
    return { gone: async () => (await settled(), gone) };
  };
  return { s, leaving, stop };
}
const ANN: UnderWay = { vesselId: 'v-1', name: 'Ann', why: 'thrust' };

describe('a server that is told to go', () => {
  it('goes at once when nobody waits, when the next one flies the same version, when it is not known, and when there is no time', async () => {
    for (const wanted of [null, '1', 'broken']) expect(await (await server(wanted).stop(620_000)).gone()).toBe(true);
    expect(await (await server('2').stop(15_000)).gone()).toBe(true);
  });

  it('stays for the ships under way when the next one flies another version, and goes as soon as there are none', async () => {
    const { s, leaving, stop } = server('2');
    const it = await stop(620_000);
    expect(s.stays).toEqual([600_000]);
    leaving.underWay([ANN]);
    s.now = 90_000;
    expect(await it.gone()).toBe(false);
    expect(leaving.view()).toEqual({ wanted: '2', forS: 90, atMostS: 600, underWay: [ANN] });
    leaving.underWay([]);
    expect(await it.gone()).toBe(true);
    expect(leaving.waits).toBe(false);
    expect(s.log.at(-1)).toMatchObject({ event: 'deploy-wait-over', why: 'nothing is under way', waitedS: 90, stillUnderWay: [] });
  });

  it('goes when the time is up, twenty seconds before the platform ends it, and the log names what it left in the air', async () => {
    const { s, leaving, stop } = server('2');
    const it = await stop(120_000);
    expect(s.ends).toBe(100_000);
    leaving.underWay([ANN]);
    s.now = s.ends;
    s.over!();
    expect(await it.gone()).toBe(true);
    expect(s.log.at(-1)).toMatchObject({ event: 'deploy-wait-over', why: 'the time is up', stillUnderWay: [ANN] });
  });
});

describe('the universe of a server that is about to be replaced', () => {
  const orbit = (trueAnomalyDeg: number): Extract<Seed, { form: 'vehicles' }>['orbit'] => ({ bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg });

  it('launches nobody any more, and names the ship under thrust until its engine is off, but none that coasts or stands', async () => {
    const a = await makeRig(null, { rules: 'default' });
    const ids = ['ann', 'bob', 'cid'];
    a.tell(...ids.map((id, i) => ({ t: 'open' as const, session: i + 1, accountId: `acc-${id}`, callsign: id.toUpperCase(), token: `tok-${id}`, resume: false })));
    await a.run(0.2);
    const ship = (nu: number, id: string): Seed => ({ form: 'vehicles', orbit: orbit(nu), crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: `acc-${id}`, name: id }] });
    const [ann, bob] = (await a.seed(ship(0, 'ann'), ship(90, 'bob'))).made as { vesselId: string }[];
    a.client(1, board(1, ann!.vesselId));
    a.client(2, board(1, bob!.vesselId));
    a.client(3, launch(1, { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'C' }));
    await a.run(2);
    expect(a.seat(3)!.result).toMatchObject({ ok: true });
    const t0 = await a.liveTick();
    a.client(1, input(levers(1, t0 + 12, 255)));
    await a.run(3);

    a.tell({ t: 'leave', untilUpMs: 600_000 });
    await a.run(1);
    expect(a.last('underWay')!.vessels).toMatchObject([{ vesselId: ann!.vesselId }]);
    // Whoever comes now is told why nothing lifts off; whoever flies goes on.
    a.tell({ t: 'open', session: 4, accountId: 'acc-dan', callsign: 'DAN', token: 'tok-dan', resume: false });
    a.client(4, launch(1, { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-3', slot: { kind: 'live' }, name: 'D' }));
    await a.run(1);
    const refused = a.seat(4)!.result;
    expect(refused.ok ? null : refused.reason).toBe('The server is about to be updated: launches go on after that, in 10 minutes at the latest.');

    a.client(1, input(levers(2, (await a.liveTick()) + 12, 0)));
    await a.run(30);
    expect(a.last('underWay')!.vessels).toEqual([]);
  }, 120_000);
});
