/**
 * A ship that comes apart on the way up, with a stage left that still reaches orbit: the card says so, its keys fly the
 * piece there, and it then says that the ship is in orbit.
 */
import { expect, it } from 'vitest';
import { createFlightAssist, keysOfAct } from '@/app/assist';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { DEFAULT_BINDINGS } from '@/input';
import { FlightLossWatch } from '@/pilot/flightLoss';
import { LaunchGuide } from '@/pilot/launchGuide';
import { createSession } from '@/session';
import { fleetTerrain } from '../fleet/flights';
import { Novice } from '../pilot/novice';

const TICK = 1 / 30;

it('what is left of a ship flies on to orbit by the keys of the card', async () => {
  const library = await loadDefs(fsDefSource('data/defs'));
  // An upper stage whose own engine tears it from its payload.
  const stage = library.parts['azimuth-s2']!;
  const defs = { ...library, parts: { ...library.parts, [stage.id]: { ...stage, joint: { ...stage.joint, maxAccelG: 7 } } } };
  const session = createSession(defs, 'fleet-azimuth-pathfinder', { terrain: fleetTerrain(defs) });
  await session.ready;
  const loss = new FlightLossWatch(defs.bodies);
  const assist = createFlightAssist({ defs, session, bindings: DEFAULT_BINDINGS, storage: null, notify: () => {}, damage: () => loss.damage, setThrottle: () => {}, stores: () => session.stores });
  const guide = new LaunchGuide();
  // Upper stage: neither steered nor eased, until the ship breaks. From there the hand has only the keys the card shows.
  const novice = new Novice({
    update(s) {
      const advice = guide.update(s);
      if (!advice?.act) return advice;
      const heard = loss.damage ? JSON.stringify(assist.card?.key) === JSON.stringify(keysOfAct(DEFAULT_BINDINGS, advice.act)) : s.staging.nextStage < 2 || (advice.step !== 'ease' && advice.act.kind !== 'steer');
      return heard ? advice : { ...advice, act: null };
    },
  });
  const said: string[] = [];
  for (let t = 0; t < 1500 && assist.card?.tone !== 'done'; t += TICK) {
    const s = session.snapshot();
    loss.update(s);
    assist.update(s, TICK, true);
    expect(s.mission.failed).toBe(false);
    if (loss.damage && assist.card && said.at(-1) !== assist.card.title) {
      if (said.length === 0) {
        expect(assist.card).toMatchObject({ tone: 'warn', again: true });
        expect(assist.card.text).toMatch(/^Broke up: 7 g .*can still reach orbit/);
      }
      said.push(assist.card.title);
    }
    session.setControls(novice.update(s, session.commands));
    session.advance(TICK);
  }
  expect(said[0]).toBe('The ship has come apart');
  expect(said.slice(-2)).toEqual(['Cut the engines', 'You are in orbit']);
  expect(session.snapshot().readouts.periapsisAltitude).toBeGreaterThan(150_000);
}, 180_000);
