/**
 * THE SLEEPING SERVER, a process around its shard on clocks the test moves: the isolate is ended when nobody is there and
 * nothing is under way, and comes back from the store for whoever wants the universe.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { StoredUniverse } from '@/core/contracts/universe';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import type { UniverseHost } from '@/universe/host';
import { emptyStored } from '@/universe/stored';
import type { FromShard, Seed, ToShard } from '../../../server/link/messages';
import { IdleServer } from '../../../server/roles/idle';
import { PassTime } from '../../../server/shard/directory';
import { makeRig, RIG_EPOCH, type Rig, type RigOptions } from './rig';
import { board } from '../../support/words';

/** A lamp that never lets its vessel rest, when the test wants one. */
const planted = vi.hoisted(() => ({ on: false }));
vi.mock('@/sim/modules/light', async (original) => {
  const real = await original<typeof import('@/sim/modules/light')>();
  return { ...real, light: { ...real.light, set: { ...real.light.set, moving: () => planted.on } } };
});

const MB = 1e6;

class Server {
  readonly store: StoredUniverse = emptyStored();
  readonly log: { event: string; atS: number; [k: string]: unknown }[] = [];
  readonly heard: FromShard[] = [];
  rig: Rig | null = null;
  idle: IdleServer;
  sockets = 0;
  /** What the process holds, when the test says so, bytes. */
  memory: number | null = null;
  storeAway = false;
  private clock = 0;
  private up = { ms: 0, at: 0 };
  private read = 0;
  private timers: { at: number; fn: () => void }[] = [];
  private kept: ToShard[] = [];
  private starts = false;

  constructor(
    private readonly o: RigOptions = {},
    private readonly sleeps = true,
  ) {
    const say = (event: string, fields: Record<string, unknown> = {}): void => void this.log.push({ event, atS: this.clock / 1000, ...fields });
    this.idle = new IdleServer({
      settings: { sleeps: this.sleeps, releaseS: 600, afterTimerS: 60, readyAheadS: 60, sleepAheadS: 120 },
      upMs: () => this.upMs,
      now: () => this.clock,
      timer: (ms, fn) => {
        const t = { at: this.clock + ms, fn };
        this.timers.push(t);
        return () => void (this.timers = this.timers.filter((x) => x !== t));
      },
      busy: () => (this.sockets > 0 ? 'a socket is open' : null),
      storeAway: () => this.storeAway,
      ask: (aheadMs) => this.rig!.tell({ t: 'sleep', aheadMs }),
      end: async () => void (this.rig = null),
      start: () => void (this.starts = true),
      back: () => {
        this.rig!.tell(...this.kept.splice(0));
      },
      fault: (why) => {
        throw new Error(why);
      },
      memoryBytes: () => this.memory ?? (this.rig ? 900 : 120) * MB,
      log: { info: say, warn: say },
    });
  }

  get upMs(): number {
    return this.up.ms + this.clock - this.up.at;
  }

  get atS(): number {
    return this.clock / 1000;
  }

  async start(): Promise<this> {
    await this.isolate(undefined);
    return this;
  }

  private async isolate(upMs: number | undefined): Promise<void> {
    this.rig = await makeRig(upMs === undefined ? null : this.store, { rules: 'default', forcedRestS: 900, forcedRestAllS: 7200, ...this.o, startAtMs: this.clock, upMs });
    if (upMs === undefined) Object.assign(this.store, this.rig.stored);
    this.read = 0;
  }

  /** What a socket says to the shard: kept while there is none. */
  tell(...m: ToShard[]): void {
    if (this.idle.level === 'awake') this.rig!.tell(...m);
    else {
      this.kept.push(...m);
      this.idle.need('socket');
    }
  }

  private async listen(): Promise<void> {
    if (!this.rig) return;
    const { said, logged } = this.rig;
    for (const l of logged.splice(0)) this.log.push({ atS: this.atS, ...(l as { event: string }) });
    for (; this.rig && this.read < said.length; this.read++) {
      const m = said[this.read]!;
      if (m.t !== 'metrics' && m.t !== 'batch') this.heard.push(m);
      if (m.t === 'metrics') {
        this.up = { ms: m.metrics.upMs, at: this.clock };
        this.idle.metrics(m.metrics.rest, m.metrics.sessions);
      } else if (m.t === 'slept') await this.idle.slept(m.wakes);
      else if (m.t === 'awake') this.idle.refused(m.why);
      else if (m.t === 'forcedRest') this.idle.forcedRest(m.vessels);
    }
  }

  /** `seconds` of the test's clock, a second at a time (a control tick at a time while anything flies or somebody is there). */
  async run(seconds: number, until: () => boolean = () => false): Promise<number> {
    const t0 = this.clock;
    while (this.clock < t0 + seconds * 1000 && !until()) {
      if (this.starts) {
        this.starts = false;
        await this.isolate(this.upMs);
        this.idle.ready();
      }
      if (this.rig && !this.rig.core.idle) await this.rig.run(1);
      else if (this.rig) await this.rig.jump(1);
      this.clock = this.rig?.now() ?? this.clock + 1000;
      await this.listen();
      for (const t of this.timers.filter((x) => x.at <= this.clock)) {
        if (!this.timers.includes(t)) continue;
        this.timers = this.timers.filter((x) => x !== t);
        t.fn();
      }
    }
    return (this.clock - t0) / 1000;
  }

  open(session: number, who: string, resume = false, watches = false): void {
    this.sockets++;
    this.tell({ t: 'open', session, accountId: `acc-${who}`, callsign: who.toUpperCase(), token: `tok-${who}`, resume, ...(watches ? { watches } : {}) });
  }

  leave(session: number): void {
    this.sockets--;
    this.tell({ t: 'lost', session, over: false });
  }

  asleep = (): boolean => this.idle.level === 'asleep';
  events = (name: string): Record<string, unknown>[] => this.log.filter((l) => l.event === name);
}

type Orbit = Extract<Seed, { form: 'vehicles' }>['orbit'];
const EARTH: Orbit = { bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 180 };
/** A drop of a few metres onto a small body: the ship is down a minute after the seeding. */
const CERES: Orbit = { bodyId: 'ceres', periapsisAltitude: -469_000, apoapsisAltitude: 4, inclinationDeg: 90, lanDeg: 0, argPeDeg: 270, trueAnomalyDeg: 180 };
const wren = (orbit: Orbit): Seed => ({ form: 'vehicles', orbit, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-ann', name: 'Wren' }] });
const ship = (periapsisAltitude: number): Seed => wren({ ...EARTH, periapsisAltitude });

/** Where a ship is that an island flies: over which point of its ground, how high and how fast. */
function flown(s: Server, vesselId: string): { over: { x: number; y: number; z: number }; altitude: number; speed: number; held: boolean } | null {
  const host = s.rig && (s.rig.core as unknown as { host: UniverseHost }).host;
  for (const h of host?.islands.values() ?? []) {
    const at = h.island.stateOf(vesselId);
    if (!at) continue;
    const over = quat.rotateInv(host!.frames.orientAt(h.island.bodyId, h.island.ut), at.r);
    return { over: v3.normalize(over), altitude: host!.frames.altitudeAt(h.island.bodyId, at.r, h.island.ut), speed: v3.len(at.v), held: h.island.member(vesselId)!.vessel.hold !== null };
  }
  return null;
}

const touches = (s: Server, vesselId: string): boolean => (s.rig!.core as unknown as { host: UniverseHost }).host.islandOfMember(vesselId)?.island.member(vesselId)?.vessel.contact.anyContact === true;

/** Ann comes and takes the seat of her ship. */
async function boards(s: Server, session: number, vesselId: string): Promise<void> {
  s.open(session, 'ann');
  await s.run(3);
  s.rig!.client(session, board(session, vesselId));
  await s.run(1);
  expect(s.rig!.seat(session)!.result).toMatchObject({ ok: true, vesselId, clockId: 'live' });
}

describe('a server with nobody on it', () => {
  beforeEach(() => void (planted.on = false));

  it('sleeps after ten minutes, and is awake for whoever comes with no second of the universe lost', async () => {
    const s = await new Server().start();
    s.open(1, 'ann');
    await s.run(5);
    const [ann] = (await s.rig!.seed(ship(400_000))).made as { vesselId: string }[];
    s.leave(1);
    const leftAt = s.atS;
    await s.run(1200, s.asleep);
    expect(s.atS - leftAt).toBeGreaterThanOrEqual(600);
    expect(s.atS - leftAt).toBeLessThan(640);
    expect(s.rig).toBeNull();
    // A night, and somebody comes.
    await s.run(8 * 3600);
    expect(s.asleep()).toBe(true);
    s.open(2, 'ann');
    await s.run(3);
    expect(s.idle.level).toBe('awake');
    expect(s.heard.filter((m) => m.t === 'opened').at(-1)).toMatchObject({ session: 2, ok: true });
    const st = await s.rig!.state();
    expect(st.liveTick / TICKS_PER_SECOND).toBeCloseTo(RIG_EPOCH / TICKS_PER_SECOND + s.atS, 0);
    expect(st.upMs / 1000).toBeCloseTo(s.atS, 0);
    // (It was not down: nothing is held for anybody, no date moved by an outage.)
    expect(s.store.outages).toEqual([]);
    expect(s.rig!.last('ready')).toMatchObject({ restored: true, outageMs: 0 });
    expect(st.rows.find((r) => r.id === ann!.vesselId)).toMatchObject({ status: 'passive' });
    expect(s.events('wake')).toMatchObject([{ why: 'socket' }]);
  }, 60_000);

  it('gets up in time for a parked ship that meets the air, flies it down, and lies down again a minute after', async () => {
    const s = await new Server().start();
    s.open(1, 'ann');
    await s.run(2);
    const [ann] = (await s.rig!.seed(ship(20_000))).made as { vesselId: string }[];
    s.leave(1);
    await s.run(1200, s.asleep);
    expect(s.asleep()).toBe(true);
    const dueS = s.idle.view().wakesFor as { upMs: number; kind: string };
    expect(dueS.kind).toBe('fateDue');
    await s.run(3600, () => !s.asleep());
    await s.run(5);
    expect(s.idle.level).toBe('awake');
    expect(s.atS).toBeGreaterThan(dueS.upMs / 1000 - 62);
    expect(s.atS).toBeLessThan(dueS.upMs / 1000 - 50);
    await s.run(120, () => s.rig!.stored.islands.size > 0);
    expect(s.atS).toBeCloseTo(dueS.upMs / 1000, -1);
    expect((await s.rig!.islands()).flatMap((i) => i.members)).toContain(ann!.vesselId);
    await s.run(2400, () => s.rig!.core.idle);
    const downAt = s.atS;
    await s.run(600, s.asleep);
    expect(s.atS - downAt).toBeLessThan(120);
    expect(s.events('wake')).toMatchObject([{ why: 'timer' }]);
  }, 120_000);

  it('stays up while pages are being opened, and never ends the shard under somebody who comes at that moment', async () => {
    const s = await new Server().start();
    for (let i = 0; i < 6; i++) {
      await s.run(300);
      s.idle.need('page');
    }
    expect(s.events('sleep')).toEqual([]);
    await s.run(700, () => s.idle.level === 'falling');
    s.open(1, 'ann');
    await s.run(10);
    expect(s.idle.level).toBe('awake');
    expect(s.heard.filter((m) => m.t === 'opened')).toMatchObject([{ session: 1, ok: true }]);
  }, 60_000);

  it('puts to rest what will not come to rest by itself, says which part it was, and sleeps', async () => {
    const s = await new Server().start();
    s.open(1, 'ann');
    await s.run(2);
    // A ship that comes down softly on a small body and stands there, with a lamp that never rests.
    planted.on = true;
    const [down] = (await s.rig!.seed(wren(CERES))).made as { vesselId: string }[];
    const { vesselId } = down!;
    // (It slides and hops down its slope for some minutes first.)
    let stood = 0;
    await s.run(900, () => (stood = touches(s, vesselId) ? stood + 1 : 0) >= 60);
    expect(stood).toBe(60);
    s.leave(1);
    const leftAt = s.atS;
    await s.run(800);
    expect((await s.rig!.islands()).flatMap((i) => i.members)).toContain(vesselId);
    await s.run(1200, s.asleep);
    expect(s.asleep()).toBe(true);
    expect(s.atS - leftAt).toBeLessThan(20 * 60);
    const said = s.events('forced-rest').find((l) => l.vesselId === vesselId)!;
    expect(said).toMatchObject({ name: 'Wren (seeded)', cause: 'contact', module: 'light', parts: ['sc-capsule'], now: 'held' });
    expect(s.idle.lines().join('\n')).toContain('light on sc-capsule');
    // It is where it was, and flies again for whoever comes aboard.
    planted.on = false;
    await boards(s, 2, vesselId);
    expect((await s.rig!.state()).rows.find((r) => r.id === vesselId)).toMatchObject({ status: 'attended' });
  }, 120_000);

  it('stays up for somebody who only watches, tells the operator of nobody missing, and sleeps ten minutes after they left', async () => {
    const s = await new Server().start();
    s.open(1, 'eve', false, true);
    await s.run(3700);
    expect(s.idle.level).toBe('awake');
    expect(s.idle.view()).toMatchObject({ aloneS: null, holds: null });
    expect(s.events('awake-without-people')).toEqual([]);
    s.leave(1);
    const leftAt = s.atS;
    await s.run(1200, s.asleep);
    expect(s.atS - leftAt).toBeGreaterThanOrEqual(600);
    expect(s.atS - leftAt).toBeLessThan(640);
  }, 120_000);

  it('does not wait for ever for an orbit in the last of the air, and its owner finds the ship in orbit', async () => {
    const s = await new Server({ forcedRestAllS: 700 }).start();
    s.open(1, 'ann');
    await s.run(2);
    const [low] = (await s.rig!.seed(wren({ ...EARTH, periapsisAltitude: 134_000, apoapsisAltitude: 136_000, trueAnomalyDeg: 0 }))).made as { vesselId: string }[];
    await s.run(5);
    s.leave(1);
    const leftAt = s.atS;
    await s.run(690);
    const before = flown(s, low!.vesselId)!;
    expect(before.speed).toBeGreaterThan(7800);
    await s.run(120, s.asleep);
    expect(s.asleep()).toBe(true);
    expect(s.atS - leftAt).toBeLessThan(730);
    expect(s.events('forced-rest')).toMatchObject([{ vesselId: low!.vesselId, cause: 'atmosphere', now: 'waiting' }]);
    // Nothing is due for it: the night passes.
    expect(s.idle.view().wakesFor).toBeNull();
    await s.run(3 * 3600);
    expect(s.asleep()).toBe(true);
    await boards(s, 2, low!.vesselId);
    const after = flown(s, low!.vesselId)!;
    expect(after.held).toBe(false);
    expect(after.speed).toBeCloseTo(before.speed, -1);
    expect(Math.abs(after.altitude - before.altitude)).toBeLessThan(25_000);
    await s.run(20);
    // (It flies: it went on along its orbit.)
    expect(v3.dist(flown(s, low!.vesselId)!.over, after.over)).toBeGreaterThan(0.01);
  }, 120_000);

  it('leaves a ship that is falling where it is, and it falls on when somebody is there', async () => {
    const s = await new Server({ forcedRestS: 30, forcedRestAllS: 60 }).start();
    s.open(1, 'ann');
    await s.run(2);
    const [low] = (await s.rig!.seed(ship(20_000))).made as { vesselId: string }[];
    s.leave(1);
    await s.run(1200, s.asleep);
    await s.run(7200, () => flown(s, low!.vesselId) !== null);
    let last = flown(s, low!.vesselId)!;
    await s.run(120, () => {
      const now = flown(s, low!.vesselId);
      if (now) last = now;
      return now === null;
    });
    expect(s.events('forced-rest')).toMatchObject([{ vesselId: low!.vesselId, now: 'waiting' }]);
    await s.run(300, s.asleep);
    expect(s.asleep()).toBe(true);
    await s.run(6 * 3600);
    expect(s.asleep()).toBe(true);
    await boards(s, 2, low!.vesselId);
    const after = flown(s, low!.vesselId)!;
    expect(after.held).toBe(false);
    expect(after.altitude).toBeLessThan(last.altitude);
    expect(after.altitude).toBeGreaterThan(last.altitude - 5000);
    // (Over the ground it was over: six hours turned that by a quarter of the world.)
    expect(v3.dist(after.over, last.over)).toBeLessThan(0.02);
    await s.run(10);
    expect(flown(s, low!.vesselId)!.altitude).toBeLessThan(after.altitude);
  }, 120_000);

  it('gives a ship that comes down long after everybody left its own time to come to rest', async () => {
    const s = await new Server({}, false).start();
    s.open(1, 'ann');
    await s.run(2);
    s.leave(1);
    await s.run(905);
    // (It touches the ground a minute later and slides and hops for another five.)
    const [down] = (await s.rig!.seed(wren(CERES))).made as { vesselId: string }[];
    await s.run(60);
    await s.run(1200, () => s.rig!.core.idle);
    expect(s.store.vessels.get(down!.vesselId)).toMatchObject({ status: 'passive', state: { kind: 'landed' } });
    expect(s.events('forced-rest')).toEqual([]);
  }, 120_000);

  it('hands its clock on as it is when the last pass ends: the second it takes to let the ground go is not lost', () => {
    let now = 5000;
    const time = new PassTime(() => now, () => now);
    time.start(80_000);
    now += 10_000;
    time.sync();
    now += 983;
    expect(time.upMs()).toBe(90_000);
    expect(time.instantMs()).toBe(90_983);
    // (Clocks that were stopped for the database stand.)
    time.stop();
    now += 4000;
    expect(time.instantMs()).toBe(90_000);
  });

  it('tells the operator of a sleep that keeps too much memory, and not of one whose memory is only just coming back', async () => {
    const s = await new Server().start();
    s.memory = 300 * MB;
    await s.run(1200, s.asleep);
    expect(s.asleep()).toBe(true);
    s.idle.sample();
    expect(s.events('asleep-memory')).toEqual([]);
    s.memory = 110 * MB;
    await s.run(20);
    s.idle.sample();
    expect(s.events('asleep-memory')).toEqual([]);
    expect(s.idle.view().memoryBytes).toMatchObject({ asleep: 110 * MB });
    s.memory = 300 * MB;
    s.idle.sample();
    expect(s.events('asleep-memory')).toMatchObject([{ MB: 300, boundMB: 200 }]);
  }, 60_000);

  it('waits for a database that is away while it wakes, and gives up only on a universe that does not come', () => {
    let now = 0;
    let due = null as { at: number; fn: () => void } | null;
    let away = true;
    const faults: number[] = [];
    const nothing = (): void => undefined;
    const idle = new IdleServer({
      settings: { sleeps: true, releaseS: 600, afterTimerS: 60, readyAheadS: 60, sleepAheadS: 120 },
      upMs: () => now,
      now: () => now,
      timer: (ms, fn) => {
        const t = (due = { at: now + ms, fn });
        return () => void (due === t && (due = null));
      },
      busy: () => null,
      storeAway: () => away,
      ask: nothing,
      end: async () => undefined,
      start: nothing,
      back: nothing,
      fault: () => void faults.push(now / 1000),
      memoryBytes: () => 0,
      log: { info: nothing, warn: nothing },
    });
    const pass = (seconds: number): void => {
      for (const end = now + seconds * 1000; now < end; now += 1000) {
        if (due === null || due.at > now) continue;
        const { fn } = due;
        due = null;
        fn();
      }
    };
    idle.metrics({ calmSinceUpMs: 0, aloneSinceUpMs: 0, holds: null }, 0);
    pass(601);
    expect(idle.level).toBe('falling');
    return idle.slept({ upMs: 1_000_000, kind: 'fateDue' }).then(() => {
      pass(3600);
      expect(idle.level).toBe('waking');
      expect(faults).toEqual([]);
      away = false;
      const backAt = now / 1000;
      pass(300);
      expect(faults[0]! - backAt).toBeGreaterThan(170);
      expect(faults[0]! - backAt).toBeLessThan(200);
    });
  });
});
