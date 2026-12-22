/**
 * TWO PLAYERS DOCK ON THE REAL SERVER: two accounts, each with the session a page flies with (`NetSession`: a replica, the
 * instruments, the levers) over a WebSocket of its own, in two ships the operator's seeding put 25 m apart on one orbit.
 *
 *   npm run stack -- --fresh -- npm run test:net -- tests/net/server/dock.test.ts
 */
import { webcrypto } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DeviceIdentity, httpIdentityApi, memoryStorage } from '@/client/identity';
import { NetSession } from '@/client/net';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent, VesselSnapshot } from '@/core/contracts/sim';
import type { TerrainAuthority } from '@/terrain';
import { hashLibrary } from '@/core/defs/hash';
import { connectWebSocket, RealScheduler } from '@/net';
import { createRealTerrain, loadLibrary } from '../../../tools/sim/realWorld';
import type { BotPilot } from '../client/harness/world';
import { fliesIn, KESTREL, own, PELICAN, STILL, waits, type ShipKind } from '../../unit/client/meetScene';
import { ops, seed } from './script';
import { control, endpoints, servedCommit, until as reached } from './stack';

const FRAME_MS = 16;

/** `until` of ./stack.ts; a wait that ends in vain says what each player sees. */
const until = (what: string, test: () => boolean | Promise<boolean>, timeoutMs: number, everyMs?: number): Promise<number> =>
  reached(what, test, timeoutMs, everyMs).catch((e: Error) => {
    throw new Error([e.message, ...[ann, bob].filter(Boolean).map((p) => p.seen())].join('\n'));
  });

class Player {
  readonly session: NetSession;
  readonly events: SimEvent[] = [];
  readonly errors: unknown[] = [];
  pilot: BotPilot = () => STILL;
  vesselId = '';
  port = '';
  private readonly timer: ReturnType<typeof setInterval>;
  private last = performance.now();

  private constructor(readonly callsign: string, readonly accountId: string, session: NetSession) {
    this.session = session;
    this.timer = setInterval(() => this.frame(), FRAME_MS);
  }

  static async arrive(callsign: string, defs: DefLibrary, terrain: TerrainAuthority, build: string): Promise<Player> {
    const base = endpoints().api[0]!;
    const api = httpIdentityApi({ request: async (_service, path, init) => ({ ok: true, base, response: await fetch(`${base}${path}`, init as RequestInit) }) });
    const device = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle: webcrypto.subtle as SubtleCrypto });
    const made = await device.create(callsign);
    if (!made.ok) throw new Error(made.reason);
    const identity = device.sessionIdentity();
    // (The document is read anew at every attempt: the server that comes back has another port.)
    const session = new NetSession({ defs, terrain, scheduler: new RealScheduler(), connect: () => connectWebSocket(endpoints().gate[0]!), identity, build, defsHash: hashLibrary(defs) });
    session.start();
    const p = new Player(callsign, identity.accountId, session);
    await until(`${callsign} online`, () => p.online, 20_000);
    return p;
  }

  get online(): boolean {
    return this.session.stores.link.get().state === 'online';
  }
  get ship(): VesselSnapshot | undefined {
    return this.session.replica.island ? own(this.session.peek()) : undefined;
  }

  async takes(ship: { vesselId: string; craftIds: string[] }, kind: ShipKind): Promise<void> {
    this.vesselId = ship.vesselId;
    this.port = `${ship.craftIds[0]!}/${kind.nose}`;
    const r = await this.session.universe.attach(ship.vesselId);
    if (!r.ok) throw new Error(`${this.callsign}: ${r.reason}`);
    await until(`${this.callsign} in the seat`, () => this.ship?.id === ship.vesselId, 20_000);
  }

  private frame(): void {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    const s = this.session;
    if (!s.replica.island || s.terrainPending()) return;
    try {
      s.advance(dt, () => s.setControls(this.pilot(s.peek(), s.commands, s) ?? STILL));
      this.events.push(...s.snapshot().events);
    } catch (e) {
      this.errors.push(e);
    }
  }

  /** What the player has before the eyes, for a test that failed. */
  seen(): string {
    const s = this.session.replica.island ? this.session.peek() : null;
    return `${this.callsign}: ${JSON.stringify({
      link: this.session.stores.link.get().state,
      terrainPending: this.session.terrainPending(),
      ut: s?.simUt,
      ships: s?.vessels.map((v) => ({ id: v.id, own: v.id === s.activeVesselId, helm: v.helm.callsign, links: v.links.length })),
      docking: s?.readouts.docking,
      events: this.events.slice(-6),
      errors: [...new Set(this.errors.map((e) => (e instanceof Error ? e.stack ?? e.message : String(e)).slice(0, 700)))].slice(0, 3),
    })}`;
  }

  leave(): void {
    clearInterval(this.timer);
    this.session.dispose();
  }
}

let defs: DefLibrary;
let ann: Player;
let bob: Player;
let ship = '';

beforeAll(async () => {
  servedCommit();
  defs = await loadLibrary();
  const terrain = await createRealTerrain(defs);
  await until('the game process active', async () => (await ops().catch(() => null))?.state === 'active', 60_000, 200);
  const { buildId } = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
  ann = await Player.arrive('HERON-7', defs, terrain, buildId);
  bob = await Player.arrive('TERN-8', defs, terrain, buildId);
  const orbit = (trueAnomalyDeg: number) => ({ bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 28.5, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg });
  const ships = await seed([
    { form: 'vehicles', orbit: orbit(0), crafts: [{ vehicleId: KESTREL.vehicleId, stagesAlreadyFired: KESTREL.stagesAlreadyFired, ownerId: ann.accountId, name: 'Heron' }] },
    { form: 'vehicles', orbit: orbit((25 / (defs.bodies['earth']!.radius + 400_000)) * (180 / Math.PI)), crafts: [{ vehicleId: PELICAN.vehicleId, stagesAlreadyFired: PELICAN.stagesAlreadyFired, ownerId: bob.accountId, name: 'Tern' }] },
  ]);
  await ann.takes(ships[0]!, KESTREL);
  await bob.takes(ships[1]!, PELICAN);
}, 180_000);

afterAll(() => {
  ann?.leave();
  bob?.leave();
});

const told = (p: Player, type: SimEvent['type']): number => p.events.filter((e) => e.type === type).length;

it('one flies in and docks: both sit in one ship under one helm', async () => {
  const flight = fliesIn(defs, ann, bob);
  ann.pilot = flight.bot;
  bob.pilot = waits(bob, ann);
  await until('the hard dock', () => flight.pilot.done || flight.pilot.failure !== null, 300_000);
  expect(flight.pilot.failure).toBeNull();
  await until('one ship in both pages', () => ann.ship !== undefined && ann.ship.id === bob.ship?.id && ann.ship.links.length === 1 && bob.ship.links.length === 1, 10_000);
  ann.pilot = bob.pilot = () => STILL;
  ship = ann.ship!.id;
  expect([told(ann, 'docked'), told(bob, 'docked')]).toEqual([1, 1]);
  expect(ann.ship!.helm).toEqual(bob.ship!.helm);
  expect(ann.ship!.helm.callsign).toBe('TERN-8');
  expect(ann.session.commands.setSasEnabled(false)).toEqual({ ok: false, reason: 'TERN-8 has the helm' });
}, 330_000);

it('the server is stopped and started while they are docked: both come back to the one ship', async () => {
  await control('stop', 'game');
  await until('both have lost the server', () => !ann.online && !bob.online, 30_000);
  await control('start', 'game');
  await until('both back', () => ann.online && bob.online && ann.ship?.id === ship && bob.ship?.id === ship, 120_000);
  expect(ann.ship!.links).toHaveLength(1);
  expect(ann.ship!.crafts.map((c) => c.ownerCallsign).sort()).toEqual(['HERON-7', 'TERN-8']);
  expect(bob.ship!.helm.callsign).toBe('TERN-8');
}, 180_000);

it('the pilot at the helm leaves and comes back; then the guest undocks, and each flies the own ship', async () => {
  expect((await bob.session.universe.detach()).ok).toBe(true);
  await until('the helm is hers', () => ann.ship?.helm.callsign === 'HERON-7', 10_000);
  await bob.session.universe.attach(ship);
  await until('he is back aboard', () => bob.ship?.id === ship, 20_000);
  expect(bob.session.commands.undock!(bob.port).ok).toBe(true);
  await until('two ships again', () => ann.ship?.id === ann.vesselId && bob.ship?.id === bob.vesselId, 15_000);
  expect([ann.ship!.helm.callsign, bob.ship!.helm.callsign]).toEqual(['HERON-7', 'TERN-8']);
  for (const p of [ann, bob]) expect(p.session.commands.setSasMode('prograde').ok).toBe(true);
  await until('both steer', () => [ann, bob].every((p) => p.session.peek().readouts.sasMode === 'prograde'), 5_000);
  expect([...ann.errors, ...bob.errors]).toEqual([]);
}, 90_000);
