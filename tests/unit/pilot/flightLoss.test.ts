/** What a player reads when the ship is gone: the first thing that went wrong, with the numbers of that moment. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { DEG } from '@/core/math/scalar';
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

/** Fly by `hand` until the watch says the ship is lost, or `seconds` have passed; `linkLost`: the connection is down in that frame. */
async function flight(scenario: string, seconds: number, hand: (s: SimSnapshot, t: number) => Hand, linkLost: (broken: boolean, s: SimSnapshot) => boolean = () => false): Promise<{ loss: FlightLoss | null; brokenAt: SimSnapshot | null; t: number }> {
  const session = createSession(defs, scenario, { terrain: fleetTerrain(defs) });
  await session.ready;
  const watch = new FlightLossWatch(defs);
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
    const loss = watch.update(s, linkLost(brokenAt !== null, s));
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
    expect(loss?.advice).toMatch(/parachutes/);
  });

  it('where there is no air nobody is told to open a parachute', async () => {
    const { loss } = await flight('qa-lunar-surface', 200, (_s, t) => ({ throttle: t < 10 ? 1 : 0 }));
    expect(loss?.cause).toMatch(/^Hit the ground at \d+ m\/s$/);
    expect(loss?.advice).toMatch(/no air/);
    expect(loss?.advice).not.toMatch(/parachute/i);
  });

  it('nor where the air is too thin for one, and a ship that spun apart in orbit is not told of the air', async () => {
    const session = createSession(defs, 'qa-drogues', { terrain: fleetTerrain(defs) });
    await session.ready;
    const s = session.snapshot();
    const id = s.activeVesselId!;
    const lost = (event: Partial<SimEvent>, change: Partial<VesselSnapshot>, airDensity: number): string => {
      const watch = new FlightLossWatch(defs);
      const flies = { ...s, readouts: { ...s.readouts, dynamicPressure: 0 }, vessels: s.vessels.map((v) => (v.id === id ? { ...v, ...change, aero: { ...v.aero, airDensity } } : v)) };
      watch.update(flies);
      watch.update({ ...flies, events: [{ vesselId: id, ut: s.simUt, ...event } as SimEvent] });
      return (watch.loss ?? watch.damage)!.advice!;
    };
    const hit = { type: 'vesselRemoved', reason: 'impact' } as const;
    expect(lost(hit, { bodyId: 'mars' }, 0.015)).toMatch(/too thin for a parachute.*brake with the engines/);
    // (Seen last high up, where the air is thin over Earth as well.)
    expect(lost(hit, {}, 0.01)).toMatch(/open the parachutes/);
    const breaks = { type: 'jointBroken' } as const;
    expect(lost(breaks, { w: { x: 2, y: 0, z: 0 } }, 1e-9)).toMatch(/turned too fast/);
    expect(lost(breaks, { w: { x: 2, y: 0, z: 0 } }, 1.2)).toMatch(/turned over/);
  });

  it('a car, a plane or a boat that is wrecked is called what it is, and nobody is told to fly it to orbit', async () => {
    const session = createSession(defs, 'fleet-azimuth-pathfinder', { terrain: fleetTerrain(defs) });
    await session.ready;
    const s = session.snapshot();
    const id = s.activeVesselId!;
    const wrecked = (vehicleId: string, events: Partial<SimEvent>[]): FlightLoss => {
      const watch = new FlightLossWatch(defs);
      const drives = { ...s, vessels: s.vessels.map((v) => (v.id === id ? { ...v, vehicleId, situation: 'landed' as const } : v)) };
      watch.update(drives);
      watch.update({ ...drives, events: events.map((e) => ({ vesselId: id, ut: s.simUt, ...e }) as SimEvent) });
      return watch.loss!;
    };
    for (const [id, { kind }] of Object.entries(defs.vehicles)) {
      const word = ({ ground: 'car', aircraft: 'plane', sea: 'boat' } as Record<string, string>)[kind];
      if (word === undefined) continue;
      const loss = wrecked(id, [{ type: 'touchdown', speed: 19 }, { type: 'vesselRemoved', reason: 'impact' }]);
      expect(loss, id).toMatchObject({ craft: word, cause: 'Hit the ground at 19 m/s' });
      expect(loss.advice ?? '', id).not.toMatch(/orbit|engines|parachute|ship/);
    }
  });

  it('a ship that breaks up while the connection is lost, or in the first seconds after, is not her pilot\'s fault', async () => {
    const over = (s: SimSnapshot, t: number): Hand => ({ stage: t === 1, pitch: s.readouts.altitudeAsl > 5000 ? 1 : 0 });
    const away = await flight('fleet-solstice-kestrel', 400, over, (_b, s) => s.readouts.altitudeAsl > 5000);
    expect(away.loss).toEqual({ cause: expect.stringMatching(/^Broke up: aerodynamic load at [\d.]+ km, \d+ m\/s, while the connection was lost$/), advice: null });
    const after = await flight('fleet-solstice-kestrel', 400, over, (broken, s) => !broken && s.readouts.altitudeAsl > 4500 && s.readouts.altitudeAsl < 5000);
    expect(after.loss).toEqual({ cause: expect.stringMatching(/^Broke up: .*, right after the connection was lost$/), advice: null });
  });

  it('a ship that is found in pieces when the link is back broke up in the outage, though nothing told of it', async () => {
    const session = createSession(defs, 'fleet-azimuth-pathfinder', { terrain: fleetTerrain(defs) });
    await session.ready;
    const s = session.snapshot();
    const watch = new FlightLossWatch(defs);
    watch.update(s);
    watch.update(s, true);
    watch.update(s);
    expect(watch.damage).toBeNull();
    // (The server flew her on for a minute and a half meanwhile.)
    watch.update({ ...s, simUt: s.simUt + 90, vessels: s.vessels.map((v) => ({ ...v, parts: v.parts.slice(0, 3) })) });
    expect(watch.damage).toEqual({ cause: 'Broke up while the connection was lost', advice: null });
  });

  it('a rocket that is torn apart by the push of its engines while it falls straight back on them is told of the push, not of the air', async () => {
    const session = createSession(defs, 'fleet-azimuth-pathfinder', { terrain: fleetTerrain(defs) });
    await session.ready;
    const s = session.snapshot();
    const watch = new FlightLossWatch(defs.bodies);
    watch.update(s);
    const falls = { ...s, simUt: s.simUt + 60, vessels: s.vessels.map((v) => ({ ...v, situation: 'flying' as const })), readouts: { ...s.readouts, altitudeAsl: 9_000, altitudeRadar: 9_000, dynamicPressure: 15_000, angleOfAttack: 178 * DEG, gLoad: 7 } };
    watch.update(falls);
    watch.update({ ...falls, simUt: falls.simUt + 0.1, events: [{ type: 'jointBroken', vesselId: s.activeVesselId!, partId: s.vessels[0]!.parts[1]!.instanceId, ut: falls.simUt }] as unknown as SimSnapshot['events'] });
    expect(watch.damage?.cause).toMatch(/^Broke up: 7 g at 9\.0 km/);
  });

  it('a ship that flies is not lost', async () => {
    const { loss } = await flight('fleet-azimuth-pathfinder', 40, (_s, t) => ({ stage: t === 1 }));
    expect(loss).toBeNull();
  });
});
