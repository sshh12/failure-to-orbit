/**
 * THE SLEEPING SERVER, a process around its shard on clocks the test moves: the isolate is ended when nobody is there and
 * nothing is under way, and comes back from the store for whoever wants the universe.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { StoredUniverse } from '@/core/contracts/universe';
import { emptyStored } from '@/universe/stored';
import type { FromShard, Seed, ToShard } from '../../../server/link/messages';
import { IdleServer } from '../../../server/roles/idle';
import { makeRig, RIG_EPOCH, type Rig, type RigOptions } from './rig';

/** A lamp that never lets its vessel rest, when the test wants one. */
const planted = vi.hoisted(() => ({ on: false }));
vi.mock('@/sim/vessel/modules/light', async (original) => {
  const real = await original<typeof import('@/sim/vessel/modules/light')>();
  return { ...real, light: { ...real.light, moving: () => planted.on } };
});

const MB = 1e6;

class Server {
  readonly store: StoredUniverse = emptyStored();
  readonly log: { event: string; atS: number; [k: string]: unknown }[] = [];
  readonly heard: FromShard[] = [];
  rig: Rig | null = null;
  idle: IdleServer;
  sockets = 0;
  private clock = 0;
  private up = { ms: 0, at: 0 };
  private read = 0;
  private timers: { at: number; fn: () => void }[] = [];
  private kept: ToShard[] = [];
  private starts = false;

  constructor(private readonly o: RigOptions = {}) {
    const say = (event: string, fields: Record<string, unknown> = {}): void => void this.log.push({ event, atS: this.clock / 1000, ...fields });
    this.idle = new IdleServer({
      settings: { sleeps: true, releaseS: 600, afterTimerS: 60, readyAheadS: 60, sleepAheadS: 120 },
      upMs: () => this.upMs,
      now: () => this.clock,
      timer: (ms, fn) => {
        const t = { at: this.clock + ms, fn };
        this.timers.push(t);
        return () => void (this.timers = this.timers.filter((x) => x !== t));
      },
      busy: () => (this.sockets > 0 ? 'a socket is open' : null),
      ask: (aheadMs) => this.rig!.tell({ t: 'sleep', aheadMs }),
      end: async () => void (this.rig = null),
      start: () => void (this.starts = true),
      back: () => {
        this.rig!.tell(...this.kept.splice(0));
      },
      fault: (why) => {
        throw new Error(why);
      },
      memoryBytes: () => (this.rig ? 900 : 120) * MB,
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

  open(session: number, who: string, resume = false): void {
    this.sockets++;
    this.tell({ t: 'open', session, accountId: `acc-${who}`, callsign: who.toUpperCase(), token: `tok-${who}`, resume });
  }

  leave(session: number): void {
    this.sockets--;
    this.tell({ t: 'lost', session, over: false });
  }

  asleep = (): boolean => this.idle.level === 'asleep';
  events = (name: string): Record<string, unknown>[] => this.log.filter((l) => l.event === name);
}

const orbit = (periapsisAltitude: number, trueAnomalyDeg = 180): Extract<Seed, { form: 'vehicles' }>['orbit'] => ({ bodyId: 'earth', periapsisAltitude, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg });
const ship = (periapsisAltitude: number): Seed => ({ form: 'vehicles', orbit: orbit(periapsisAltitude), crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-ann', name: 'Wren' }] });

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
    const [wren] = (await s.rig!.seed({ form: 'vehicles', orbit: { bodyId: 'ceres', periapsisAltitude: -469_000, apoapsisAltitude: 4, inclinationDeg: 90, lanDeg: 0, argPeDeg: 270, trueAnomalyDeg: 180 }, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-ann', name: 'Wren' }] })).made as { vesselId: string }[];
    const { vesselId } = wren!;
    await s.run(10);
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
    s.open(2, 'ann');
    await s.run(3);
    s.rig!.client(2, { type: 'attach', reqId: 2, vesselId, clockId: null });
    await s.run(3);
    expect(s.rig!.seat(2)!.result).toMatchObject({ ok: true, vesselId });
    expect((await s.rig!.state()).rows.find((r) => r.id === vesselId)).toMatchObject({ status: 'attended' });
  }, 120_000);
});
