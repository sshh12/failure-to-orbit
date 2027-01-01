/** The ground of the place a player goes to (src/app/start/firmGround.ts): every place has one, and a line that fails is asked again. */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createFirmGround } from '@/app/start/firmGround';
import type { DefLibrary } from '@/core/contracts/defs';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { DEG } from '@/core/math/scalar';
import { firmSpotNear, firmSpotOf, groundPackOf, type GroundRings } from '@/core/packs';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { writePack } from '../../../tools/pack/writePack';
import { ringsContent } from '../../support/firmPlace';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it('there is ground for every pad and for every place people come in at', () => {
  for (const site of Object.values(defs.sites)) for (const pad of padsOf(site)) {
    const { latDeg, lonDeg } = padLocationOf(site, pad.id);
    expect(firmSpotNear(defs, site.bodyId, latLonToDir(latDeg * DEG, lonDeg * DEG), 1), `${site.id}/${pad.id}`).not.toBeNull();
  }
  const places = Object.keys(defs.world!.places);
  expect(places.length).toBeGreaterThan(0);
  for (const id of places) expect(firmSpotOf(defs, id), id).not.toBeNull();
});

it('a place asked for on a bad line is asked for again until it is there, and then never again', async () => {
  const spot = firmSpotOf(defs, Object.keys(defs.world!.places)[0]!)!;
  const file = writePack(groundPackOf(spot), [ringsContent(defs, spot.body, spot.dir, () => 7)], { looks: {}, ground: '' });
  const answers = [() => Promise.reject(new TypeError('no line')), () => Promise.resolve(new Response('', { status: 503 })), () => Promise.resolve(new Response(new Uint8Array(file.file)))];
  const asked: string[] = [];
  const came: GroundRings[] = [];
  const ground = createFirmGround(defs, { terrain: undefined as never, standOn: (place) => void came.push(place) }, (address) => (asked.push(address), answers.shift()!()), { [groundPackOf(spot)]: { hash: 'abc' } });
  // (Once a frame, as the page asks for where somebody is.)
  for (let s = 0; s < 30; s += 0.1) {
    ground.under(spot.body, spot.dir);
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(asked).toEqual(Array(3).fill('/pack/abc.pack'));
  expect(came).toHaveLength(1);
  expect(came[0]!.heightAt(spot.dir)).toBeCloseTo(7, 1);
});
