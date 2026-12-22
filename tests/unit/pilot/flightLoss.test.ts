/** What a player reads when the ship is gone: the first thing that went wrong, with the numbers of that moment. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { FlightLossWatch, type FlightLoss } from '@/pilot/flightLoss';
import { createSession } from '@/session';
import { fleetTerrain } from '../fleet/flights';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
});

interface Hand {
  pitch?: number;
  throttle?: number;
  stage?: boolean;
}

/** Fly by `hand` until the watch says the ship is lost, or `seconds` have passed. */
async function flight(scenario: string, seconds: number, hand: (s: SimSnapshot, t: number) => Hand): Promise<{ loss: FlightLoss | null; brokenAt: SimSnapshot | null; t: number }> {
  const session = createSession(defs, scenario, { terrain: fleetTerrain(defs) });
  await session.ready;
  const watch = new FlightLossWatch();
  let brokenAt: SimSnapshot | null = null;
  let before = session.snapshot();
  watch.update(before);
  session.commands.setSasEnabled(true);
  for (let i = 0; i < seconds * 30; i++) {
    const h = hand(before, i / 30);
    if (h.stage) session.commands.stage();
    session.setControls({ pitch: h.pitch ?? 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: h.throttle ?? 1 });
    session.advance(1 / 30);
    const s = session.snapshot();
    if (s.events.some((e) => e.type === 'jointBroken' && e.vesselId === before.activeVesselId)) brokenAt ??= before;
    const loss = watch.update(s);
    if (loss) return { loss, brokenAt, t: i / 30 };
    before = s;
  }
  return { loss: null, brokenAt, t: seconds };
}

describe('why the ship was lost', () => {
  it('a rocket pitched over in thick air broke up by the air, there and then, although it hit the ground minutes later', async () => {
    const { loss, brokenAt } = await flight('fleet-solstice-kestrel', 400, (s, t) => ({ stage: t === 1, pitch: s.readouts.altitudeAsl > 5000 ? 1 : 0 }));
    expect(brokenAt).not.toBeNull();
    expect(loss!.cause).toMatch(/^Broke up: aerodynamic load at [\d.]+ km, \d+ m\/s$/);
    const [, km, speed] = /at ([\d.]+) km, (\d+) m\/s/.exec(loss!.cause)!;
    expect(Number(km) * 1000).toBeCloseTo(brokenAt!.readouts.altitudeAsl, -3);
    expect(Math.abs(Number(speed) - brokenAt!.readouts.speedSurface)).toBeLessThan(10);
    expect(loss!.advice).toMatch(/prograde/);
  });

  it('a rocket that loses its engines just above the pad fell back onto it, although that broke it into pieces', async () => {
    for (const vehicle of ['azimuth-pathfinder', 'solstice-kestrel']) {
      let pad: number | null = null;
      const { loss } = await flight(`fleet-${vehicle}`, 60, (s, t) => ({ stage: t === 1, throttle: s.readouts.altitudeAsl - (pad ??= s.readouts.altitudeAsl) > 18 ? 0 : t < 6 ? 1 : 0 }));
      expect(loss?.cause, vehicle).toMatch(/^Fell back onto the launch pad at \d+ m\/s$/);
    }
  });

  it('a rocket that was turned over under full power is told so, not to keep its engines running or to ease them', async () => {
    for (const [vehicle, height] of [['azimuth-pathfinder', 400], ['solstice-kestrel', 200]] as const) {
      const { loss } = await flight(`fleet-${vehicle}`, 400, (s, t) => ({ stage: t === 1, pitch: s.readouts.altitudeAsl > height ? 1 : 0 }));
      expect(loss!.cause, vehicle).toMatch(/^Broke up: /);
      expect(loss!.advice, vehicle).toMatch(/turned over/);
    }
  });

  it('a capsule that comes down without its parachutes came down too fast', async () => {
    const { loss } = await flight('qa-drogues', 900, () => ({ throttle: 0 }));
    expect(loss?.cause).toMatch(/^(Came down too fast:|Hit the water at) \d+ m\/s$/);
  });

  it('a ship that flies is not lost', async () => {
    const { loss } = await flight('fleet-azimuth-pathfinder', 40, (_s, t) => ({ stage: t === 1 }));
    expect(loss).toBeNull();
  });
});
