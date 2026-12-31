/**
 * A BUSY SERVER, on the local stack with a limit for its passes that a single pilot reaches: whoever comes is told that it is busy
 * and waits in line, the menu's document and the operator's page say the same, and whoever is in plays on.
 *
 *   npm run test:net -- part=busy
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { LiveDocument } from '@/core/contracts/net';
import { hashLibrary } from '@/core/defs/hash';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { ops, SCENARIO } from './script';
import { endpoints, servedCommit, stackState, until } from './stack';

const shut = async (): Promise<string | null> => ((await ops()) as unknown as { admission: { shut: string | null } }).admission.shut;

let defs: DefLibrary;
const pilots: WireClient[] = [];
async function comes(callsign: string): Promise<WireClient> {
  const { buildId } = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
  const c = await WireClient.create(callsign, buildId, hashLibrary(defs));
  pilots.push(c);
  c.connect();
  return c;
}

beforeAll(async () => {
  servedCommit();
  defs = await loadLibrary();
  await until('the game to play', async () => (await ops()).state === 'active', 90_000, 200);
}, 120_000);
afterAll(() => pilots.forEach((c) => c.stop()));

it('lets nobody new in and says so, while whoever is in may launch; the first in line gets the place of who leaves', async () => {
  const ann = await comes('WAS-HERE');
  await ann.untilOnline(15_000);
  await until('the door to shut', async () => (await shut()) !== null, 60_000, 200);

  const bob = await comes('COMES');
  await until('the second pilot to be refused', () => bob.session.refusal !== null, 15_000, 50);
  expect(bob.session.refusal).toMatchObject({ reason: 'full', text: 'The server is busy and lets nobody new in for the moment: you are number 1 in the queue.' });
  const live = (await (await fetch(`${endpoints().pub[0]}/live.json`)).json()) as LiveDocument;
  expect(live.lobbies[0]).toMatchObject({ status: 'queued', online: 1, softCap: 60 });
  const page = await (await fetch(`${endpoints().api[0]}/ops`, { headers: { 'x-ops-token': stackState().control!.token } })).text();
  expect(page).toContain('WHO IS IN: 1 of at most 60, 0 look on, 1 wait');
  expect(page).toMatch(/NOBODY NEW IS LET IN \(ALARM\): one pass in twenty takes/);

  const { vehicle, site, pad } = defs.scenarios[SCENARIO]!;
  expect(await ann.spawn({ vehicleId: vehicle, site: site!, pad: pad!, slot: { kind: 'live' }, name: 'Plays on' })).toMatchObject({ ok: true });
  ann.stop();
  await bob.untilOnline(20_000);
}, 180_000);
