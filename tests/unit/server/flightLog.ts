/**
 * ONE INPUT LOG FOR A SHARD (server/shard/core.ts), flown through a rig (`./rig.ts`). Everything a session can say to a shard is in it once, in a fixed order on the
 * rig's clock, so two flights of it can be compared record for record:
 *
 *   two pilots open, subscribe and ask names; each launches from a pad of one site; the first flies eight
 *   seconds under thrust with a lever sample every pass (the levers move), stages and switches SAS; the second
 *   leaves its seat, takes it again, sets a target, asks a time rate, is lost and resumes; the first asks its
 *   island again (`resync`); the public documents, the census, the operator's state and islands are asked;
 *   debris and a parked ship are seeded; the universe is frozen for a lost
 *   database and thawed, then drained; a new shard is made from the store twenty seconds later, both sessions
 *   resume, and the first flies two seconds more.
 *
 * `recordOf` is what a flight leaves: every word the shard said, in order, as text (bytes in hex), without the
 * numbers that are a clock's or a heap's.
 */
import { createHash } from 'node:crypto';
import type { ClientMessage, ServerMessage } from '@/core/contracts/net';
import type { FromShard, Seed } from '../../../server/link/messages';
import { loadLibrary } from '../session/fixtures';
import type { Rig } from './rig';

const SITE = 'ka-lae';
const LEAD = 18;

const text = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) => {
    if (v instanceof Uint8Array) return `bytes:${Buffer.from(v).toString('hex')}`;
    if (v instanceof Map) return { map: [...v] };
    if (v instanceof Set) return { set: [...v] };
    if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
    // (An object's members in the order of their names: the operator's state is put together of two halves.)
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    return v;
  });

/** One word of a shard as a line of text. Of `metrics` only what is no clock's and no heap's is kept. */
function lineOf(m: FromShard): string {
  if (m.t !== 'metrics') return text(m);
  const x = m.metrics;
  return text({ t: 'metrics', upMs: x.upMs, liveTick: x.liveTick, islands: x.islands, sessions: x.sessions, passes: x.passes, idle: x.idle, frozen: x.frozen, batches: x.batches, restoredInexact: x.restoredInexact, inputs: x.inputs, resyncs: x.resyncs, ground: { awake: x.ground.awake, sites: x.ground.sites, wakes: x.ground.wakes, rests: x.ground.rests, sitesRefused: x.ground.sitesRefused, waiting: x.ground.waiting } });
}

export interface FlightRecord {
  /** Every word the shard said, in order. */
  lines: string[];
  /** One SHA-256 over them. */
  digest: string;
  /** How many of each kind. */
  counts: Record<string, number>;
  /** The messages each session was sent, as text, in order. */
  sessions: Record<string, string[]>;
}

export function recordOf(rigs: readonly Rig[]): FlightRecord {
  const lines: string[] = [];
  const counts: Record<string, number> = {};
  const sessions: Record<string, string[]> = {};
  for (const [i, r] of rigs.entries()) {
    for (const m of r.said) {
      lines.push(lineOf(m));
      counts[m.t] = (counts[m.t] ?? 0) + 1;
    }
    for (const [n, list] of r.messages) sessions[`${i}/${n}`] = list.map((m: ServerMessage) => text(m));
  }
  const hash = createHash('sha256');
  for (const l of lines) hash.update(l).update('\n');
  return { lines, digest: hash.digest('hex'), counts, sessions };
}

/** The first line two records differ at, with both; null when they are the same. */
export function firstDifference(a: FlightRecord, b: FlightRecord): { at: number; a: string | null; b: string | null } | null {
  for (let i = 0; i < Math.max(a.lines.length, b.lines.length); i++) if (a.lines[i] !== b.lines[i]) return { at: i, a: a.lines[i]?.slice(0, 600) ?? null, b: b.lines[i]?.slice(0, 600) ?? null };
  return null;
}

const answerOf = (r: Rig, id: number): unknown => (r.said.find((m) => m.t === 'answer' && m.id === id) as Extract<FromShard, { t: 'answer' }> | undefined)?.data;

/**
 * The log, flown on `a`; returns the rigs it was flown on (the second is the shard made from the store after the
 * drain) and the island lines at the drain and after the restore.
 */
export async function flyLog(a: Rig): Promise<{ rigs: Rig[]; frozen: Extract<FromShard, { t: 'frozen' }>; ready: Extract<FromShard, { t: 'ready' }> }> {
  const defs = await loadLibrary();
  const bodyId = defs.sites[SITE]!.bodyId;
  const orbit = (nu: number, alt: number): Extract<Seed, { form: 'vehicles' }>['orbit'] => ({ bodyId, periapsisAltitude: alt, apoapsisAltitude: alt, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: nu });
  // ONE PASS AT A TIME, AND BETWEEN TWO PASSES EVERYTHING THE SHARD AWAITS HAS SETTLED (a turn of this thread's
  // event loop): ground that a request waits for comes in between two passes, and WHICH pass carries the request
  // out must not depend on how many turns the caller happens to give it.
  const pass = async (r: Rig): Promise<void> => {
    await r.run(1 / 30 - 0.001);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const run = async (r: Rig, seconds: number): Promise<void> => {
    for (let n = Math.round(seconds * 30); n > 0; n--) await pass(r);
  };
  // (Each launch is booked before its seat and seated by the directory's effect in its session's frames - request
  // universe-directory-45 way (a): `Rig.seat` reads it.)
  const seatsOf = (r: Rig): string[] => [1, 2].map((n) => (r.seat(n, 1)?.result as { vesselId?: string } | undefined)?.vesselId ?? '');

  // Two pilots, each on a pad of the site.
  for (const [n, pad, vehicle] of [[1, 'lc-1', 'meridian-lunar'], [2, 'lc-2', 'meridian-lunar']] as const) {
    a.tell({ t: 'open', session: n, accountId: `acc-${n}`, callsign: `PILOT${n}`, token: `tok-${n}`, resume: false });
    await run(a, 0.2);
    a.client(n, { type: 'subscribe', change: { padSites: [SITE] } }, { type: 'spawn', reqId: 1, request: { vehicleId: vehicle, site: SITE, pad, slot: { kind: 'live' }, name: `Log ${n}` } });
    await run(a, 0.5);
  }
  const [first, second] = seatsOf(a) as [string, string];
  a.client(2, { type: 'names', vessels: [first, second], accounts: ['acc-1', 'acc-2'] }, { type: 'target', ref: { kind: 'vessel', id: first } });
  await run(a, 1);

  // The first pilot lifts off: a lever sample every pass, stamped `LEAD` ticks ahead; the second pilot's seat
  // changes hands meanwhile, and the public documents are asked.
  const t0 = await a.liveTick();
  let seq = 0;
  let asked = 100;
  const lever = (k: number): ClientMessage => ({ type: 'input', samples: [{ seq: ++seq, applyTick: t0 + LEAD + 4 * k, sasHold: null, throttle: 255, pitch: -(k % 4), yaw: k % 7 === 0 ? 2 : 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
  a.client(1, lever(0), { type: 'command', cmdId: 7, tick: t0 + LEAD, command: { kind: 'sas', on: true } }, { type: 'command', cmdId: 8, tick: t0 + LEAD, command: { kind: 'stage' } });
  // (The second pilot's session: 2, then 3 once its socket was lost and it resumed; null while it has none.)
  let other: number | null = 2;
  for (let k = 1; k <= 240; k++) {
    await pass(a);
    a.client(1, lever(k));
    // (Every island's tick and hash, three times a second: the flight itself is in the record, not only what was said of it.)
    if (k % 10 === 5) a.tell({ t: 'ask', id: ++asked, what: 'islands' });
    // The second pilot lifts off too (two islands under thrust, each in the other's near tier), a sample every third pass.
    if (k === 20) a.client(2, { type: 'input', samples: [{ seq: 1, applyTick: t0 + LEAD + 4 * k, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 20, tick: t0 + LEAD + 4 * k, command: { kind: 'stage' } });
    if (k > 20 && k % 3 === 0 && other !== null) a.client(other, { type: 'input', samples: [{ seq: k, applyTick: t0 + LEAD + 4 * k, sasHold: null, throttle: 255, pitch: (k % 5) - 2, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    if (k === 40) a.tell({ t: 'ask', id: ++asked, what: 'live' }, { t: 'ask', id: ++asked, what: 'census', soi: bodyId, since: null }, { t: 'ask', id: ++asked, what: 'census', soi: bodyId, since: 1 });
    if (k === 70) a.client(2, { type: 'time', cmdId: 70, tick: t0 + LEAD + 4 * k, request: { kind: 'setRate', warpIndex: 1 } }, { type: 'command', cmdId: 71, tick: t0 + LEAD + 4 * k, command: { kind: 'velocityReference', reference: 'orbit' } });
    if (k === 90) {
      const enter = a.messages.get(1)!.filter((m): m is Extract<ServerMessage, { type: 'islandEnter' }> => m.type === 'islandEnter').at(-1)!;
      a.client(1, { type: 'resync', island: enter.island, epoch: enter.epoch, tick: enter.tick, reason: 'checksum' }, { type: 'resync', island: enter.island + 7, epoch: enter.epoch, tick: enter.tick, reason: 'bound' });
    }
    if (k === 110) {
      a.tell({ t: 'lost', session: 2, over: false });
      other = null;
    }
    if (k === 130) {
      a.tell({ t: 'open', session: 3, accountId: 'acc-2', callsign: 'PILOT2', token: 'tok-2', resume: true });
      other = 3;
    }
    // (It leaves its seat in the air and takes it again.)
    if (k === 152) a.client(3, { type: 'detach', reqId: 152 });
    if (k === 160) a.client(3, { type: 'attach', reqId: 160, vesselId: second, clockId: null });
    if (k === 150) a.tell({ t: 'ask', id: ++asked, what: 'status' }, { t: 'ask', id: ++asked, what: 'state' }, { t: 'ask', id: ++asked, what: 'islands' });
    if (k === 170) a.tell({ t: 'seed', id: ++asked, seeds: [{ form: 'row', kind: 'debris', crafts: [{ vehicleId: 'solstice-kestrel', ownerId: 'acc-2', command: false, name: 'Piece' }], massKg: 800, radius: 2, at: { orbit: orbit(10, 500_000) } }, { form: 'vehicles', orbit: orbit(60, 400_000), crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-2', name: 'Parked' }] }] });
    if (k === 200) a.client(3, { type: 'command', cmdId: 200, tick: t0 + LEAD + 4 * k, command: { kind: 'abandon', craftId: 'no-such-craft', scrap: false } }, { type: 'spawnCancel', reqId: 1 });
    if (k === 210) a.tell({ t: 'freeze', reason: 'recovering' });
    if (k === 220) a.tell({ t: 'thaw' });
  }
  await run(a, 0.5);
  a.tell({ t: 'ask', id: ++asked, what: 'state' });
  await pass(a);

  // The drain, and a shard made from what the store held twenty seconds later.
  a.tell({ t: 'freeze', reason: 'drain' });
  await run(a, 0.2);
  const frozen = a.last('frozen')!;
  const b = await a.restart(20);
  const ready = b.last('ready')!;
  b.tell({ t: 'open', session: 11, accountId: 'acc-1', callsign: 'PILOT1', token: 'tok-1', resume: true }, { t: 'open', session: 12, accountId: 'acc-2', callsign: 'PILOT2', token: 'tok-2', resume: true });
  await run(b, 0.3);
  // (The live clock is held for the resume window: the restored islands stand at the drain's tick until it ends,
  // then go on from it with their pilots. The levers are stamped ahead of the island.)
  await b.jump(31);
  await run(b, 0.2);
  const t1 = Math.max(...(await b.islands()).map((i) => i.tick));
  for (let k = 0; k < 60; k++) {
    b.client(11, { type: 'input', samples: [{ seq: ++seq, applyTick: t1 + LEAD + 4 * k, sasHold: null, throttle: 255, pitch: k % 3, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    if (k % 10 === 5) b.tell({ t: 'ask', id: ++asked, what: 'islands' });
    await pass(b);
  }
  b.tell({ t: 'ask', id: ++asked, what: 'state' }, { t: 'ask', id: ++asked, what: 'live' });
  await run(b, 0.2);
  if (answerOf(b, asked) === undefined) throw new Error('the flight log: the restored shard did not answer its last question');
  return { rigs: [a, b], frozen, ready };
}
