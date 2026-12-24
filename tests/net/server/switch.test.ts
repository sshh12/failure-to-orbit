/**
 * THE OPERATOR SWITCH OFF, AS ON PRODUCTION (brief `server-persistence`, acceptance): bulk provisioning, the fault
 * commands and a lifted admission cap are refused, each with the operator's token given; the process stands.
 * And the admission cap that is in force refuses the session beyond it with `full`.
 *
 * RUN (the stack's launcher sets the switch on; this run turns it off and makes the cap two):
 *   STACK_NAME=fto-server-persistence NET=1 STACK_GAME_OPERATOR_SWITCH=off STACK_GAME_ADMISSION_CAP=2 npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/switch.test.ts
 */
import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import type { StatusDocument } from '@/core/contracts/net';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { ops } from './script';
import { endpoints, servedCommit, sleep, stackState, until } from './stack';

describe('the operator switch off: combined shape, host stack', () => {
  it('bulk provisioning, the fault command and a lifted admission cap are refused; the cap in force refuses the third session with `full`', async () => {
    servedCommit();
    const api = endpoints().api[0]!;
    const headers = { 'content-type': 'application/json', 'x-ops-token': stackState().control!.token };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = (await ops()) as unknown as { instance: string; admission: { cap: number | null; operatorSwitch: boolean } };
    expect(first.admission, 'start the stack with STACK_GAME_OPERATOR_SWITCH=off STACK_GAME_ADMISSION_CAP=2').toMatchObject({ cap: 2, refusedFull: 0, operatorSwitch: false });

    // THE OPERATOR'S DOOR (review 1, finding 11): a wrong token, a token in the query and a bearer are answered as a
    // path that is not there, AND COUNTED; the right one is let in.
    const doorBefore = ((await ops()) as unknown as { operatorDoor: { refused: number } }).operatorDoor.refused;
    for (const wrong of [{ 'x-ops-token': 'x'.repeat(32) }, { 'x-ops-token': stackState().control!.token.slice(0, -1) }, { authorization: `Bearer ${stackState().control!.token}` }, {} as Record<string, string>]) {
      const r = await fetch(`${api}/ops.json`, { headers: wrong });
      expect(r.status).toBe(404);
      expect((await r.arrayBuffer()).byteLength).toBe(0);
    }
    expect((await fetch(`${api}/ops.json?token=${stackState().control!.token}`)).status).toBe(404);
    expect(((await ops()) as unknown as { operatorDoor: { refused: number } }).operatorDoor.refused).toBe(doorBefore + 5);

    const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const publicKey = Buffer.from(await webcrypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
    const bulk = await fetch(`${api}/ops/accounts`, { method: 'POST', headers, body: JSON.stringify({ accounts: [{ callsign: `bulk${Date.now() % 100000}`, publicKey }] }) });
    expect(bulk.status).toBe(403);
    expect(await bulk.json()).toEqual({ error: 'the operator switch is off' });
    const lift = await fetch(`${api}/ops/admission`, { method: 'POST', headers, body: JSON.stringify({ cap: null }) });
    expect(lift.status).toBe(403);
    const raise = await fetch(`${api}/ops/admission`, { method: 'POST', headers, body: JSON.stringify({ cap: 500 }) });
    expect(raise.status).toBe(403);
    const fault = await fetch(`${api}/ops/fault/exit`, { method: 'POST', headers });
    expect(fault.status).toBe(403);
    await sleep(500);
    const after = (await ops()) as unknown as { instance: string; state: string; admission: { cap: number | null } };
    expect(after).toMatchObject({ instance: first.instance, state: 'active', admission: { cap: 2 } });

    // THE PACK LIST AT THE API (builder 8): `<api>/packs.json` is the entry's list (on the stack: the bucket stand-in
    // and the slice mirror over data/packs), as a page of another origin reads it; the planning route says that
    // this server has no handler.
    const packs = await fetch(`${api}/packs.json`);
    expect(packs.status).toBe(200);
    expect(packs.headers.get('access-control-allow-origin')).toBe('*');
    expect(packs.headers.get('cache-control')).toBe('no-cache');
    const list = (await packs.json()) as { v: number; mirrors: { id: string }[]; sets: Record<string, unknown> };
    expect(list.mirrors.length).toBeGreaterThanOrEqual(1);
    expect(typeof list.sets).toBe('object');
    // (THE PLANNING ROUTE ANSWERS since builder 10's 3d88bdc7, and only a session that is online: without a token
    // 401 and nothing computed. This line said 404, "no planning endpoint", from before the endpoint, and was red
    // from that commit until builder 11 flew this suite again; tests/net/server/plan.test.ts has the endpoint.)
    const plan = await fetch(`${api}/api/plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(plan.status).toBe(401);

    // THE CAP IN FORCE: two sessions stand, the third account is refused `full` and told when to ask again; one of the two reconnects freely.
    const defs = await loadLibrary();
    const health = (await (await fetch(`${api}/healthz`)).json()) as { buildId: string };
    const tag = String(Date.now() % 1_000_000);
    const clients: WireClient[] = [];
    try {
      for (let k = 0; k < 3; k++) clients.push(await WireClient.create(`cap${k}x${tag}`, health.buildId, hashLibrary(defs)));
      for (const c of clients.slice(0, 2)) {
        c.connect();
        await c.untilOnline(15_000);
      }
      clients[2]!.connect();
      await until('the third session refused', () => clients[2]!.refusal !== null, 15_000, 50);
      // THE ADMISSION QUEUE (server/gate/admission.ts): the refusal says where the account stands and when to ask again.
      expect(clients[2]!.refusal).toEqual({ reason: 'full', retryAfterMs: 5000 });
      expect(clients[2]!.session.admissionQueue).toEqual({ position: 1, etaSeconds: 300 });
      expect(clients[2]!.session.linkState()).toMatchObject({ state: 'queued', queuePosition: 1, queueEtaSeconds: 300 });
      expect(clients[2]!.online).toBe(false);
      const status = (await (await fetch(`${endpoints().pub[0]}/status.json`)).json()) as StatusDocument;
      expect(status).toMatchObject({ state: 'open', online: 2, softCap: 2 });
      const live = (await (await fetch(`${endpoints().pub[0]}/live.json`)).json()) as { lobbies: { status: string }[] };
      expect(live.lobbies[0]!.status).toBe('queued');
      expect(((await ops()) as unknown as { admission: { refusedFull: number } }).admission.refusedFull).toBeGreaterThanOrEqual(1);
      // A PLACE FREES, AND IT IS THE HEAD'S: a fourth account that asks then is refused (the free place is held for
      // the third, or the third has taken it already), the third is in at its next ask, and the fourth is the head
      // then. (That a newcomer is refused UNDER the cap while somebody waits is the unit suite's case: here the
      // third's next ask and the fourth's first race.)
      clients[0]!.stop();
      const fourth = await WireClient.create(`cap3x${tag}`, health.buildId, hashLibrary(defs));
      clients.push(fourth);
      fourth.connect();
      await until('the fourth session refused', () => fourth.refusal !== null, 15_000, 20);
      expect(fourth.refusal).toEqual({ reason: 'full', retryAfterMs: 5000 });
      expect(fourth.online).toBe(false);
      await clients[2]!.untilOnline(12_000);
      await until('the fourth told that it is the head', () => fourth.session.admissionQueue?.position === 1 && fourth.refusal !== null, 12_000, 50);
      const queue = ((await ops()) as unknown as { admission: { queue: { waiting: number; admittedFromQueue: number; heldForTheQueue: number; refused: number } } }).admission.queue;
      expect(queue.admittedFromQueue).toBe(1);
      expect(queue.waiting).toBe(1);

      // SOCKETS WITHOUT A WELCOME ARE BOUNDED (review 1, finding 10: 2,000 idle sockets were all accepted): three
      // hundred sockets opened from this one address that say nothing: sixteen stand (the default per address),
      // the others are refused before their upgrade; the process stands and the two pilots stay online.
      const { default: WebSocket } = await import('ws');
      const gate = endpoints().gate[0]!;
      const idle = await Promise.all(
        Array.from({ length: 300 }, () =>
          new Promise<{ open: boolean; arrived: boolean; ws: InstanceType<typeof WebSocket> }>((resolve) => {
            const ws = new WebSocket(gate);
            ws.once('open', () => resolve({ open: true, arrived: true, ws }));
            ws.once('unexpected-response', () => resolve({ open: false, arrived: true, ws }));
            // (So many at once can fill the machine's own queue before the gateway: those it never saw.)
            ws.once('error', (e: NodeJS.ErrnoException) => resolve({ open: false, arrived: e.code !== 'ECONNREFUSED', ws }));
          }),
        ),
      );
      const stood = idle.filter((s) => s.open).length;
      const arrived = idle.filter((s) => s.arrived).length;
      expect(arrived).toBeGreaterThan(100);
      const sockets = ((await ops()) as unknown as { gateway: { beforeWelcome: number; refusedSocketsOfAddress: number; online: number } }).gateway;
      for (const s of idle) s.ws.terminate();
      expect(stood).toBeLessThanOrEqual(16);
      expect(stood).toBeGreaterThan(0);
      expect(sockets.refusedSocketsOfAddress).toBeGreaterThanOrEqual(arrived - 16);
      expect(sockets.online).toBe(2);

      // THE ADDRESS A LIMIT IS COUNTED ON: no proxy is trusted here, so a forwarding header is the sender's own text.
      // Thirty accounts, each with an `X-Real-IP` of its own, are one address's: twenty at once is its limit, four
      // were made above, so sixteen more are made (one or two beyond, by the refill) and the rest are refused.
      const statuses: number[] = [];
      for (let i = 0; i < 30; i++) {
        const k = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
        const res = await fetch(`${api}/api/account`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': `10.77.0.${i + 1}` }, body: JSON.stringify({ callsign: `hdr${i}x${tag}`.slice(0, 14), publicKey: Buffer.from(await webcrypto.subtle.exportKey('raw', k.publicKey)).toString('base64') }) });
        statuses.push(res.status);
        await res.arrayBuffer();
      }
      const made = statuses.filter((s) => s === 201).length;
      expect(made).toBeGreaterThanOrEqual(16);
      expect(made).toBeLessThanOrEqual(18);
      expect(statuses.filter((s) => s === 429)).toHaveLength(30 - made);
      // Recovery codes likewise: ten an hour from the one address whatever the headers say, and one slow hash for each wrong code.
      const tries = await Promise.all(Array.from({ length: 48 }, (_, i) => fetch(`${api}/api/recover`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': `10.78.0.${i + 1}` }, body: JSON.stringify({ code: 'AAAAA-AAAAA-AAAAA-AAAAA', publicKey }) }).then(async (r) => (await r.arrayBuffer(), r.status))));
      expect(tries.filter((s) => s === 401).length + tries.filter((s) => s === 429).length).toBe(48);
      expect(tries.filter((s) => s === 401).length).toBeLessThanOrEqual(10);
      const door = (await ops()) as unknown as { accounts: { limited: number; recoverFailed: number; slowHashes: { run: number; waited: number; refused: number } } };
      expect(door.accounts.limited).toBeGreaterThanOrEqual(48);
      // (One hash a wrong code: never two for a guess.)
      expect(door.accounts.slowHashes.run).toBeLessThanOrEqual(10);
    } finally {
      for (const c of clients) c.stop();
    }
  }, 180_000);
});
