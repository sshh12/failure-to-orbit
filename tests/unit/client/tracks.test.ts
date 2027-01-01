/** Somebody else's jet, crate and jeep on somebody else's carrier, seen from the pier: what a page makes of the samples it gets. */
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { FrameRef, FrameState, Motion } from '@/core/contracts/frames';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND } from '@/core/contracts/net';
import type { NearMessage, NearSample, NearSetMessage } from '@/core/contracts/wire';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { ClientCensus, DrawnFrames, Documents, FrameTable, NearSet } from '@/client/net';
import { NEAR_ACC_MAX, NEAR_FINE, NEAR_TURN_MAX, toAttitude15, toByte, type Attitude15 } from '@/net';
import { DelayLine } from '@/net/injector/model';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { BodyFrames, TerrainPolicy } from '@/sim/island';
import { makeOrbit, propagate } from '@/sim/orbit';
import { channelDeclsOf, channelsOf } from '@/sim/modules/registry';
import { piecesAt, sayPieces } from '@/sim/modules/told';
import { makersFor } from '@/sim/settlement/makers';
import { revisionOf, seenOf } from '@/sim/settlement/structure';
import { assembleVessel } from '@/sim/vessel';
import { documentParts } from '@/universe/documentsOut';
import { placed, within } from '@/client/net/tracks';
import { flatTerrain, loadLibrary } from '../session/fixtures';

const T0 = 1_000_000 * TICKS_PER_SECOND;
const DT = 1 / TICKS_PER_SECOND;
const { limits } = DEFAULT_UNIVERSE_RULES;
const DECK: FrameRef = { kind: 'part', craft: 'carrier', part: 'hull' };
/** Of the deck over the hull's origin, m. */
const TOP = 12;

const still = (p: Vec3, q: Quat = quat.identity()): Motion => ({ p, q, v: v3.zero(), w: v3.zero() });
const asFrame = (m: Motion): FrameState => ({ o: m.p, r: m.q, v: m.v, w: m.w });

/** What truly happens, 120 times a second: everything in the axes of the body that do not turn. */
interface Truth {
  deck: Motion[];
  /** The jet, and whether the deck carries it. */
  jet: { m: Motion; on: boolean; felt: Vec3 }[];
  jeep: Motion[];
  crate: Motion;
}

function scene(frames: BodyFrames, places: DrawnFrames, body: string, seconds: number): Truth {
  const { radius, mu } = frames.info(body);
  const g = mu / (radius * radius);
  // A place on the body: x along the way the carrier sails, z up.
  const up = v3.normalize({ x: 0.4, y: 0.7, z: 0.35 });
  const ahead = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, up));
  const level = quat.fromBasis(ahead, v3.cross(up, ahead), up);
  const deckOnBody = (t: number): Motion => {
    const pose = (s: number): { p: Vec3; q: Quat } => ({
      p: v3.add(v3.scale(up, radius), quat.rotate(level, { x: 14 * s, y: 0, z: 1.1 * Math.sin(0.62 * s) })),
      q: quat.mul(level, quat.mul(quat.fromAxisAngle({ x: 1, y: 0, z: 0 }, 0.05 * Math.sin(0.55 * s)), quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, 0.02 * Math.sin(0.8 * s + 1)))),
    });
    const e = 1e-3;
    const [a, b, c] = [pose(t - e), pose(t), pose(t + e)];
    return { ...b, v: v3.scale(v3.sub(c.p, a.p), 1 / (2 * e)), w: v3.scale(quat.toRotVec(quat.mul(quat.conj(a.q), c.q)), 1 / (2 * e)) };
  };
  const out: Truth = { deck: [], jet: [], jeep: [], crate: still({ x: -40, y: 12, z: TOP }, quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, 0.7)) };
  // The jet comes from behind on a straight way down, is caught by a wire, rolls to a stop, and is shot off again.
  let jet: Motion | null = null;
  let on = false;
  let landed = 0;
  for (let k = 0; k <= seconds / DT; k++) {
    const t = k * DT;
    const deck = placed(places.bodyAt(body, T0 + k), deckOnBody(t));
    out.deck.push(deck);
    const F = asFrame(deck);
    out.jeep.push(placed(F, { p: { x: 60 + 12 * Math.cos(0.5 * t), y: 12 * Math.sin(0.5 * t), z: TOP }, q: quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, 0.5 * t + Math.PI / 2), v: { x: -6 * Math.sin(0.5 * t), y: 6 * Math.cos(0.5 * t), z: 0 }, w: { x: 0, y: 0, z: 0.5 } }));
    if (jet === null) jet = placed(F, { ...still({ x: -900, y: 1, z: TOP + 2 + 45 }, quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, -0.05)), v: { x: 65, y: 0, z: -3.3 } });
    const l = within(F, jet);
    const gear = l.p.z - (TOP + 2);
    if (!on && gear <= 0 && landed === 0) [on, landed] = [true, t];
    // What it feels: in the air its wings carry it; on the deck its legs, the wire and at last the catapult.
    const since = t - landed;
    const upright = v3.normalize(jet.p);
    let felt: Vec3 = v3.scale(upright, g);
    if (on) {
      const legs = Math.max(0, -40 * gear - 9 * l.v.z);
      const shot = since > 8;
      const along = shot ? 32 * Math.min(1, (since - 8) / 0.3) : l.v.x > 0.02 ? -Math.min(26, 90 * since, 4 * l.v.x) : 0;
      felt = v3.add(felt, quat.rotate(F.r, { x: along, y: 0, z: legs }));
      if (l.p.x > 100) on = false;
    } else if (landed > 0) felt = v3.scale(upright, g + 4);
    out.jet.push({ m: jet, on, felt });
    const a = v3.addScaled(felt, jet.p, -mu / v3.len(jet.p) ** 3);
    const v = v3.addScaled(jet.v, a, DT);
    // (On the deck it turns with the deck.)
    const q: Quat = on ? quat.mul(quat.mul(deck.q, quat.conj((out.deck[k - 1] ?? deck).q)), jet.q) : jet.q;
    jet = { p: v3.addScaled(v3.addScaled(jet.p, jet.v, DT), a, (DT * DT) / 2), v, q: quat.normalize(q), w: on ? quat.rotateInv(q, quat.rotate(deck.q, deck.w)) : v3.zero() };
  }
  return out;
}

const grid: Attitude15 = { attLargest: 0, qa: 0, qb: 0, qc: 0 };
const attitude = (q: Quat): Attitude15 => (toAttitude15(q, grid), { ...grid });
const mm = (x: number): number => Math.round(x * 1000) + 0;
const supported = (id: string, frame: number, m: Motion): NearSample => {
  const turn = (x: number): number => toByte(x, NEAR_TURN_MAX) + 0;
  return { id, arc: null, supported: { frame, px: mm(m.p.x), py: mm(m.p.y), pz: mm(m.p.z), vx: Math.round(m.v.x * 100), vy: Math.round(m.v.y * 100), vz: Math.round(m.v.z * 100), ...attitude(m.q), tx: turn(m.w.x), ty: turn(m.w.y), tz: turn(m.w.z), ax: 0, ay: 0, az: 0 }, flameout: false, piloted: true, channels: null };
};

/** One frame of one thing: how far it is drawn from where it was at the moment it shows, by the deck and by the pier. */
interface Drawn {
  t: number;
  at: number;
  deck: Vec3;
  pier: Vec3;
  on: boolean;
}
interface Seen {
  errors: Map<string, Drawn[]>;
  behind: { t: number; jet: number }[];
}

/** A page that is told things, and the clock both ends go by. */
async function pageOf() {
  const defs = await loadLibrary();
  const terrain = flatTerrain(defs);
  const frames = new BodyFrames(createBodySystem(defs), terrain, {}, DEFAULT_UNIVERSE_RULES.expiry.lostDistance);
  const table = new FrameTable();
  const clock = { now: 0 };
  const serverTick = (): number => T0 + clock.now * 0.12;
  const documents: Documents = new Documents({ arrived: (_kind, id) => near.arrived(id), want: () => undefined, now: () => clock.now, makers: makersFor(defs) });
  const near: NearSet = new NearSet({ frames, policy: new TerrainPolicy(terrain), defs, census: new ClientCensus(), limits, table, now: () => clock.now, clock: () => ({ serverTick: serverTick(), rate: 1 }), documents, own: () => null });
  const vehicles = Object.keys(defs.vehicles).sort();
  const came = (id: string, vehicle: string) => ({ is: 'came' as const, what: 'vessel' as const, id, vehicle: vehicles.indexOf(vehicle) + 1, revision: 0, rights: [] });
  return { defs, frames, table, clock, serverTick, viewer: () => Math.ceil(serverTick() + 0.1 * TICKS_PER_SECOND), documents, near, came };
}
const rests = (id: string, frame: number, m: Pick<Motion, 'p' | 'q'>) => ({ is: 'rest' as const, id, frame, p: m.p, q: m.q, channels: null });
const told = (tick: number, ...entries: NearSetMessage['entries']): NearSetMessage => ({ type: 'nearSet', tick, entries });

/** The page at the pier over a link: 150 ms there and back, and one message in fifty held up. `documentMs`: the carrier is no longer as new, and how she is built comes so late. */
async function watch(body: string, seed: number, loss: number, documentMs: number | null): Promise<Seen> {
  const { defs, frames, table, clock, serverTick, viewer: viewerTick, documents, near, came } = await pageOf();
  const link = new DelayLine({ delayMs: 75, jitterMs: 4, stallChance: loss, stallMs: 220, bytesPerSecond: null }, seed);
  let now = 0;
  const seconds = 32;
  const truth = scene(frames, near.places, body, seconds);
  const anchor = within(near.places.bodyAt(body, T0), truth.deck[0]!).p;
  table.handlers.frames!({ type: 'frames', entries: [{ index: 1, ref: DECK, anchor: null }, { index: 2, ref: { kind: 'body', body }, anchor }] });
  const refitted = seenOf(assembleVessel(defs, 'fleet-carrier', { craft: { craftId: 'carrier', name: 'Refitted' } }), defs);
  const document = { revision: revisionOf(refitted), text: JSON.stringify(refitted) };
  // (The crate has lain there since before anybody came: that is said once, before the ship under it is drawn.)
  near.set(told(T0, documentMs === null ? came('carrier', 'fleet-carrier') : { ...came('carrier', ''), revision: document.revision }, came('jet', 'carrier-jet'), came('jeep', 'jeep'), came('crate', 'utility-plane'), rests('crate', 1, truth.crate), came('late', 'utility-plane')), 0);

  const { mu } = frames.info(body);
  const first = truth.jet[0]!.m;
  const origin = { r: first.p, v: first.v, orbit: makeOrbit(body, mu, first.p, first.v, utOfTick(T0)) };
  near.origin({ type: 'nearOrigin', island: 7, bodyId: body, tick: T0, r: origin.r, v: origin.v });
  const sampleAt = (k: number): NearMessage => {
    const tick = T0 + k;
    const deck = truth.deck[k]!;
    const F = asFrame(deck);
    const jet = truth.jet[k]!;
    const at = propagate(origin.orbit, utOfTick(tick));
    const arc = (): NearSample => ({
      id: 'jet', supported: null, flameout: false, piloted: true, channels: null,
      arc: {
        island: 7,
        px: Math.round((jet.m.p.x - at.r.x) * NEAR_FINE), py: Math.round((jet.m.p.y - at.r.y) * NEAR_FINE), pz: Math.round((jet.m.p.z - at.r.z) * NEAR_FINE),
        vx: Math.round((jet.m.v.x - at.v.x) * NEAR_FINE), vy: Math.round((jet.m.v.y - at.v.y) * NEAR_FINE), vz: Math.round((jet.m.v.z - at.v.z) * NEAR_FINE),
        ...attitude(jet.m.q), ax: toByte(jet.felt.x, NEAR_ACC_MAX), ay: toByte(jet.felt.y, NEAR_ACC_MAX), az: toByte(jet.felt.z, NEAR_ACC_MAX), thrust: [30000],
      },
    });
    const ground = within(near.places.bodyAt(body, tick), deck);
    return { type: 'near', band: 'near', tick, vessels: [supported('carrier', 2, { ...ground, p: v3.sub(ground.p, anchor) }), jet.on ? supported('jet', 1, within(F, jet.m)) : arc(), supported('jeep', 1, within(F, truth.jeep[k]!))] };
  };

  const coming: { atMs: number; m: NearMessage }[] = [];
  for (let k = 0; k < seconds / DT; k += TICKS_PER_SECOND / limits.nearRate) coming.push({ atMs: link.schedule(200, k * DT * 1000).arriveMs, m: sampleAt(k) });
  const seen: Seen = { errors: new Map(), behind: [] };
  const truthOf = (id: string, k: number): Motion => (id === 'carrier' ? truth.deck[k]! : id === 'jet' ? truth.jet[k]!.m : id === 'jeep' ? truth.jeep[k]! : placed(asFrame(truth.deck[k]!), truth.crate));
  for (let frame = 0; frame < (seconds - 1) * 60; frame++) {
    now = clock.now = (frame * 1000) / 60;
    const viewer = viewerTick();
    if (documentMs !== null && now >= documentMs) {
      documentMs = null;
      for (const m of documentParts('structure', 'carrier', document, (bytes) => deflateRawSync(bytes))) documents.handlers.document!(m);
      await documents.unpacked();
    }
    while (coming.length > 0 && coming[0]!.atMs <= now) near.band(coming.shift()!.m, now, viewer, () => false);
    const states = near.statesAt(viewer);
    if (now < 1500) continue;
    for (const id of ['carrier', 'jet', 'jeep', 'crate']) {
      const s = states.get(id)!;
      const k = s.at - T0;
      const i = Math.floor(k);
      // By whoever stands on the deck, and by whoever stands at the pier: in each frame as it is drawn now, and as it truly was then.
      const drawn = (f: FrameState): Vec3 => within(f, still(s.r)).p;
      const true_ = (f: (i: number) => FrameState): Vec3 => v3.lerp(within(f(i), truthOf(id, i)).p, within(f(i + 1), truthOf(id, i + 1)).p, k - i);
      const deck = states.get('carrier')!;
      let list = seen.errors.get(id);
      if (!list) seen.errors.set(id, (list = []));
      list.push({
        t: now / 1000,
        at: k * DT,
        deck: v3.sub(drawn({ o: deck.r, r: deck.q, v: deck.v, w: v3.zero() }), true_((i) => asFrame(truth.deck[i]!))),
        pier: v3.sub(drawn(near.places.bodyAt(body, viewer)), true_((i) => near.places.bodyAt(body, T0 + i))),
        on: id === 'jeep' || id === 'crate' || (id === 'jet' && truth.jet[i]!.on),
      });
    }
    seen.behind.push({ t: now / 1000, jet: (viewer - states.get('jet')!.at) * DT });
  }
  return seen;
}

const most = (list: readonly number[]): number => list.reduce((a, b) => Math.max(a, b), 0);
const off = (x: Drawn): Vec3 => (x.on ? x.deck : x.pier);
/** What moved between two frames and did not truly move, by what it stands on. */
const jumps = (list: readonly Drawn[]): number[] => list.slice(1).map((x, i) => (x.on ? v3.dist(x.deck, list[i]!.deck) : v3.dist(x.pier, list[i]!.pier)));

describe('others on a deck that sails and rolls', () => {
  for (const [body, loss, documentMs] of [['earth', 0, null], ['earth', 0.02, 900], ['mars', 0.02, null]] as const)
    it(`are seen from the pier without sliding or jumping (${body}, ${loss * 100} % of the messages held up${documentMs === null ? '' : ', the ship no longer as new'})`, async () => {
      const lines: string[] = [];
      for (const seed of [1, 2, 3, 4]) {
        const seen = await watch(body, seed, loss, documentMs);
        const furthest = (id: string): number => most(seen.errors.get(id)!.map((x) => v3.len(off(x))));
        const jump = (id: string): number => most(jumps(seen.errors.get(id)!));
        const mm = (x: number): string => (1000 * x).toFixed(1);
        lines.push(`seed ${seed}: ${['carrier', 'crate', 'jeep', 'jet'].map((id) => `${id} off ${mm(furthest(id))} mm, jump ${mm(jump(id))} mm`).join('; ')}`);
        // It lies where it lies, whatever the deck does.
        expect(furthest('crate'), lines.join('\n')).toBeLessThan(0.002);
        for (const id of ['carrier', 'jeep', 'jet']) expect(jump(id), lines.join('\n')).toBeLessThan(0.015);
        // The jet goes over into the deck's time, and out of it again, without a leap: no faster than a quarter of time itself.
        const { behind } = seen;
        expect(most(behind.slice(1).map((x, i) => Math.abs(x.jet - behind[i]!.jet)))).toBeLessThan(0.25 / 60 + 2 * DT);
        expect(most(behind.map((x) => x.jet))).toBeGreaterThan(0.2);
      }
    }, 60_000);

  it('are gone with the ship they lie on, and lie there again when she is back', async () => {
    const { frames, table, clock, viewer, near, came } = await pageOf();
    const { radius } = frames.info('earth');
    table.handlers.frames!({ type: 'frames', entries: [{ index: 1, ref: DECK, anchor: null }, { index: 2, ref: { kind: 'body', body: 'earth' }, anchor: { x: radius, y: 0, z: 0 } }] });
    const ship = (at: number) => [came('carrier', 'fleet-carrier'), rests('carrier', 2, still({ x: 0, y: at, z: 0 }))];
    const lies = { p: { x: -40, y: 12, z: TOP }, q: quat.identity() };
    const seen = (): string[] => near.drawn(() => false).map((v) => v.id).sort();
    /** Where the crate lies over the ground, m from where the ship first was. */
    const place = (): Vec3 => v3.sub(within(near.places.bodyAt('earth', viewer()), still(near.statesAt(viewer()).get('crate')!.r)).p, { x: radius, y: 0, z: 0 });
    near.set(told(T0, ...ship(0), came('crate', 'utility-plane'), rests('crate', 1, lies)), 0);
    expect(seen()).toEqual(['carrier', 'crate']);
    expect(v3.dist(place(), lies.p)).toBeLessThan(1e-6);

    clock.now = 5000;
    near.set(told(T0 + 600, { is: 'gone', id: 'carrier' }), clock.now);
    for (; clock.now < 60_000; clock.now += 1000) {
      near.prune(clock.now);
      // (The ground under them has turned by 27 km meanwhile.)
      expect([...near.statesAt(viewer()).keys()]).toEqual([]);
      expect(seen()).toEqual([]);
      expect(near.find('crate')).toBeNull();
    }
    near.set(told(T0 + 7200, ...ship(300)), clock.now);
    expect(seen()).toEqual(['carrier', 'crate']);
    expect(v3.dist(place(), v3.add(lies.p, { x: 0, y: 300, z: 0 }))).toBeLessThan(1e-6);
  });

  it('stay in the picture while the line has no room for a sample of them, until they are said to have left', async () => {
    const { frames, table, clock, viewer, near, came } = await pageOf();
    const { radius } = frames.info('earth');
    table.handlers.frames!({ type: 'frames', entries: [{ index: 2, ref: { kind: 'body', body: 'earth' }, anchor: { x: radius, y: 0, z: 0 } }] });
    const seen = (): string[] => near.drawn(() => false).map((v) => v.id);
    near.set(told(T0, came('jeep', 'jeep')), 0);
    near.band({ type: 'near', band: 'near', tick: T0, vessels: [supported('jeep', 2, still(v3.zero()))] }, 0, viewer(), () => false);
    for (; clock.now < 10_000; clock.now += 500) {
      near.prune(clock.now);
      expect(seen()).toEqual(['jeep']);
    }
    near.set(told(T0 + 1200, { is: 'gone', id: 'jeep' }), clock.now);
    expect(seen()).toEqual([]);
  });

  it('are where a sample puts them within a second, however soon the next ones come', async () => {
    const { frames, table, clock, viewer, near, came } = await pageOf();
    const { radius } = frames.info('earth');
    table.handlers.frames!({ type: 'frames', entries: [{ index: 2, ref: { kind: 'body', body: 'earth' }, anchor: { x: radius, y: 0, z: 0 } }] });
    near.set(told(T0, came('jeep', 'jeep')), 0);
    const off = (): number => v3.dist(within(near.places.bodyAt('earth', viewer()), still(near.statesAt(viewer()).get('jeep')!.r)).p, { x: radius, y: 0, z: 0 });
    const hears = (ms: number, y: number): void => {
      clock.now = ms;
      near.band({ type: 'near', band: 'near', tick: T0 + ms * 0.12, vessels: [supported('jeep', 2, still({ x: 0, y, z: 0 }))] }, ms, viewer(), () => false);
    };
    for (let ms = 0; ms < 1000; ms += 50) hears(ms, 4);
    // (Nothing is heard for a while, and meanwhile it went to another place.)
    hears(1600, 0);
    expect(off()).toBeGreaterThan(2);
    for (let ms = 1650; ms <= 2600; ms += 50) hears(ms, 0);
    expect(off()).toBeLessThan(0.005);
  });

  it('do not sink when the page\'s own island has left them behind, but go on over the ground as they went', async () => {
    const { defs, frames, clock, viewer, near } = await pageOf();
    const { radius, spin } = frames.info('earth');
    const jeep = assembleVessel(defs, 'jeep', { craft: { craftId: 'jeep' } });
    const ground = near.places.bodyAt('earth', T0);
    const stands = placed(ground, { ...still({ x: radius + TOP, y: 0, z: 0 }), v: { x: 0, y: 14, z: 0 } });
    Object.assign(jeep, { id: 'jeep', r: stands.p, v: stands.v, q: stands.q, w: quat.rotateInv(stands.q, spin), airborneTime: 0 });
    near.know(jeep, 'earth', T0, 0);
    for (clock.now = 0; clock.now < 2500; clock.now += 100) {
      const s = near.statesAt(viewer()).get('jeep')!;
      expect(Math.abs(v3.len(s.r) - radius - TOP)).toBeLessThan(0.1);
    }
  });

  it('have their wheels turned as the server says, on the way from one word of it to the next', async () => {
    const { defs, frames, table, clock, viewer, near, came } = await pageOf();
    table.handlers.frames!({ type: 'frames', entries: [{ index: 2, ref: { kind: 'body', body: 'earth' }, anchor: { x: frames.info('earth').radius, y: 0, z: 0 } }] });
    near.set(told(T0, came('jeep', 'jeep')), 0);
    const like = assembleVessel(defs, 'jeep', { craft: { craftId: 'jeep' } });
    const names = like.parts.flatMap((p) => channelDeclsOf(p.def).filter((c) => c.near).map((c) => c.name));
    const at = names.findIndex((n) => n.endsWith('.steer'));
    const stands = piecesAt(like, T0)!;
    const had = new Int16Array(stands.length).fill(-1);
    const seen: number[] = [];
    for (let ms = 0; ms < 3000; ms += 50) {
      clock.now = ms;
      if (ms >= 1000) stands[at] = Math.min(255, 127 + (ms - 1000) / 10);
      near.band({ type: 'near', band: 'near', tick: T0 + ms * 0.12, vessels: [{ ...supported('jeep', 2, still(v3.zero())), channels: sayPieces(stands, had, 64) }] }, ms, viewer(), () => false);
      const drawn = near.find('jeep')!;
      near.sync(drawn, viewer());
      const c = drawn.vessel.parts.map((p) => channelsOf(p, viewer())).find((x) => x?.names.includes(names[at]!))!;
      seen.push(c.values[c.names.indexOf(names[at]!)]!);
    }
    expect(Math.abs(seen[18]!)).toBeLessThan(0.5);
    const most = seen.at(-1)!;
    expect(most).toBeGreaterThan(20);
    // (Nothing leaps: it goes there step by step, as it did.)
    for (const [i, x] of seen.slice(1).entries()) expect(x - seen[i]!).toBeLessThan(most / 15);
  });

  it('are two that dock until the ship they are now can be drawn, and from then on that ship alone', async () => {
    const { radius } = (await pageOf()).frames.info('earth');
    const places = { jeep: still(v3.zero()), plane: still({ x: 0, y: 20, z: 0 }) };
    for (const order of ['the document last', 'the document first', 'no document']) {
      const { defs, table, clock, near, documents, came } = await pageOf();
      table.handlers.frames!({ type: 'frames', entries: [{ index: 2, ref: { kind: 'body', body: 'earth' }, anchor: { x: radius, y: 0, z: 0 } }] });
      const [jeep, plane] = [['jeep', 'jeep'], ['plane', 'utility-plane']].map(([craftId, vehicle]) => seenOf(assembleVessel(defs, vehicle!, { craft: { craftId: craftId! } }), defs));
      const pair = { crafts: [...jeep!.crafts, ...plane!.crafts], links: [], place: [{ p: v3.toTuple(places.plane.p), q: quat.toTuple(quat.identity()) }] };
      const document = { revision: revisionOf(pair), text: JSON.stringify(pair) };
      const seen = (): string[] => {
        near.prune(clock.now);
        return near.drawn(() => false).map((v) => v.id).sort();
      };
      const comes = async (): Promise<void> => {
        for (const m of documentParts('structure', 'pair', document, (bytes) => deflateRawSync(bytes))) documents.handlers.document!(m);
        await documents.unpacked();
      };
      near.set(told(T0, came('jeep', 'jeep'), rests('jeep', 2, places.jeep), came('plane', 'utility-plane'), rests('plane', 2, places.plane)), 0);
      expect(seen()).toEqual(['jeep', 'plane']);
      clock.now = 500;
      near.set(told(T0 + 60, { ...came('pair', ''), revision: document.revision }, rests('pair', 2, places.jeep)), clock.now);
      expect(seen()).toEqual(['jeep', 'plane']);
      if (order === 'the document first') {
        await comes();
        expect(seen()).toEqual(['pair']);
      }
      clock.now = 700;
      near.set(told(T0 + 84, { is: 'gone', id: 'jeep' }, { is: 'gone', id: 'plane' }), clock.now);
      expect(seen()).toEqual(order === 'the document first' ? ['pair'] : ['jeep', 'plane']);
      clock.now = 900;
      if (order === 'the document last') await comes();
      else if (order === 'no document') clock.now = 5000;
      expect(seen()).toEqual(order === 'no document' ? [] : ['pair']);
    }
  });

  it('are shown no later than otherwise when the first of them moves after a quiet while', async () => {
    const { frames, table, clock, serverTick, viewer, near, came } = await pageOf();
    const { radius } = frames.info('earth');
    table.handlers.frames!({ type: 'frames', entries: [{ index: 2, ref: { kind: 'body', body: 'earth' }, anchor: { x: radius, y: 0, z: 0 } }] });
    const at = (k: number): Motion => ({ ...still({ x: 0, y: (5 * k) / TICKS_PER_SECOND, z: 0 }), v: { x: 0, y: 5, z: 0 } });
    near.set(told(T0, came('jeep', 'jeep'), rests('jeep', 2, at(0))), 0);
    /** Ten messages a second, each 75 ms on its way, and how far behind the server the jeep is shown meanwhile, s. */
    const drive = (fromMs: number, untilMs: number): number[] => {
      const behind: number[] = [];
      for (let ms = fromMs; ms < untilMs; ms += 100) {
        clock.now = ms + 75;
        near.band({ type: 'near', band: 'near', tick: T0 + ms * 0.12, vessels: [supported('jeep', 2, at(ms * 0.12))] }, clock.now, viewer(), () => false);
        behind.push((serverTick() - near.statesAt(viewer()).get('jeep')!.at) * DT);
      }
      return behind;
    };
    const usual = Math.max(...drive(0, 8000).slice(20));
    near.set(told(T0 + 960, rests('jeep', 2, at(960))), clock.now);
    expect(Math.max(...drive(38_000, 48_000))).toBeLessThan(usual + 0.01);
  });
});
