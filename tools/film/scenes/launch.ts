/**
 * One player launches to orbit; another stands on the coast and films it. Two cameras: `pilot`, the page that plays, and `tower`,
 * the page that watches.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Scene } from '../studio';
import { openTitle, toPad } from './enter';
import { followShip } from './follow';

const PILOT = { callsign: 'KESTREL-7', vehicle: 'azimuth-pathfinder', pad: 'ka-lae-lc-8', pause: 2 };
const WATCHER = { callsign: 'TERN-3', vehicle: 'azimuth-pathfinder', pad: 'ka-lae-lc-5' };
/** The autopilot takes about seven minutes. */
const LONGEST_S = 13 * 60;

const bodies = path.resolve('data', 'defs', 'bodies');
const radii = Object.fromEntries(fs.readdirSync(bodies).filter((f) => /^[a-z]+\.json$/.test(f)).map((f) => JSON.parse(fs.readFileSync(path.join(bodies, f), 'utf8')) as { id: string; radius: number }).map((b) => [b.id, b.radius]));

const launch: Scene = async ({ base, camera, mark, wait }) => {
  const tower = await camera('tower');
  await openTitle(tower.page, base, '&hud=0');
  await toPad(tower.page, WATCHER);

  const pilot = await camera('pilot');
  await openTitle(pilot.page, base);
  await pilot.roll();
  await wait(4);
  mark('the pilot enters');
  await toPad(pilot.page, PILOT);
  mark('on the pad');

  await followShip(tower.page, { callsign: PILOT.callsign, distance: 620, height: 14, offSun: 70, near: 120, far: 900, radii });
  await tower.page.bringToFront();
  await wait(12);
  await tower.roll();
  await wait(10);
  await pilot.page.bringToFront();
  await wait(4);
  mark('autopilot');
  await pilot.page.keyboard.press('F4');

  const began = Date.now();
  const inOrbit = (): Promise<boolean> => pilot.page.evaluate(() => {
    const r = window.__test!.state()!.readouts;
    return r.periapsisAltitude > 141_000 && r.thrust === 0;
  });
  let far = false;
  while (!(await inOrbit()) && Date.now() - began < LONGEST_S * 1000) {
    await wait(2);
    if (!far && Date.now() - began > 200_000) {
      far = true;
      await tower.cut();
    }
  }
  mark((await inOrbit()) ? 'in orbit' : 'time is up');
  await wait(12);
  await pilot.page.keyboard.press('KeyM');
  mark('map');
  await wait(12);
};

export default launch;
