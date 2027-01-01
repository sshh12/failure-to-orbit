/** An order the server refuses after a round trip is answered in words, as one refused on the spot is. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { AxisAction, PlayerCommands } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent, SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFlightController, type FlightInputFrame } from '@/input';
import { createSession } from '@/session';
import { fleetTerrain } from '../fleet/flights';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
});

const NO_AXES: Record<AxisAction, number> = { pitch: 0, yaw: 0, roll: 0, translateX: 0, translateY: 0, translateZ: 0, throttleRate: 0, cameraYaw: 0, cameraPitch: 0, cameraZoom: 0 };
const frame = (...pressed: string[]): FlightInputFrame => ({ axes: NO_AXES, pressed: new Set(pressed), ui: new Set(), pointer: { x: 0, y: 0, dx: 0, dy: 0, wheel: 0, buttons: 0, overUi: false }, keyboardLocked: false }) as unknown as FlightInputFrame;

describe('an order that waits for the server', () => {
  it('says why it was refused, once, and nothing when it was done', async () => {
    const session = createSession(defs, 'fleet-solstice-kestrel', { terrain: fleetTerrain(defs) });
    await session.ready;
    const notes: string[] = [];
    const controller = createFlightController({ notify: (m) => notes.push(m) });
    let id = 0;
    const commands = { ...session.commands, stage: () => ({ ok: true, pending: true, cmdId: ++id }) } as unknown as PlayerCommands;
    const step = (events: unknown[], ...pressed: string[]): void => {
      const snapshot = { ...session.snapshot(), events: events as SimEvent[] } as SimSnapshot;
      controller.update(frame(...pressed), snapshot, commands, 1 / 60, { view: 'external', pointerCaptured: false });
    };
    const answer = (cmdId: number, ok: boolean, reason?: string) => ({ type: 'commandResult', cmdId, ok, reason });

    step([], 'stage');
    step([], 'stage');
    expect(notes).toEqual([]);
    step([answer(1, false, 'The tower still holds the ship')]);
    step([answer(1, false, 'The tower still holds the ship')]);
    step([answer(2, true)]);
    expect(notes).toEqual(['The tower still holds the ship']);
    // (Taken when it was queued, and refused when its moment came.)
    step([answer(2, false, 'Staging locked out')]);
    expect(notes).toEqual(['The tower still holds the ship', 'Staging locked out']);
  });
});
