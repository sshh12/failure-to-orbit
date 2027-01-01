/** A RENDEZVOUS MADE AHEAD OF THE LIVE CLOCK ENDS ON IT: she matches the orbit of a friend's station there, comes home beside it and docks, on her page against the server. */
import { describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createDockingPilot, type DockingPilot } from '@/pilot';
import { FERRY_PORT, STATION_PORT } from '../unit/docking/dockSession';
import { keyOf, matedPair } from '../unit/client/dockScene';
import { comState } from '../unit/session/fixtures';
import type { Bot } from '../net/client/harness/world';
import { library } from '../net/client/harness/world';
import { TPS } from './fixtures';

const HOUR = 3600 * TPS;

describe('match, come home, dock', () => {
  it('a ferry that matched a station\'s orbit an hour ahead comes home beside it, and docks there on the live clock', async () => {
    const { world, bot, lib, scenario, vesselId } = await matedPair(await library(), 'station', ['ann', 'bob'], 'rtt50');
    const { server } = world;
    server.u.account('ann').links.add('bob');
    server.u.account('bob').links.add('ann');
    const s = bot.session;
    const own = (snap: SimSnapshot): VesselSnapshot => snap.vessels.find((v) => v.id === snap.activeVesselId)!;
    const other = (snap: SimSnapshot): VesselSnapshot | undefined => snap.vessels.find((v) => v.id !== snap.activeVesselId && v.parts.some((p) => p.instanceId === STATION_PORT));
    const ownPort = keyOf(own(s.snapshot()), FERRY_PORT);
    const peerPort = keyOf(own(s.snapshot()), STATION_PORT);
    const flies = (standoff: number): DockingPilot => {
      const p = createDockingPilot(lib, scenario, { ownPort, standoff, stay: null });
      bot.pilot = (snap, commands) => p.update(snap, commands, 1 / 30);
      return p;
    };
    /** The thrusters give her the velocity `want` says, m/s, by what she sees. */
    const drifts = (want: (snap: SimSnapshot, me: VesselSnapshot) => Vec3): NonNullable<Bot['pilot']> => (snap) => {
      const me = own(snap);
      const push = quat.rotateInv(me.q, v3.scale(v3.sub(want(snap, me), me.v), 1 / 0.06));
      const most = Math.max(1, Math.abs(push.x), Math.abs(push.y), Math.abs(push.z));
      return { ...NEUTRAL_CONTROLS, translate: v3.scale(push, v3.len(push) < 0.07 ? 0 : 1 / most) };
    };
    const ahead = (): number => (server.u.tickOf(server.u.clocks.get(server.u.pilots.get('ann')!.clockId!)!) - server.u.liveTick()) / HOUR;

    // She leaves the station and goes an hour ahead, where it is an echo on its orbit.
    const away = flies(30);
    await world.run(240, () => away.phase === 'align' || away.failure !== null);
    expect(away.failure).toBeNull();
    const stationId = other(s.snapshot())!.id;
    const ferryId = s.activeVesselId!;
    expect(ferryId).not.toBe(vesselId);
    bot.pilot = () => NEUTRAL_CONTROLS;
    s.commands.setSasMode('stability');
    s.commands.setTarget(null);
    await world.run(3);
    expect(s.commands.jump!({ tick: server.u.liveTick() + HOUR })).toMatchObject({ ok: true });
    await world.run(3);
    expect(ahead()).toBeCloseTo(1, 2);
    expect(server.host.islandOfMember(ferryId)!.island.members).toHaveLength(1);
    const echo = (tick: number): { r: Vec3; v: Vec3 } => {
      const at = server.u.stateAt(server.u.vessel(stationId)!, tick)!;
      const about = server.u.system.stateRoot(at.bodyId, tick / TPS);
      return { r: v3.sub(at.r, about.r), v: v3.sub(at.v, about.v) };
    };

    // She matches its orbit: a round of hers takes as long as one of its, to a centimetre a second.
    const { mu } = server.u.system.body(server.u.vessel(stationId)!.bodyId);
    const inStep = (r: Vec3, tick: number): Vec3 => {
      const e = echo(tick);
      const speed = Math.sqrt(v3.dot(e.v, e.v) + 2 * mu * (1 / v3.len(r) - 1 / v3.len(e.r)));
      return v3.scale(v3.normalize(quat.rotate(quat.fromTo(v3.normalize(e.r), v3.normalize(r)), e.v)), speed);
    };
    bot.pilot = drifts((snap, me) => inStep(comState(me).r, snap.time.myTick));
    const rest = (): { speed: number; distance: number } => {
      const me = comState(own(s.peek()));
      const tick = s.peek().time!.myTick;
      return { speed: v3.dist(me.v, inStep(me.r, tick)), distance: v3.dist(me.r, echo(tick).r) };
    };
    await world.run(60, () => rest().speed < 0.01);
    const matched = rest();
    expect(matched.speed).toBeLessThan(0.02);
    bot.pilot = () => NEUTRAL_CONTROLS;
    await world.run(1);

    // Home: the station is there, solid, about as far off as it was.
    expect(s.commands.home!()).toMatchObject({ ok: true });
    await world.run(3);
    expect(server.u.pilots.get('ann')).toMatchObject({ vesselId: ferryId, clockId: 'live' });
    const beside = (): number => v3.dist(own(s.peek()).r, other(s.peek())?.r ?? { x: 1e9, y: 0, z: 0 });
    console.log(`[home-dock] matched ahead to ${matched.speed.toFixed(4)} m/s at ${matched.distance.toFixed(0)} m; at home ${beside().toFixed(0)} m off`);
    expect(Math.abs(beside() - matched.distance), 'a centimetre a second over an hour is a hundred metres').toBeLessThan(150);

    // To the front of its port, round it, and in.
    const port = (v: VesselSnapshot): { p: Vec3; n: Vec3 } => {
      const part = v.parts.find((p) => p.instanceId === STATION_PORT)!;
      const p = v3.add(v.r, quat.rotate(v.q, part.localPos));
      return { p, n: v3.normalize(quat.rotate(v.q, quat.rotate(part.localRot, { x: 0, y: 1, z: 0 }))) };
    };
    const toFront = (me: VesselSnapshot, st: VesselSnapshot): Vec3 => {
      const { p, n } = port(st);
      const from = v3.sub(me.r, p);
      const axial = v3.dot(from, n);
      const across = v3.addScaled(from, n, -axial);
      const front = v3.sub(v3.scale(n, 35), from);
      return axial < 20 && v3.len(across) < 25 ? v3.scale(v3.normalize(v3.len(across) > 0.1 ? across : v3.cross(n, me.r)), 30) : front;
    };
    bot.pilot = drifts((snap, me) => {
      const st = other(snap);
      if (!st) return me.v;
      const go = toFront(me, st);
      return v3.add(st.v, v3.scale(v3.normalize(go), Math.min(1.5, 0.04 * v3.len(go))));
    });
    await world.run(600, () => {
      const snap = s.peek() as SimSnapshot;
      const st = other(snap);
      return st !== undefined && v3.len(toFront(own(snap), st)) < 3 && v3.dist(own(snap).v, st.v) < 0.15;
    });
    s.commands.setTarget({ kind: 'port', vesselId: stationId, portId: peerPort });
    await world.run(1);
    const back = flies(8);
    await world.run(700, () => back.done || back.failure !== null);
    expect(back.failure).toBeNull();
    expect(back.report.docks).toBe(1);
    await world.run(1);
    world.finish();
    const pilot = server.u.pilots.get('ann')!;
    expect(server.u.vessel(pilot.vesselId!)).toMatchObject({ status: 'attended', clockId: 'live' });
    expect(server.u.vessel(pilot.vesselId!)!.crafts.map((c) => c.ownerId).sort()).toEqual(['ann', 'bob']);
    expect(Math.abs(server.u.vessel(pilot.vesselId!)!.headTick - server.u.liveTick())).toBeLessThan(TPS);
    s.dispose();
  }, 600_000);
});
