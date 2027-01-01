/** The long way on a phone's one worker: five kilometres of road, twenty of flight, and the pads of a site one after another. */
import { describe, expect, it } from 'vitest';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { v3, type Vec3 } from '@/core/math';
import { hasGround, ride, travel, wayOf } from './groundRide';

const defs = await loadDefs(fsDefSource('data/defs'));
const home = defs.bodies[Object.values(defs.sites)[0]!.bodyId]!;

describe.skipIf(!hasGround(home))('over the ground of the home body', () => {
  it('five kilometres of road at 15 m/s: no hole, and the wheels never 3 cm off what is drawn', async () => {
    const trip = await travel(await ride(defs, home), home, wayOf(defs, home), 15, 5000, 2.2);
    console.log(`road: ${JSON.stringify(trip)}`);
    expect(trip.looks).toBeGreaterThan(10_000);
    expect(trip.holes).toBe(0);
    // (Of a phone's one core: the rest is for what comes in at the same time.)
    expect(trip.load).toBeLessThan(0.5);
    expect(trip.wheels).toBeLessThan(0.03);
  }, 600_000);

  it('feet off the road stand on what is drawn', async () => {
    const r = await ride(defs, home);
    const { authority, ground } = r;
    const road = wayOf(defs, home);
    const way = (d: number, left = 0): Vec3 => road(d, 60 + left);
    await authority.loadDisc(home.id, way(0), 1500, 'walk');
    const view = (d: number): [Vec3, Vec3] => {
      const here = way(d);
      return [v3.scale(here, home.radius + authority.heightAt(home.id, here) + 2.2), v3.normalize(v3.addScaled(v3.normalize(v3.sub(way(d + 1), here)), here, -0.12))];
    };
    await r.settle(...view(0));
    let feet = 0;
    let lifted = 0;
    for (let d = 0; d < 150; d += 0.5) {
      await r.frame(...view(d));
      for (const left of [-3, -1, 1, 3]) {
        const foot = way(d + 8, left);
        const height = authority.heightAt(home.id, foot);
        const drawn = r.drawnAt(foot)!.height;
        const lift = ground.liftAt(home.id, foot, height);
        const off = drawn - height;
        // (A rock is drawn by itself: what is on it stands where it is.)
        if (authority.rocksNear(home.id, foot, 4, 0.25).some((k) => home.radius * v3.dist(k.dir, foot) < k.radius)) {
          expect(lift).toBe(0);
          continue;
        }
        feet++;
        if (Math.abs(off) > 0.01) lifted++;
        // On the drawn ground, or a hand's breadth towards it.
        expect(lift).toBeCloseTo(Math.max(-0.1, Math.min(0.1, off)), 2);
      }
    }
    expect(feet).toBeGreaterThan(1000);
    expect(lifted).toBeGreaterThan(100);
  }, 600_000);

  it('twenty kilometres at 250 m/s: no hole', async () => {
    const trip = await travel(await ride(defs, home), home, wayOf(defs, home, true), 250, 20_000, 150);
    console.log(`flight: ${JSON.stringify(trip)}`);
    expect(trip.holes).toBe(0);
  }, 600_000);

  it('a pad looked at from the front, then another and another: the ground is in within two and a half seconds each time', async () => {
    const r = await ride(defs, home);
    const { authority, ground } = r;
    const site = Object.values(defs.sites).find((x) => x.bodyId === home.id && x.pads.length > 1)!;
    const feet = Object.values(site.location.pads!).map((p) => latLonToDir((p.latDeg * Math.PI) / 180, (p.lonDeg * Math.PI) / 180));
    // The planet from afar first, as a menu begins.
    const afar = v3.scale(feet[0]!, home.radius + 8e5);
    await r.settle(afar, v3.normalize(v3.sub(v3.scale(v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, feet[0]!)), home.radius), afar)));
    const took: number[] = [];
    // (Twice round, from another side: by then every place for a tile is taken.)
    for (const [k, foot] of [...feet, ...feet].entries()) {
      await authority.loadDisc(home.id, foot, 1500, 'pad');
      const high = home.radius + authority.heightAt(home.id, foot);
      const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, foot));
      const side = v3.addScaled(v3.scale(east, Math.cos(k)), v3.cross(foot, east), Math.sin(k));
      const eye = v3.addScaled(v3.scale(foot, high + 45), side, 110);
      const ahead = v3.normalize(v3.sub(v3.scale(foot, high + 38), eye));
      const under = v3.normalize(eye);
      const places = [foot, under, v3.normalize(v3.sub(v3.scale(foot, 2), under))];
      let frames = 0;
      for (let all = false; !all && frames < 900; frames++) {
        await r.frame(eye, ahead);
        all = places.map((d) => ground.settledAt(home.id, d)).every(Boolean);
      }
      took.push(frames / 30);
      // (Looked at for a while.)
      for (let i = 0; i < 90; i++) await r.frame(eye, ahead);
    }
    console.log(`pads: ${took.map((t) => t.toFixed(1)).join(' ')} s`);
    expect(Math.max(...took)).toBeLessThan(2.5);
  }, 600_000);
});
