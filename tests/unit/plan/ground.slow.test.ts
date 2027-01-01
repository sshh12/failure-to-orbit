/** A car without a driver on the ground as it is baked: to fifty stands on the coast and as many on the Moon, and by road from the quay to the airfield. */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { WheelsModuleDef } from '@/core/contracts/machines';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Goal } from '@/core/contracts/plan';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { v3, type Vec3 } from '@/core/math/vec3';
import { signed } from '@/plan/laws/path';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain/provider';
import { countryDefs, DEG, placeOf } from './country';
import { along, type Stand, standing, Yard } from './yard';

const TILES = path.resolve('data/tiles');
const baked = (body: string): boolean => existsSync(path.join(TILES, body, 'manifest.json'));

/** m round the middle of a country in which stands are looked for, and from one to the next at most. */
const ROUND = 900;
const NEXT = 700;

const onGround = (ground: TerrainAuthority, body: string, radius: number, dir: Vec3): Vec3 => v3.scale(v3.normalize(dir), radius + ground.heightAt(body, v3.normalize(dir)));

const goalTo = (body: string, { p, heading }: Stand): Goal => {
  const up = v3.normalize(p);
  return { kind: 'reach', at: { kind: 'point', body, lat: Math.asin(up.z), lon: Math.atan2(up.y, up.x), heading }, arrive: 'stop' };
};

/** The library with the jeep on a battery and a motor in each wheel: it drives where there is no air, and where it weighs so little that a wheel hangs over every hollow. */
function withBattery(defs: DefLibrary): DefLibrary {
  const all = structuredClone(defs);
  for (const part of all.vehicles['jeep']!.parts) for (const m of all.parts[part.def]!.modules) if (m.type === 'wheels') Object.assign((m as WheelsModuleDef).drive!, { needs: 'charge', mode: 'hub', burn: 0, fuel: undefined });
  return all;
}

async function countryRound(defs: DefLibrary, body: string, middle: Vec3): Promise<{ ground: TerrainAuthority; at(east: number, north: number): Vec3 }> {
  const ground = await createTerrainProvider(defs, createFsTileSource(TILES), { bodies: [body], fieldAtLoad: false });
  expect((await ground.loadDisc(body, middle, 3000, 'test')).ok).toBe(true);
  const { radius } = defs.bodies[body]!;
  const at = (east: number, north: number): Vec3 => onGround(ground, body, radius, v3.addScaled(v3.addScaled(middle, along(middle, Math.PI / 2), east / radius), along(middle, 0), north / radius));
  return { ground, at };
}

/** From stand to stand, wherever the dice fall. Whoever cannot get to one says so at once and is given another. */
function tour(defs: DefLibrary, body: string, ground: TerrainAuthority, at: (e: number, n: number) => Vec3, start: Stand, stands: number, seed: number): { off: number; askew: number; lean: number; refused: string[]; events: string[] } {
  const rnd = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const yard = new Yard(defs, ground, body, [standing(defs, ground, body, 'jeep', start)]);
  yard.rest(2);
  const out = { off: 0, askew: 0, lean: 0, refused: [] as string[], events: [] as string[] };
  for (let done = 0; done < stands; ) {
    const here = yard.at('car').p;
    let to: Stand;
    do to = { p: at((2 * rnd() - 1) * ROUND, (2 * rnd() - 1) * ROUND), heading: 2 * Math.PI * rnd() };
    while (v3.dist(to.p, here) > NEXT);
    const answer = yard.sky.plan('car', goalTo(body, to));
    if (!answer.ok) {
      expect(answer.reason).toMatch(/^(The ground|That place|It is too|There is)/);
      out.refused.push(answer.reason);
      expect(out.refused.length).toBeLessThan(2 * stands);
      continue;
    }
    const pilot = yard.sky.auto('car', goalTo(body, to));
    yard.run(1200);
    const where = `${done}: ${v3.dist(here, to.p).toFixed()} m`;
    expect(pilot.end, where).toEqual({ kind: 'done' });
    const is = yard.at('car');
    const off = v3.len(v3.reject(v3.sub(is.p, to.p), v3.normalize(to.p)));
    out.off = Math.max(out.off, off);
    // (Across a slope wheels roll aslant: there it stands askew by about as much.)
    out.askew = Math.max(out.askew, Math.abs(signed(is.heading - to.heading)) - is.leans);
    done++;
  }
  out.lean = yard.lean;
  out.events = [...new Set(yard.sky.events.map((e) => e.type))].filter((x) => x !== 'touchdown');
  return out;
}

describe('a car that nobody drives', () => {
  it.skipIf(!baked('earth'))('comes to fifty stands on the coast, and stands as it was to', async () => {
    const defs = await countryDefs();
    const port = placeOf(defs);
    const { ground, at } = await countryRound(defs, 'earth', v3.normalize(port.at(0, 0)));
    const been = tour(defs, 'earth', ground, at, { p: at(-90, -46), heading: 0.5 }, 50, 11);
    expect(been.off).toBeLessThan(0.3);
    expect(been.askew).toBeLessThan(3 * DEG);
    expect(been.lean).toBeLessThan(45 * DEG);
    expect(been.events).toEqual([]);
  }, 900_000);

  it.skipIf(!baked('moon'))('and to fifty on the Moon', async () => {
    const defs = withBattery(await countryDefs());
    // (A plain at the foot of mountains.)
    const { ground, at } = await countryRound(defs, 'moon', latLonToDir(26.1 * DEG, 3.6 * DEG));
    const been = tour(defs, 'moon', ground, at, { p: at(0, 0), heading: 0.5 }, 50, 12);
    expect(been.off).toBeLessThan(0.3);
    expect(been.askew).toBeLessThan(6 * DEG);
    expect(been.lean).toBeLessThan(45 * DEG);
    expect(been.events).toEqual([]);
  }, 900_000);

  it.skipIf(!baked('earth'))('has a way to a stand among stones, and does not look for the last metres of it over and over', async () => {
    const defs = await countryDefs();
    const port = placeOf(defs);
    const { ground, at } = await countryRound(defs, 'earth', v3.normalize(port.at(0, 0)));
    const { sky } = new Yard(defs, ground, 'earth', [standing(defs, ground, 'earth', 'jeep', { p: at(954, -40), heading: 0 })]).rest(2);
    for (const [east, north, heading] of [[7.28735, 78.49572, 2.71259], [-847.13671, 173.36354, 1.46893]] as const) {
      const answer = sky.plan('car', goalTo('earth', { p: at(east, north), heading }));
      expect(answer).toMatchObject({ ok: true });
      expect(answer.ok && answer.plan.legs.length).toBeLessThan(4);
    }
  }, 60_000);

  it.skipIf(!baked('earth')).each(['jeep', 'pickup'])('takes the road from the quay to the airfield, and stays on it: a %s', async (vehicle) => {
    const defs = await countryDefs();
    const port = placeOf(defs);
    const { ground, at } = await countryRound(defs, 'earth', v3.normalize(port.at(0, 0)));
    // (It is the first of those that stand there.)
    const car = 'jeeps-east#0';
    const yard = new Yard(defs, ground, 'earth', [standing(defs, ground, 'earth', vehicle, { p: at(954, -40), heading: 0 }, car)]).rest(2);
    const pilot = yard.sky.auto(car, { kind: 'reach', at: { kind: 'place', id: 'east-field' }, arrive: 'stop' });
    const made = new Set(['asphalt', 'concrete']);
    // (m on what is paved, and in all.)
    const gone = { paved: 0, all: 0, top: 0 };
    let was = yard.at(car).p;
    yard.run(300, () => {
      const { p, speed } = yard.at(car);
      const far = v3.dist(p, was);
      was = p;
      gone.all += far;
      if (made.has(ground.surfaceAt('earth', v3.normalize(p)).id)) gone.paved += far;
      gone.top = Math.max(gone.top, speed);
    });
    expect(pilot.end).toEqual({ kind: 'done' });
    expect(gone.paved / gone.all).toBeGreaterThan(0.95);
    expect(gone.top).toBeGreaterThan(15);
  }, 300_000);
});
