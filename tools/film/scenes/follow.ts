/**
 * A camera on the ground that follows somebody else's ship: a page that watches turns its own view to where the server says the
 * ship is, picture by picture, with a longer lens the farther it goes. Nothing in the world is touched by it.
 */
import type { Page } from '@playwright/test';
import type {} from '../../../src/app/testHooks';

export interface Tripod {
  /** Whose ship. */
  callsign: string;
  /** How far from it the camera stands, m, how high over the ground, m, and how far off the line to the Sun, degrees: behind the camera at 0. */
  distance: number;
  height: number;
  offSun: number;
  /** Metres of the world from the lower to the upper edge of the picture, at the ship: at first, and when it has gone far. */
  near: number;
  far: number;
  /** Radii of the bodies, m, as the definitions have them. */
  radii: Record<string, number>;
}

/** Stands until the page is closed; resolves when the ship is in the picture. */
export async function followShip(page: Page, tripod: Tripod): Promise<void> {
  await page.evaluate((o) => {
    type V = { x: number; y: number; z: number };
    const DEG = Math.PI / 180;
    const dot = (a: V, b: V): number => a.x * b.x + a.y * b.y + a.z * b.z;
    const unit = (a: V): V => { const l = Math.sqrt(dot(a, a)); return { x: a.x / l, y: a.y / l, z: a.z / l }; };
    const sum = (a: V, ka: number, b: V, kb: number): V => ({ x: a.x * ka + b.x * kb, y: a.y * ka + b.y * kb, z: a.z * ka + b.z * kb });
    /** Turned back by a body's orientation: from the root axes into the body's own. */
    const intoBody = (q: V & { w: number }, v: V): V => {
      const u = { x: -q.x, y: -q.y, z: -q.z };
      const t = { x: 2 * (u.y * v.z - u.z * v.y), y: 2 * (u.z * v.x - u.x * v.z), z: 2 * (u.x * v.y - u.y * v.x) };
      return { x: v.x + q.w * t.x + u.y * t.z - u.z * t.y, y: v.y + q.w * t.y + u.z * t.x - u.x * t.z, z: v.z + q.w * t.z + u.x * t.y - u.y * t.x };
    };
    const place = (v: V, radius: number): { latDeg: number; lonDeg: number; alt: number } => { const r = Math.sqrt(dot(v, v)); return { latDeg: Math.asin(v.z / r) / DEG, lonDeg: Math.atan2(v.y, v.x) / DEG, alt: r - radius }; };
    let eye: { bodyId: string; latDeg: number; lonDeg: number; at: V } | null = null;
    const w = window as unknown as { __following: boolean };
    const turn = (): void => {
      requestAnimationFrame(turn);
      const s = window.__test!.state();
      const ship = s?.vessels.find((v) => v.crafts.some((c) => c.ownerCallsign === o.callsign && c.commandPart !== null));
      const body = ship && s?.bodies.find((b) => b.id === ship.bodyId);
      const radius = ship ? o.radii[ship.bodyId] : undefined;
      if (!ship || !body || radius === undefined) return;
      const at = intoBody(body.qFixedToRoot, ship.r);
      if (!eye) {
        const up = unit(at);
        const sun = intoBody(body.qFixedToRoot, body.sunDir);
        const flat = unit(sum(sun, 1, up, -dot(sun, up)));
        const side = { x: up.y * flat.z - up.z * flat.y, y: up.z * flat.x - up.x * flat.z, z: up.x * flat.y - up.y * flat.x };
        const from = sum(at, 1, sum(flat, Math.cos(o.offSun * DEG), side, Math.sin(o.offSun * DEG)), o.distance);
        eye = { bodyId: ship.bodyId, ...place(from, radius), at: from };
      }
      const to = sum(at, 1, eye.at, -1);
      const distance = Math.sqrt(dot(to, to));
      const reach = Math.min(1, Math.max(0, Math.log(distance / o.distance) / Math.log(40)));
      const height = o.near * (o.far / o.near) ** reach;
      window.__test!.setCinema!({ fov: Math.min(60, Math.max(1, (2 * Math.atan(height / 2 / distance)) / DEG)), anchor: { bodyId: eye.bodyId, latDeg: eye.latDeg, lonDeg: eye.lonDeg, height: o.height, aim: place(at, radius), vesselShare: 0 } });
      w.__following = true;
    };
    turn();
  }, tripod);
  await page.waitForFunction(() => (window as unknown as { __following?: boolean }).__following === true, undefined, { timeout: 60_000, polling: 200 });
}
