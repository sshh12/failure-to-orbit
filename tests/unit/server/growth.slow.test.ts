/** A server that runs for weeks: a flight that is over leaves its vessels' ids behind and nothing else, in the store or in memory. */
import { expect, it } from 'vitest';
import type { ClientMessage } from '@/core/contracts/net';
import { makeRig } from './rig';

/** The size of every map, set and list reachable from `root`, summed by where it is. */
function sizes(root: object): Map<string, number> {
  const out = new Map<string, number>();
  const seen = new Set<unknown>();
  const open: [unknown, string][] = [[root, '']];
  while (open.length > 0) {
    const [o, at] = open.pop()!;
    if (typeof o !== 'object' || o === null || ArrayBuffer.isView(o) || seen.has(o)) continue;
    seen.add(o);
    const values = o instanceof Map || o instanceof Set || Array.isArray(o) ? [...o.values()] : null;
    if (values) out.set(at, (out.get(at) ?? 0) + values.length);
    if (o instanceof Map && at.endsWith('.written')) for (const [table, rows] of o) open.push([rows, `${at}/${table}`]);
    for (const v of values ?? []) open.push([v, `${at}[]`]);
    if (!values && at.length < 160) for (const [k, v] of Object.entries(o)) open.push([v, `${at}.${k}`]);
  }
  return out;
}

it('flights that are over leave no row and no object behind', { timeout: 120_000 }, async () => {
  // (Debris is swept after minutes under these rules.)
  const a = await makeRig(null, { rules: 'staging' });
  let session = 0;
  const say = (...messages: ClientMessage[]): void => a.client(session, ...messages);
  /** Up, the stages dropped, and the pilot leaves; ten minutes later nothing of it is left. */
  const flight = async (): Promise<void> => {
    const pilot = ++session % 2;
    a.tell({ t: 'open', session, accountId: `acc-${pilot}`, callsign: `P${pilot}`, token: `tok-${session}`, resume: false });
    await a.run(0.2);
    say({ type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Kite' } });
    await a.run(1);
    const tick = (await a.liveTick()) + 12;
    say({ type: 'input', samples: [{ seq: 1, applyTick: tick, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 1, tick, command: { kind: 'stage' } });
    await a.run(4);
    say({ type: 'command', cmdId: 2, tick: (await a.liveTick()) + 12, command: { kind: 'stage' } });
    await a.run(2);
    a.tell({ t: 'lost', session, over: false });
    await a.run(20);
    for (let minute = 0; minute < 10; minute++) await a.jump(60);
  };
  const kept: { memory: Map<string, number>; rows: Record<string, number>; removed: number }[] = [];
  for (let round = 0; round < 3; round++) {
    for (let k = 0; k < 4; k++) await flight();
    const s = a.stored;
    kept.push({ memory: sizes(a.core), rows: { vessels: s.vessels.size, dyn: s.dyn.size, worldlines: s.worldlines.size, islands: s.islands.size, ...Object.fromEntries([...s.rows].map(([table, rows]) => [table, rows.size])) }, removed: s.removed.size });
  }
  const [first, second, third] = kept as [(typeof kept)[0], (typeof kept)[0], (typeof kept)[0]];
  expect(third.removed, 'flights were flown').toBeGreaterThan(first.removed + 8);
  expect(third.rows).toEqual(first.rows);
  const grows = [...third.memory].filter(([at, n]) => n > second.memory.get(at)! && second.memory.get(at)! > (first.memory.get(at) ?? 0)).map(([at]) => at);
  // The ids that were given (never given again), their numbers on the wire, the ticker's newest lines (a fixed number once
  // it is full), and the test's own ground, which counts what it is asked.
  expect(grows.filter((at) => !/\.goneIds$|\.table\.map$|\.dir\.ticker|\.terrain\.requests$/.test(at))).toEqual([]);
});
