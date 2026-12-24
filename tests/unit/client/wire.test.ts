/**
 * The conversions of src/client/net/wire.ts against the universe's own (src/universe/messages.ts), which the
 * client may not import: a gateway and a replica must latch the same levers and make the same inputs of a
 * reported control state and of a command event, to the bit. (Request universe-directory-12 asks for one home
 * both may import; until then this test holds the two sets equal.)
 */
import { describe, expect, it } from 'vitest';
import type { WireControls, WireControlState } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { controlsOfWire, inputOfCommandEvent, inputsOfControlState, wireOfControls } from '@/client/net';
import { controlsOfWire as hostControlsOfWire, inputOfCommandEvent as hostInputOfCommandEvent, inputsOfControlState as hostInputsOfControlState, wireControlsOf } from '@/universe/v21/messages';
import { hostRig } from '../../universe/hostRig';
import { seeded } from '../../net/client/harness/world';

describe('the client states the wire conversions of the universe again, equal on every value', () => {
  it('levers: wire units to the latched controls, for every grid value a field can take', () => {
    const rnd = seeded(11);
    for (let i = 0; i < 2000; i++) {
      const axis = (): number => Math.round(rnd() * 254) - 127;
      const w: WireControls = { throttle: Math.round(rnd() * 255), pitch: axis(), yaw: axis(), roll: axis(), tx: axis(), ty: axis(), tz: axis() };
      expect(controlsOfWire(w)).toEqual(hostControlsOfWire(w));
      // What the client samples of a lever is a grid value: latched and sampled again it is itself.
      expect(wireOfControls(controlsOfWire(w))).toEqual(w);
    }
  });

  it('a lever a hair below zero is +0 on the grid, never -0: the byte the wire carries decodes to +0 at the server, and the replica latches what the server latches, to the bit', () => {
    const w = wireOfControls({ pitch: -0.0004, yaw: -0.003, roll: -0, translate: { x: -1e-9, y: -0.0039, z: 0 }, throttle: -0.0001 });
    for (const [name, value] of Object.entries(w)) expect(Object.is(value, 0), name).toBe(true);
    const latched = controlsOfWire(w);
    for (const value of [latched.pitch, latched.yaw, latched.roll, latched.translate.x, latched.translate.y, latched.translate.z, latched.throttle]) expect(Object.is(value, 0)).toBe(true);
  });

  it('a control state and a command event make the same island inputs on both sides; the sampled levers are the state a frame reports', async () => {
    const rg = await hostRig();
    rg.ship('alpha', 'ann', undefined, undefined, 4);
    rg.ship('beta', 'bob', { x: 60, y: 0, z: 0 });
    const a = rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    rg.run(1);
    const island = rg.island('alpha')!;
    expect(island.member('beta')).not.toBeNull();
    const rnd = seeded(5);
    for (let i = 0; i < 200; i++) {
      const axis = (): number => Math.round(rnd() * 254) - 127;
      const state: WireControlState = {
        throttle: Math.round(rnd() * 255),
        pitch: axis(),
        yaw: axis(),
        roll: axis(),
        tx: axis(),
        ty: axis(),
        tz: axis(),
        sasEnabled: rnd() < 0.5,
        rcsEnabled: rnd() < 0.5,
        fineControl: rnd() < 0.5,
        sasMode: rnd() < 0.5 ? 'stability' : 'prograde',
        sasHold: rnd() < 0.3 ? { x: Math.fround(rnd()), y: Math.fround(rnd()), z: Math.fround(rnd()) } : null,
        velocityReference: rnd() < 0.5 ? 'surface' : 'orbit',
      };
      expect(inputsOfControlState(island, 'alpha', state, island.tick)).toEqual(hostInputsOfControlState(island, 'alpha', state, island.tick));
    }
    const events: SimEvent[] = [
      { type: 'stageFired', ut: island.ut, vesselId: 'alpha', stageIndex: 4, label: 'x' },
      { type: 'stageFired', ut: island.ut, vesselId: 'alpha', stageIndex: 0, label: 'x' },
      { type: 'legsToggled', ut: island.ut, vesselId: 'alpha', deployed: true },
      { type: 'legsToggled', ut: island.ut, vesselId: 'beta', deployed: false },
      { type: 'clampsReleased', ut: island.ut, vesselId: 'alpha' },
    ];
    for (const e of events) expect(inputOfCommandEvent(island, e)).toEqual(hostInputOfCommandEvent(island, e));
    // The levers a client samples and sends are the levers the server's frames then report for that seat.
    const levers = { pitch: 0.31, yaw: -0.77, roll: 0.05, translate: { x: 0.5, y: -1, z: 0.25 }, throttle: 0.42 };
    const sample = wireOfControls(levers);
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: hostControlsOfWire(sample), sasHold: null });
    const reported = wireControlsOf(a.island, a.island.member('alpha')!);
    expect({ throttle: reported.throttle, pitch: reported.pitch, yaw: reported.yaw, roll: reported.roll, tx: reported.tx, ty: reported.ty, tz: reported.tz }).toEqual(sample);
  });
});
