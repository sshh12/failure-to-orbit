/**
 * What is where, as anybody may know it: the public documents of a server, put into words. It flies nothing and needs no
 * account, so it is the witness of what the players of a mission say they did.
 *
 *   npx tsx bots/observe.ts <address of the page> [--bodies=earth,moon | --bodies=all] [--json] [--names]
 *
 * --names  the documents name nobody (ids only): with an account of its own, kept in out/bots/observer, it goes online,
 *          asks the server for the names of ships and owners, and lists the pilots who are online
 */
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { homeTerrainBodies } from '@/app/homeHeights';
import { DeviceIdentity, httpIdentityApi } from '@/client/identity';
import { isVessel, patchAt } from '@/client/link/census';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type CensusEntry, type LiveDocument, type RosterEntry, type StatusDocument } from '@/core/contracts/net';
import type { CensusSnapshotDocument } from '@/core/contracts/wire';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { placeText } from '@/core/pilots';
import { ClientDriver, ClientSession, connectWebSocket, decodeDocument, RealScheduler } from '@/net';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { fixedToInertial, latLonAltAt } from '@/sim/frames/bodyFrames';
import { conicStateAtTime } from '@/sim/orbit/kepler';
import { fileIdentity } from './identity';
import { gameServer, type GameServer } from './world';

/** The public documents, wherever they come from. */
export interface PublicDocuments {
  live(): Promise<Pick<LiveDocument, 'pads'>>;
  census(bodyId: string): Promise<Pick<CensusSnapshotDocument, 'tick' | 'entries'>>;
}

export interface Sighting {
  vesselId: string;
  kind: CensusEntry['kind'];
  vehicleId: string;
  craftIds: string[];
  ownerIds: (string | null)[];
  bodyId: string;
  /** Somebody flies it now. */
  attended: boolean;
  /** Seconds since the last place the server states of it: it was there then; 0 while its path is known. */
  age: number;
  /** Where it is at the document's tick: over the ground of the body, rad and m; null where the server has not worked out its path that far. */
  at: { latitude: number; longitude: number; altitude: number } | null;
  /** Its place and velocity about the body, m and m/s; null as above, and for what stands on the ground. */
  state: { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } | null;
  /** Lowest and highest point of its path above the body's reference radius, m, and its tilt to the equator, rad; null on the ground. Infinite height: it leaves. */
  orbit: { low: number; high: number; inclination: number } | null;
}

export function sighted(defs: DefLibrary, e: CensusEntry, tick: number): Sighting {
  const seen = { vesselId: e.vesselId, kind: e.kind, vehicleId: e.vehicleId, craftIds: e.craftIds, ownerIds: e.ownerIds, bodyId: e.bodyId, attended: e.clockId !== null, age: 0 };
  if (e.landed) return { ...seen, bodyId: e.landed.bodyId, at: { latitude: e.landed.latitude, longitude: e.landed.longitude, altitude: e.landed.altitude }, state: null, orbit: null };
  // (An attended ship may be a moment ahead of or behind the document.)
  const patch = patchAt(e, tick) ?? patchAt(e, e.headTick) ?? e.patches[0] ?? null;
  if (!patch) return { ...seen, at: null, state: null, orbit: null };
  const at = Math.min(Math.max(tick, patch.fromTick), patch.toTick);
  const ut = at / TICKS_PER_SECOND;
  const { r, v } = conicStateAtTime(patch.conic, ut);
  const { mu, radius } = defs.bodies[patch.bodyId]!;
  const system = createBodySystem(defs);
  const h = v3.cross(r, v);
  const pole = fixedToInertial(system.orientation(patch.bodyId, ut), { x: 0, y: 0, z: 1 });
  const p = v3.lenSq(h) / mu;
  const eccentricity = Math.sqrt(Math.max(0, 1 + (v3.lenSq(v) - (2 * mu) / v3.len(r)) * (p / mu)));
  return {
    ...seen,
    bodyId: patch.bodyId,
    age: Math.max(0, tick - at) / TICKS_PER_SECOND,
    at: latLonAltAt(system, patch.bodyId, ut, r),
    state: { r, v },
    orbit: { low: p / (1 + eccentricity) - radius, high: eccentricity < 1 ? p / (1 - eccentricity) - radius : Infinity, inclination: Math.acos(Math.max(-1, Math.min(1, v3.dot(h, pole) / v3.len(h)))) },
  };
}

export async function look(defs: DefLibrary, documents: PublicDocuments, bodies: readonly string[]): Promise<Sighting[]> {
  const out: Sighting[] = [];
  for (const id of bodies) {
    const { tick, entries } = await documents.census(id);
    out.push(...entries.filter(isVessel).map((e) => sighted(defs, e, tick)));
  }
  return out;
}

export function documentsOf(server: GameServer): PublicDocuments {
  const get = async (route: string) => {
    const out = await server.endpoints.request('pub', route);
    if (!out.ok || out.response.status !== 200) throw new Error(`${server.base}: ${route} answered ${out.ok ? out.response.status : (out.status ?? 'nothing')}`);
    return out.response;
  };
  return {
    live: async () => (await (await get('/live.json')).json()) as LiveDocument,
    async census(bodyId) {
      const doc = decodeDocument(new Uint8Array(await (await get(`/census/${encodeURIComponent(bodyId)}`)).arrayBuffer()));
      if (!doc.ok || doc.document.type !== 'censusSnapshot') throw new Error(`${server.base}: the census of ${bodyId} cannot be read (${doc.ok ? doc.document.type : `${doc.error.code}, ${doc.error.where}`}): this checkout is of another protocol than the server`);
      return doc.document;
    },
  };
}

const ANSWER_MS = 6_000;

export interface Names {
  vessels: Map<string, string>;
  accounts: Map<string, string>;
  online: readonly RosterEntry[];
}

/** Online for a moment, to be told what the documents leave out. */
export async function askNames(server: GameServer, status: StatusDocument, keyFile: string, seen: readonly Sighting[]): Promise<Names> {
  const device = await DeviceIdentity.open({ storage: fileIdentity(keyFile), api: httpIdentityApi(server.endpoints), subtle: webcrypto.subtle as SubtleCrypto });
  const account = async (): Promise<void> => {
    const made = await device.create(`OBSERVER-${100 + Math.floor(Math.random() * 900)}`);
    if (!made.ok) throw new Error(`no account to look with: ${made.reason}`);
  };
  if (device.accountId === null) await account();
  const vessels = new Set(seen.map((s) => s.vesselId));
  const accounts = new Set(seen.flatMap((s) => s.ownerIds.filter((x) => x !== null)));
  const gate = server.endpoints.current!.gate[0]!;
  const names = await ask();
  if (names) return names;
  // (The server does not know the account of last time: its universe was wiped.)
  await device.forget();
  await account();
  const again = await ask();
  if (!again) throw new Error('the server does not know the account it has just made');
  return again;

  /** Null: the server does not know the account. */
  async function ask(): Promise<Names | null> {
    const { accountId, sign } = device.sessionIdentity();
    const names: Names = { vessels: new Map(), accounts: new Map(), online: [] };
    let known = true;
    const session = new ClientSession({ build: status.build, defsHash: status.defsHash, cpuScore: null, accountId, random: Math.random });
    await new Promise<void>((resolve, reject) => {
      let asked = false;
      const driver: ClientDriver = new ClientDriver({
        session,
        scheduler: new RealScheduler(),
        connect: () => connectWebSocket(gate),
        sign: (nonce, serverId, build) => sign(nonce, serverId, build),
        onError: (e) => end(e instanceof Error ? e : new Error(String(e))),
        onLink: () => {
          const { refusal } = session;
          if (!refusal) return;
          known = refusal.reason !== 'auth';
          end(known ? new Error(`the gate refused the observer: ${refusal.text}`) : null);
        },
        onMessage: (m) => {
          if (m.type === 'roster') names.online = m.entries;
          else if (m.type === 'nameInfo') {
            for (const x of m.vessels) names.vessels.set(x.id, x.name);
            for (const x of m.accounts) names.accounts.set(x.id, x.callsign);
          }
          if (!asked && session.phase === 'online') {
            asked = true;
            driver.enter((s) => s.lookupNames([...vessels], [...accounts]));
          }
        },
      });
      // (Who has gone since is left out of the answers: the time is what ends the wait then.)
      const patience = setTimeout(() => end(asked ? null : new Error(`no session within ${ANSWER_MS / 1000} s`)), ANSWER_MS);
      const end = (e: Error | null): void => {
        clearTimeout(patience);
        driver.stop();
        if (e) reject(e);
        else resolve();
      };
      driver.start();
    });
    return known ? names : null;
  }
}

const km = (m: number): string => (Number.isFinite(m) ? `${(m / 1000).toFixed(1)} km` : 'away');
const deg = (rad: number): string => (rad / DEG).toFixed(2);

export function sightingText(defs: DefLibrary, s: Sighting, names: Names | null): string {
  const owners = s.ownerIds.map((id) => (id === null ? 'nobody' : (names?.accounts.get(id) ?? id)));
  const name = names?.vessels.get(s.vesselId);
  const body = defs.bodies[s.bodyId]?.name ?? s.bodyId;
  const where = s.at ? `at ${deg(s.at.latitude)}, ${deg(s.at.longitude)}, ${s.orbit ? `${km(s.at.altitude)} up` : `on the ground, ${s.at.altitude.toFixed(0)} m`}` : 'place not worked out';
  const path = s.orbit ? `; path ${km(s.orbit.low)} by ${km(s.orbit.high)}, tilt ${deg(s.orbit.inclination)}` : '';
  return `${s.kind.padEnd(8)} ${s.vesselId}${name ? ` "${name}"` : ''} (${s.vehicleId}) at ${body}: ${where}${path}; ${s.age > 5 ? `last seen ${s.age.toFixed(0)} s ago; ` : ''}${s.attended ? 'attended' : 'nobody aboard'}; ${s.craftIds.map((c, i) => `${c} of ${owners[i] ?? 'nobody'}`).join(' + ')}`;
}

async function main(argv: readonly string[]): Promise<void> {
  const address = argv.find((a) => !a.startsWith('--'));
  if (!address) throw new Error('usage: npx tsx bots/observe.ts <address of the page> [--bodies=<ids>|all] [--json] [--names]');
  const root = path.resolve('out', 'bots');
  const server = gameServer(address, path.join(root, 'cache'));
  const status = await server.status();
  const defs = await server.definitions();
  const wanted = argv.find((a) => a.startsWith('--bodies='))?.slice('--bodies='.length);
  const bodies = wanted === 'all' ? Object.keys(defs.bodies) : (wanted?.split(',') ?? homeTerrainBodies(defs));
  for (const id of bodies) if (!defs.bodies[id]) throw new Error(`the server knows no body "${id}": ${Object.keys(defs.bodies).join(', ')}`);
  const seen = await look(defs, documentsOf(server), bodies);
  const names = argv.includes('--names') ? await askNames(server, status, path.join(root, 'observer', `${new URL(server.base).host.replace(/\W/g, '_')}.json`), seen) : null;
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ tick: status.liveTick, online: names?.online ?? status.online, sightings: seen, ...(names ? { names: { vessels: Object.fromEntries(names.vessels), accounts: Object.fromEntries(names.accounts) } } : {}) }, null, 1));
    return;
  }
  console.log(`${server.base}: ${status.state}, tick ${status.liveTick}, ${status.online} online; ${seen.length} objects at ${bodies.map((b) => defs.bodies[b]!.name).join(', ')}`);
  for (const s of seen) console.log(sightingText(defs, s, names));
  for (const p of names?.online ?? []) console.log(`online   ${p.callsign}: ${placeText(p, defs)}${p.shipName ? `, in "${p.shipName}"` : ''}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (e: unknown) => {
      console.error((e as Error).message);
      process.exit(1);
    },
  );
