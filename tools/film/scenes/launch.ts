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
/** The film shows the lift-off on the watcher's page, and the way up from so long after it on the pilot's, s (films/launch.json). */
const SEEN_BY_WATCHER_S = 16;
/** Pictures a second of the page the film does not show at the moment, so that the other one has the computer: two at full pace in the smoke of a launch both stutter. */
const RESTING = 6;
/** The autopilot takes about seven minutes. */
const LONGEST_S = 13 * 60;

const bodies = path.resolve('data', 'defs', 'bodies');
const radii = Object.fromEntries(fs.readdirSync(bodies).filter((f) => /^[a-z]+\.json$/.test(f)).map((f) => JSON.parse(fs.readFileSync(path.join(bodies, f), 'utf8')) as { id: string; radius: number }).map((b) => [b.id, b.radius]));

const launch: Scene = async ({ base, camera, mark, wait }) => {
  const tower = await camera('tower');
  await openTitle(tower.page, base, '&hud=0');
  await toPad(tower.page, WATCHER);
  await tower.rest(RESTING);

  const pilot = await camera('pilot');
  await openTitle(pilot.page, base);
  await pilot.roll();
  await wait(4);
  mark('the pilot enters');
  await toPad(pilot.page, PILOT);
  mark('on the pad');
  await wait(8);

  await tower.rest(null);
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
    const b = window.__app!.brief();
    return b.situation === 'orbiting' && b.throttle === 0;
  });
  const flies = (): Promise<boolean> => pilot.page.evaluate(() => window.__app!.brief().situation === 'flying');
  // (The engines light first, and the film goes over to the watcher two seconds later.)
  await wait(2.5);
  await pilot.rest(RESTING);
  while (!(await flies()) && Date.now() - began < 60_000) await wait(0.1);
  // (The film runs fast from there on: the seconds the pilot's camera takes to be at full pace again are not seen.)
  await wait(SEEN_BY_WATCHER_S - 1);
  await pilot.rest(null);
  await wait(4);
  await tower.rest(RESTING);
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
