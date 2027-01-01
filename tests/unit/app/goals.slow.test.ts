/**
 * What the card proposes in orbit, done by its words alone: meeting another ship, a stop at the moon and the way back, a
 * planned burn; and what a full throttle or an orbit too low for a ship without parachutes comes to.
 */
import { describe, expect, it } from 'vitest';
import { v3, type Vec3 } from '@/core/math/vec3';
import { defs, inOrbit, launched, over } from './flights';
import { Page } from './page';

describe('in orbit', () => {
  it('the engine of an upper stage burns to the last drop without breaking the ship', async () => {
    const page = await launched('azimuth-pathfinder');
    page.frame(['throttleFull']);
    page.run(60);
    expect(page.ship!.parts.some((p) => p.modules.some((m) => m.type === 'engine' && m.active && m.flameout))).toBe(true);
    expect(page.damage).toEqual([]);
  }, 120_000);

  /** The ship in orbit without its upper stage, which is the ship to meet: `back` metres ahead, with `drift` between them, m/s. */
  async function behindAnother(vehicle: string, back: number, [u, l, c]: readonly [up: number, along: number, across: number]): Promise<Page> {
    const page = await launched(vehicle);
    page.frame(['stage']);
    page.run(0.5);
    if (/once more/.test(page.notes.at(-1) ?? '')) page.frame(['stage']);
    page.run(20);
    const me = page.ship!;
    const other = page.snapshot.vessels.filter((v) => v.id !== me.id).reduce((a, b) => (v3.dist(b.r, me.r) < v3.dist(a.r, me.r) ? b : a));
    const { mu } = defs.bodies[me.bodyId]!;
    const { r, v } = other;
    const across = v3.normalize(v3.cross(r, v));
    const radius = v3.len(r);
    /** The place `angle` further on along the round orbit through the other ship. */
    const on = (angle: number): { up: Vec3; along: Vec3 } => {
      const up = v3.add(v3.scale(v3.normalize(r), Math.cos(angle)), v3.scale(v3.normalize(v3.cross(across, r)), Math.sin(angle)));
      return { up, along: v3.cross(across, up) };
    };
    const speed = Math.sqrt(mu / radius);
    const there = on(0);
    page.session.debug.setVesselState(other.id, me.bodyId, v3.scale(there.up, radius), v3.scale(there.along, speed));
    const mine = on(-back / radius);
    const drift = v3.add(v3.add(v3.scale(mine.up, u), v3.scale(mine.along, l)), v3.scale(across, c));
    page.session.debug.setVesselState(me.id, me.bodyId, v3.scale(mine.up, radius), v3.add(v3.scale(mine.along, speed), drift));
    page.session.commands.setTarget({ kind: 'vessel', id: other.id });
    page.run(1);
    return page;
  }
  const beside = (p: Page): boolean => p.snapshot.readouts.target!.range < 200 && p.snapshot.readouts.target!.relSpeed! < 4;

  for (const [vehicle, way, back, drift] of [
    ['solstice-kestrel', '3 km ahead that falls behind', 3000, [0, 12, 0]],
    ['solstice-kestrel', '3 km ahead that drifts off sideways', 3000, [8, 0, 12]],
    ['solstice-kestrel', '100 km ahead on the same orbit', 100_000, [0, 0, 0]],
    ['solstice-pelican', '3 km ahead that draws away', 3000, [0, -12, 0]],
    ['solstice-pelican', '100 km ahead on an orbit that is tilted against its own', 100_000, [0, 0, 150]],
    ['solstice-pelican', '40 km behind on an orbit that is tilted against its own', -40_000, [0, 0, -120]],
  ] as const)
    it(`"Meet another pilot" brings ${vehicle} beside a ship ${way}`, async () => {
      const page = await behindAnother(vehicle, back, drift);
      let lowest = Infinity;
      for (let i = 0; i < 40 && !beside(page); i++) {
        page.pursue('meet', 1500, { stop: beside });
        lowest = Math.min(lowest, page.snapshot.readouts.periapsisAltitude);
      }
      expect(beside(page), `${page.snapshot.readouts.target!.range} m: ${steps(page, 'meet')}`).toBe(true);
      expect(lowest).toBeGreaterThan(150_000);
    }, 240_000);

  it('a ship that is still on the heavy stage of its climb is sent to meet others, for it leaves that stage behind on the way', async () => {
    const page = await launched('solstice-kestrel');
    expect(steps(page, 'meet')).toMatch(/^Target another ship/);
    const me = page.ship!;
    const other = page.snapshot.vessels.filter((v) => v.id !== me.id).reduce((a, b) => (v3.dist(b.r, me.r) < v3.dist(a.r, me.r) ? b : a));
    const { r, v } = me;
    const ahead = 40_000 / v3.len(r);
    const on = (x: Vec3): Vec3 => v3.add(v3.scale(x, Math.cos(ahead)), v3.scale(v3.cross(v3.normalize(v3.cross(r, v)), x), Math.sin(ahead)));
    page.session.debug.setVesselState(other.id, me.bodyId, on(r), on(v));
    page.session.commands.setTarget({ kind: 'vessel', id: other.id });
    page.run(1);
    for (let i = 0; i < 30 && !beside(page); i++) page.pursue('meet', 1500, { stop: beside });
    expect(beside(page), `${page.snapshot.readouts.target!.range} m`).toBe(true);
  }, 240_000);

  it('a crew is sent to the moon only in a ship that can stop there and come back', async () => {
    expect(steps(await launched('solstice-kestrel'), 'moon')).toMatch(/Launch a ship that carries more/);
    expect(steps(await launched('meridian-lunar'), 'moon')).toMatch(/Open the map/);
  }, 240_000);

  /** The ship on its way in to a world: on a path of eccentricity `e` whose lowest point is `low` metres up, at `angle` before it. */
  async function comingIn(vehicle: string, body: string, e: number, low: number, angle: number): Promise<Page> {
    const page = await launched(vehicle);
    const { mu, radius } = defs.bodies[body]!;
    const p = (radius + low) * (1 + e);
    const [cos, sin] = [Math.cos(angle), -Math.sin(angle)];
    const speed = Math.sqrt(mu / p);
    page.session.debug.setVesselState(page.ship!.id, body, v3.scale(v3.new(cos, sin, 0), p / (1 + e * cos)), v3.new(-sin * speed, (e + cos) * speed, 0));
    page.run(1);
    return page;
  }
  const has = (p: Page, id: string): boolean => p.assist.card?.goals.some((g) => g.id === id) ?? false;
  const steps = (p: Page, id: string): string => p.assist.card!.goals.find((g) => g.id === id)!.steps.map((x) => x.text).join(' ');
  /** The goal until its card is gone or `enough`: again and again, for its steps come one by one. */
  function carryOut(page: Page, id: string, enough: (p: Page) => boolean = () => false): void {
    for (let i = 0; i < 2000 && has(page, id) && !enough(page); i++) {
      page.pursue(id, 600, { stop: (p) => !has(p, id) || enough(p) });
      page.run(0.3);
    }
  }

  for (const vehicle of ['meridian-lunar', 'meridian-egret', 'solstice-pelican'])
    it(`"Stop at the moon" brings ${vehicle} from its path past the moon into an orbit there`, async () => {
      const page = await comingIn(vehicle, 'moon', 1.5, 100_000, 1.8);
      carryOut(page, 'stay');
      const { eccentricity, periapsisAltitude, throttle } = page.snapshot.readouts;
      expect(eccentricity).toBeLessThan(0.6);
      expect(periapsisAltitude).toBeGreaterThan(50_000);
      expect(throttle).toBe(0);
      expect(page.damage).toEqual([]);
    }, 240_000);

  it('a crew that comes back from the moon is told when its path is too steep, and comes through the air alive on the one it is told to take', async () => {
    const steep = await comingIn('meridian-lunar', 'earth', 0.97, 0, 1.2);
    expect(steps(steep, 'home')).toMatch(/too steeply/);
    steep.follow(1500, { stop: over });
    expect(steep.loss.loss?.advice).toMatch(/far out on too low a path/);
    const good = await comingIn('meridian-lunar', 'earth', 0.97, 75_000, 2.5);
    expect(steps(good, 'home')).not.toMatch(/too steeply|Plan/);
    carryOut(good, 'home');
    const from = good.snapshot.readouts.apoapsisAltitude;
    // Through the air once: the way out of it again is short, or there is none.
    good.follow(6000, { stop: (p) => over(p) || (p.snapshot.readouts.apoapsisAltitude < from / 4 && p.snapshot.readouts.altitudeAsl > 150_000) });
    expect(good.loss.loss).toBeNull();
    expect(good.snapshot.mission.crewAlive).toBe(true);
    expect(good.snapshot.readouts.apoapsisAltitude).toBeLessThan(from / 4);
    expect(good.snapshot.readouts.periapsisAltitude).toBeLessThan(80_000);
  }, 240_000);

  it('a planned burn ends when it is flown: the ship does not turn round, and the card asks for the cut', async () => {
    const page = await launched('solstice-pelican');
    page.run(10);
    const { commands } = page.session;
    commands.setNode(commands.addNode(page.snapshot.simUt + 400), { dv: { prograde: 300, normal: 0, radial: 0 } });
    // (The ship can be pointed at a burn once it has it.)
    page.run(1);
    page.frame(['sas:maneuver']);
    page.run(389);
    expect(page.snapshot.navball.markers.maneuver!.y).toBeGreaterThan(0.99);
    const before = page.snapshot.readouts.speedOrbital;
    page.frame(['throttleFull']);
    expect(page.until((p) => p.assist.card?.title === 'Cut the engines', 60)).toBe(true);
    expect(page.assist.card?.key).toMatchObject({ caps: ['X'] });
    page.run(5);
    expect(page.snapshot.nodes).toEqual([]);
    expect(page.snapshot.readouts.speedOrbital).toBeGreaterThan(before + 250);
    expect(page.snapshot.navball.markers.prograde.y).toBeGreaterThan(0.99);
    page.frame(['throttleCut']);
    page.run(1);
    expect(page.assist.card?.title).not.toBe('Cut the engines');
  }, 120_000);

  it('a ship without parachutes whose orbit has come down into the air is led out of it again', async () => {
    const page = await Page.open(defs, 'fleet-albatross-departure', { frame: 1 / 30 });
    page.run(1);
    const { id, bodyId, r, v } = page.ship!;
    const { mu } = defs.bodies[bodyId]!;
    // At the top of an orbit that has its lowest point 60 km up.
    const top = v3.len(r);
    const low = top - page.snapshot.readouts.altitudeAsl + 60_000;
    const level = v3.normalize(v3.cross(v3.cross(r, v), r));
    page.session.debug.setVesselState(id, bodyId, r, v3.scale(level, Math.sqrt(mu * (2 / top - 2 / (top + low)))));
    page.run(1);
    page.follow(900, { stop: inOrbit });
    expect(page.story.some((x) => /dips into the air/.test(x.card.text))).toBe(true);
    expect(page.snapshot.readouts.periapsisAltitude).toBeGreaterThan(115_000);
    expect(page.snapshot.readouts.throttle).toBe(0);
  }, 120_000);
});
