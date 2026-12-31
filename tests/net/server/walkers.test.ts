/**
 * PEOPLE WITHOUT A SHIP on a real game process: two pages come in at a place of the world, walk and see each other, one sits down in what
 * is parked there and gets out; the process is stopped and started again under them; and when both have gone the server sleeps.
 *
 *   npm run test:net -- part=asleep
 */
import { webcrypto } from 'node:crypto';
import { expect, it } from 'vitest';
import { ClientLink, createNetStores } from '@/client/link';
import { NetSession } from '@/client/net';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import { v3, type Vec3 } from '@/core/math/vec3';
import { connectWebSocket, RealScheduler } from '@/net';
import { WorldRoster } from '@/sim/world/roster';
import { proofBytes } from '../../../server/gate/identity';
import { createRealTerrain, loadLibrary } from '../../../tools/sim/realWorld';
import { Feet, groundOf, other, TURN } from '../client/harness/onFoot';
import { ops, type Ops } from './script';
import { control, endpoints, until } from './stack';

const RELEASE_S = Number(process.env.STACK_GAME_IDLE_RELEASE_S ?? 600);
/** Where people stand beside something of the world that they can drive. */
const PLACE = 'west-field-stands';
const PARKED = 'jeeps-west';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A page of the game with nothing to draw on: its session over a real socket, with an account and a key of its own. */
class Page {
  last: SimSnapshot | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  readonly feet: Feet;

  private constructor(readonly session: NetSession, private readonly link: ClientLink, defs: DefLibrary) {
    this.feet = new Feet(defs, session);
  }

  static async open(defs: DefLibrary, name: string, build: string, defsHash: string): Promise<Page> {
    const key = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const publicKey = Buffer.from(await webcrypto.subtle.exportKey('raw', key.publicKey)).toString('base64');
    const res = await fetch(`${endpoints().api[0]}/api/account`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ callsign: `${name}${Date.now() % 100000}`, publicKey }) });
    const { accountId } = (await res.json()) as { accountId: string };
    const link = new ClientLink({
      scheduler: new RealScheduler(),
      connect: () => connectWebSocket(endpoints().gate[0]!),
      identity: { accountId, sign: async (nonce, serverId, signed) => new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, proofBytes(nonce, serverId, signed))) },
      build,
      defsHash,
      random: Math.random,
      stores: createNetStores(),
    });
    const page = new Page(new NetSession({ link, defs, terrain: await createRealTerrain(defs, { bodies: [Object.values(defs.sites)[0]!.bodyId] }) }), link, defs);
    link.start();
    let ready = false;
    void page.session.ready.then(() => (ready = true));
    let was = performance.now();
    page.timer = setInterval(() => {
      const now = performance.now();
      page.session.advance((now - was) / 1000);
      was = now;
      if (ready) page.last = page.session.snapshot();
    }, 1000 / 60);
    return page;
  }

  get self(): PersonSnapshot | undefined {
    return this.last?.people?.find((p) => p.own);
  }

  get other(): PersonSnapshot | undefined {
    return this.last?.people && other(this.last);
  }

  /** Where they stand on the ground. */
  get stands(): Vec3 {
    return groundOf(this.last!, this.self!);
  }

  /** So they walk for a while, and come to a stand. */
  async walk(ahead: number, turn: number, ms: number): Promise<void> {
    this.feet.go(ahead, 0, turn);
    await sleep(ms);
    this.feet.go(0);
    await sleep(700);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.link.leave();
    this.session.dispose();
  }
}

it('two people come in on foot, walk, sit down and get up, are where they were after a restart, and leave the server asleep', async () => {
  const defs = await loadLibrary();
  const up = async (): Promise<Ops> => {
    let s!: Ops;
    await until('the game process active', async () => {
      try {
        return (s = await ops()).state === 'active';
      } catch {
        return false;
      }
    }, 120_000, 300);
    return s;
  };
  const { defsHash } = await up();
  const { buildId } = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
  const [ann, bob] = [await Page.open(defs, 'ANN', buildId, defsHash), await Page.open(defs, 'BOB', buildId, defsHash)];
  try {
    for (const page of [ann, bob]) {
      await until('the page online', () => page.session.stores.link.get().state === 'online', 30_000, 50);
      expect(await page.session.universe.enter({ kind: 'place', place: PLACE })).toMatchObject({ ok: true });
      await until('somebody on their feet', () => page.self?.mode === 'stand', 20_000, 50);
    }
    await until('each in the other\'s picture', () => ann.other !== undefined && bob.other !== undefined, 10_000, 50);

    for (const page of [ann, bob]) {
      const from = page.stands;
      await page.walk(1, 0, 1200);
      expect(v3.dist(page.stands, from)).toBeGreaterThan(0.5);
      await page.walk(1, TURN / 2, 1200);
    }

    // To the nearest that is parked there, and to its wheel.
    const world = new WorldRoster(defs, { slot: () => null, ground: () => 0, settlement: () => null });
    const cars = world.near(ann.self!.frame.kind === 'body' ? ann.self!.frame.body : '', ann.stands, 1000, 0).filter((x) => x.entry === PARKED);
    const pace = setInterval(() => ann.feet.towards(ann.last!, cars[0]!.at.p), 50);
    try {
      await until('a seat within reach', () => ann.feet.offer(ann.last!, 'sit') !== undefined, 40_000, 20);
    } finally {
      clearInterval(pace);
      ann.feet.go(0);
    }
    await sleep(1000);
    ann.feet.use(ann.last!, 'sit');
    await until('somebody at the wheel', () => ann.self?.mode === 'station' && ann.last?.viewer?.station != null, 20_000, 50);
    ann.feet.use(ann.last!, 'leave');
    await until('somebody on their feet again', () => ann.self?.mode === 'stand' && ann.last?.viewer?.station === null, 20_000, 50);
    await sleep(1500);

    const were = [ann.stands, bob.stands];
    const { instance } = await up();
    await control('stop', 'game');
    await control('start', 'game');
    expect((await up()).instance).not.toBe(instance);
    await until('both pages back', () => [ann, bob].every((p) => p.session.stores.link.get().state === 'online' && p.self !== undefined && p.other !== undefined), 60_000, 100);
    await sleep(1500);
    [ann, bob].forEach((p, i) => expect(v3.dist(p.stands, were[i]!)).toBeLessThan(0.02));
  } finally {
    ann.close();
    bob.close();
  }
  await until('the server asleep', async () => ((await ops()) as unknown as { idle: { level: string } }).idle.level === 'asleep', (RELEASE_S + 240) * 1000, 1000);
}, (RELEASE_S + 500) * 1000);
