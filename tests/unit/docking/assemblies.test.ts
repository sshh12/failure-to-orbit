/**
 * Docked assemblies inside one island (work package
 * contact-docking): a side-port undock gives the computed push and turn; a ring of three is one vessel; a
 * 1 MN burn through a type C port breaks the link and a Pelican's push does not.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { portFrame } from '@/sim/contact/capture';
import type { Island } from '@/sim/island';
import { portsOf } from '@/sim/island/docking';
import { addLink, dockMerge, momentumOf } from '@/sim/vessel/dock';
import { findPartByKey } from '@/sim/vessel/ids';
import { computeMassProps, type Vessel } from '@/sim/vessel';
import { controls, input, islandAt, loadLibraryOver, PILOT, setup, TICK0, type Setup } from '../sim-island/helpers';
import { arm, meet, middle } from './dockScenes';
import { craft, STATION, type Orbit } from './scenes';

let far: Setup;
let star: string;
let orbit: Orbit;
let defs: DefLibrary;
const AU = 149_597_870_700;
beforeAll(async () => {
  // 30 AU from the star: nothing but the craft's own forces moves them against each other (the island's frame is offsets from its reference orbit).
  defs = await loadLibraryOver();
  far = setup(defs);
  star = Object.values(defs.bodies).find((b) => b.parent === null)!.id;
  orbit = { r: { x: 30 * AU, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(defs.bodies[star]!.mu / (30 * AU)), z: 0 } };
});

/** Every engine of a vessel shut down by value (a docked visitor's engines are not the helm's: the lend policy is the session's to build). */
function enginesOff(v: Vessel): void {
  for (const p of v.parts) for (const m of p.modules) if (m.type === 'engine') m.active = false;
}

/** Dock `b`'s port to `a`'s in an island: place it in the middle of the envelope and step to the hard dock. Returns the `docked` event. */
function dock(island: Island, a: Vessel, portA: string, b: Vessel, portB: string): Extract<SimEvent, { type: 'docked' }> {
  const pa = arm(a, portA);
  const pb = arm(b, portB);
  meet(a, pa, b, pb, middle(pa, pb));
  if (!island.member(b.id)) island.add(b);
  for (let i = 0; i < 60 * 120; i++) {
    const r = island.step();
    const lost = r.events.find((e) => e.type === 'captureLost' || e.type === 'collision');
    if (lost) throw new Error(`the dock of "${b.id}" to "${a.id}" failed: ${JSON.stringify(lost)}`);
    const d = r.events.find((e): e is Extract<SimEvent, { type: 'docked' }> => e.type === 'docked');
    if (d) return d;
  }
  throw new Error(`"${b.id}" did not reach the hard dock with "${a.id}" in a minute`);
}

const fleet = (vehicle: string, id: string, at: Vec3 = { x: 0, y: 0, z: 80 }): Vessel => craft(defs, vehicle, id, orbit, at);

describe('assemblies in one island', () => {
  it('a side-port undock gives each piece the computed push and turn: dv = J / m, dw = I^-1 (r x J), equal and opposite at the port point', () => {
    const island = islandAt(far, star);
    const station = fleet(STATION, 'station', v3.zero());
    island.add(station);
    const tug = fleet('solstice-pelican', 'tug');
    const docked = dock(island, station, 'sc-c-port-2', tug, 'sc-side-port');
    for (let i = 0; i < 240; i++) island.step();
    const whole = island.members[0]!.vessel;
    expect(island.members).toHaveLength(1);
    // The port point and axis in the frame, and the assembly's motion, before the release.
    const port = findPartByKey(whole, docked.partId);
    const ref = portsOf(whole).find((p) => p.part === port)!;
    const f = portFrame(whole.parts[port]!, ref.def);
    const point = v3.add(whole.r, quat.rotate(whole.q, f.pos));
    const axis = quat.rotate(whole.q, f.n);
    const J = ref.def.undockImpulse;
    island.applyInput(input(island.tick, { kind: 'seat', vesselId: whole.id, aboard: true }));
    const before = { w: quat.rotate(whole.q, whole.w), com: momentumOf(whole) };
    const receipt = island.applyInput(input(island.tick, { kind: 'command', vesselId: whole.id, command: { kind: 'undock', portId: docked.partId } }));
    expect(receipt.outcome).toMatchObject({ ok: true });
    expect(island.members).toHaveLength(2);
    let turned = 0;
    for (const m of island.members) {
      const v = m.vessel;
      computeMassProps(v);
      const now = momentumOf(v);
      // The side that holds the commanded port is pushed against its outward axis, the other along it.
      const sign = findPartByKey(v, docked.partId) >= 0 ? -1 : 1;
      const impulse = v3.scale(axis, sign * J);
      // Before the release this piece moved with the assembly: its centre of mass at the assembly's rate about the common one.
      const was = v3.add(before.com.comVelocity, v3.cross(before.w, v3.sub(now.com, before.com.com)));
      const dv = v3.sub(now.comVelocity, was);
      expect(v3.dist(dv, v3.scale(impulse, 1 / v.mp.mass))).toBeLessThan(1e-9);
      // dw = I^-1 (r x J), r from the piece's centre of mass to the port point.
      const torque = quat.rotateInv(v.q, v3.cross(v3.sub(point, now.com), impulse));
      const inv = v.mp.inv;
      const dwWant = { x: inv[0] * torque.x + inv[3] * torque.y + inv[4] * torque.z, y: inv[3] * torque.x + inv[1] * torque.y + inv[5] * torque.z, z: inv[4] * torque.x + inv[5] * torque.y + inv[2] * torque.z };
      const dw = v3.sub(v.w, quat.rotateInv(v.q, before.w));
      expect(v3.dist(dw, dwWant)).toBeLessThan(1e-12);
      turned = Math.max(turned, v3.len(dwWant));
      console.log(`side-port undock, ${v.id}: dv ${(v3.len(dv) * 100).toFixed(2)} cm/s, turn ${((v3.len(dw) * 180) / Math.PI).toFixed(4)} deg/s (computed ${((v3.len(dwWant) * 180) / Math.PI).toFixed(4)})`);
    }
    // A side port is off the line of the two centres of mass: the spring turns the pieces.
    expect(turned).toBeGreaterThan(1e-4);
  });

  it('a ring of three is one vessel: releasing one of its links separates nothing; releasing a second divides it', () => {
    const island = islandAt(far, star);
    const a = fleet(STATION, 'station-a', v3.zero());
    island.add(a);
    const first = dock(island, a, 'sc-c-port-1', fleet(STATION, 'station-b'), 'sc-c-port-1');
    const whole = (): Vessel => island.members[0]!.vessel;
    // The third joins the first two at b's second side port.
    const c = fleet(STATION, 'station-c', { x: 0, y: 0, z: -80 });
    island.add(c);
    const bPort2 = whole().parts[findPartByKey(whole(), first.otherPartId.replace('sc-c-port-1', 'sc-c-port-2'))]!.instanceId;
    expect(bPort2).toBe('sc-c-port-2');
    // (The merged vessel has two parts of that instance id, one per craft: the port is armed by its part key.)
    const keyB2 = first.otherPartId.replace('sc-c-port-1', 'sc-c-port-2');
    const pb2 = portsOf(whole()).find((p) => p.part === findPartByKey(whole(), keyB2))!;
    pb2.state.armed = true;
    pb2.state.state = 'ready';
    const pc = arm(c, 'sc-c-port-1');
    meet(whole(), pb2, c, pc, middle(pb2, pc));
    let second: Extract<SimEvent, { type: 'docked' }> | undefined;
    for (let i = 0; i < 60 * 120 && !second; i++) second = island.step().events.find((e): e is Extract<SimEvent, { type: 'docked' }> => e.type === 'docked');
    expect(second).toBeDefined();
    expect(island.members).toHaveLength(1);
    expect(whole().crafts).toHaveLength(3);
    expect(whole().links).toHaveLength(2);
    // THE RING CLOSES between a's and c's third side ports (a second path between the same pieces: nothing moves).
    const ringA = findPartByKey(whole(), 'station-a/sc-c-port-3');
    const ringC = findPartByKey(whole(), 'station-c/sc-c-port-3');
    addLink(whole(), ringA, ringC);
    expect(whole().links).toHaveLength(3);
    island.applyInput(input(island.tick, { kind: 'seat', vesselId: whole().id, aboard: true }));
    const id = whole().id;
    // One link of the ring released: ONE VESSEL still, with the same id; only the link is gone.
    const r1 = island.applyInput(input(island.tick, { kind: 'command', vesselId: id, command: { kind: 'undock', portId: 'station-a/sc-c-port-3' } }));
    expect(r1.outcome).toMatchObject({ ok: true });
    const u1 = r1.report!.events.find((e): e is Extract<SimEvent, { type: 'undocked' }> => e.type === 'undocked')!;
    expect(u1.newVesselIds).toEqual([]);
    expect(island.members).toHaveLength(1);
    expect(whole().id).toBe(id);
    expect(whole().links).toHaveLength(2);
    expect(whole().crafts).toHaveLength(3);
    // A second link released: now the forest divides. CRAFT SOVEREIGNTY: the link between b and c is neither side the
    // craft the pilot sits in (a's); refused until she sits in c (a seat input naming the craft), then hers to let go.
    const refused = island.applyInput(input(island.tick, { kind: 'command', vesselId: id, command: { kind: 'undock', portId: second!.otherPartId } }));
    expect(refused.outcome).toMatchObject({ ok: false, reason: 'Neither side of this link is your craft' });
    expect(island.members).toHaveLength(1);
    expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: id, aboard: true, craftId: 'station-c' })).accepted).toBe(true);
    expect(island.seatOf(PILOT)).toMatchObject({ vesselId: id, craftId: 'station-c' });
    const r2 = island.applyInput(input(island.tick, { kind: 'command', vesselId: id, command: { kind: 'undock', portId: second!.otherPartId } }));
    expect(r2.outcome).toMatchObject({ ok: true });
    expect(island.members).toHaveLength(2);
    expect(island.members.map((m) => m.vessel.crafts.length).sort()).toEqual([1, 2]);
  });

  it('link strength: a Pelican pushing a station through a type C port keeps the link (98 kN of 300); a 1 MN stage pushing its own mass through one breaks it in 0.2 s', () => {
    // THE PELICAN: 200 kN on 45 t; the station side (22 t) is the lighter: 98 kN through the port.
    {
      const island = islandAt(far, star);
      const tug = fleet('solstice-pelican', 'tug', v3.zero());
      island.add(tug, { pilot: PILOT, attended: true });
      const station = fleet(STATION, 'station');
      enginesOff(station);
      dock(island, tug, 'sc-nose-port', station, 'sc-c-port-1');
      const whole = island.members[0]!.vessel;
      expect(island.members[0]!.pilot).toBe(PILOT);
      island.applyInput(input(island.tick, { kind: 'controls', vesselId: whole.id, controls: controls({ throttle: 1 }), sasHold: null }));
      const events: SimEvent[] = [];
      let accel = 0;
      for (let i = 0; i < 5 * 120; i++) {
        for (const e of island.step().events) events.push(e);
        accel = Math.max(accel, v3.len(whole.properAccel));
      }
      const side = whole.parts.filter((p) => whole.crafts[p.craft]!.craftId === 'station').length;
      console.log(`a Pelican pushing a station through a C port: ${accel.toFixed(2)} m/s2, ${((accel * 22_200) / 1000).toFixed(0)} kN through the port (limit 300); the link holds (${side} parts on the station's side)`);
      expect(accel).toBeGreaterThan(3);
      expect(events.filter((e) => e.type === 'jointBroken' || e.type === 'undocked')).toEqual([]);
      expect(island.members).toHaveLength(1);
      expect(whole.links).toHaveLength(1);
      expect(island.captures).toEqual([]);
    }
    // THE 1 MN STAGE: 918 kN on two stacks of 151 t nose to nose; the pushed one is 459 kN through the port.
    {
      const island = islandAt(far, star);
      const pusher = fleet('meridian-egret', 'egret-a', v3.zero());
      const pushed = fleet('meridian-egret', 'egret-b');
      enginesOff(pushed);
      // MATED BY VALUE (the docked start of a scenario): two of these stacks cannot fly to each other's port, the
      // solid cylinder that stands for the lander's stowed legs reaches 7 cm past the port's face on each.
      const pa = arm(pusher, 'sc-port');
      const pb = arm(pushed, 'sc-port');
      meet(pusher, pa, pushed, pb, { gap: 0, lateral: 0, angleDeg: 0, rollDeg: 0, closing: 0, lateralSpeed: 0, rateDegPerS: 0 });
      dockMerge(pusher, pushed, pa.part, pb.part, TICK0);
      island.add(pusher, { pilot: PILOT, attended: true });
      const whole = island.members[0]!.vessel;
      expect(whole.crafts).toHaveLength(2);
      island.recordOps = true;
      island.applyInput(input(island.tick, { kind: 'controls', vesselId: whole.id, controls: controls({ throttle: 1 }), sasHold: null }));
      let brokeAt = -1;
      let strained = -1;
      const ops: string[] = [];
      for (let i = 0; i < 3 * 120 && brokeAt < 0; i++) {
        const r = island.step();
        for (const o of r.ops) ops.push(o.body.op);
        if (strained < 0 && island.captures.length > 0) strained = i;
        if (r.events.some((e) => e.type === 'jointBroken')) brokeAt = i;
      }
      expect(strained).toBeGreaterThanOrEqual(0);
      expect(brokeAt).toBeGreaterThan(0);
      console.log(`a 1 MN stage pushing 151 t through a C port: over the limit from tick +${strained}, the link breaks at +${brokeAt} (${((brokeAt - strained + 1) / 120).toFixed(3)} s over it)`);
      // 0.2 s over the limit (24 ticks), then two vessels, told as a `release` on the one vessel.
      expect(brokeAt - strained + 1).toBe(24);
      expect(island.members).toHaveLength(2);
      expect(ops).toContain('release');
      expect(island.captures.filter((c) => c.a === c.b)).toEqual([]);
    }
  });
});
