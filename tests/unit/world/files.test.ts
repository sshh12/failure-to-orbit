import { describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { PlaceDef, RosterEntry } from '@/core/contracts/things';
import { fsDefSource } from '@/core/defs/fsSource';
import { hashLibrary } from '@/core/defs/hash';
import { loadDefs, type DefSource } from '@/core/defs/loader';
import type { WorldFiles } from '@/core/defs/world';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { DEG, FILES, PORT, R, labDefs, plan } from './lab';

const entry = (f: WorldFiles, id: string): RosterEntry => f.rosters['port']!.entries.find((e) => e.id === id)!;
const place = (f: WorldFiles, id: string): PlaceDef => f.places[id] as PlaceDef;
const more = (f: WorldFiles, e: Partial<RosterEntry>): void => void f.rosters['port']!.entries.push({ ...entry(f, 'carts-ashore'), id: 'more', ...e } as RosterEntry);

describe('a mistake in the files of the world', () => {
  const mistakes: [string, (f: WorldFiles, lib: DefLibrary) => void, RegExp][] = [
    ['a route on a body without a sea', (f) => void (f.routes['loop']!.body = 'dry'), /^routes\/loop\.json: "dry" has no sea/],
    ['two corners', (f) => void f.routes['loop']!.points.splice(2), /^routes\/loop\.json: .*three corners/],
    ['turns that do not fit between the corners', (f) => void (f.routes['loop']!.turnRadius = 1600), /^routes\/loop\.json: the turns at points\[\d\] and points\[\d\] need/],
    ['a line that goes back on itself', (f) => void (f.routes['loop']!.points[2] = { site: 'port', east: 3001, north: 1400 }), /^routes\/loop\.json: the line goes back on itself/],
    ['a corner off the globe', (f) => void (f.routes['loop']!.points[0] = { lat: 91, lon: 0 }), /^routes\/loop\.json: points\[0\] needs/],
    ['a corner from a site nobody knows', (f) => void (f.routes['loop']!.points[0] = { site: 'prot', east: 0, north: 0 }), /^routes\/loop\.json: points\[0\] names the unknown site "prot"/],
    ['an unknown route', (f) => void (entry(f, 'ferry-1').home = { route: 'lop', speed: 5 }), /^rosters\/port\.json: "ferry-1": unknown route "lop"/],
    ['a cart that sails', (f) => void (entry(f, 'ferry-1').vehicle = 'cart'), /"ferry-1": a "ground" cannot keep a route at sea/],
    ['a ship that lies still on her route', (f) => void (entry(f, 'ferry-1').home = { route: 'loop', speed: 0 }), /"ferry-1": "home\.speed"/],
    ['a stand the deck does not have', (f) => void (entry(f, 'carts-aboard').home = { on: 'ferry-1', spots: ['stand-9'] }), /"carts-aboard": "ferry" has no stand "stand-9"/],
    ['a lane used as a stand', (f) => void (entry(f, 'carts-aboard').home = { on: 'ferry-1', spots: ['spine'] }), /no stand "spine"/],
    ['a cart on a stand for jets', (_f, lib) => void (lib.parts['hull']!.form!.drive.find((d) => d.id === 'stand-1')!.accepts = ['aircraft']), /"carts-aboard": the stand "stand-1" of "ferry" is for aircraft and not for a "ground"/],
    ['two things on one stand', (f) => more(f, { home: { on: 'ferry-1', spots: ['stand-2'] } }), /"more": "carts-aboard" stands at "ferry-1\/stand-2" already/],
    ['two rows of things in one place', (f) => more(f, {}), /"more": "carts-ashore" stands at "slope" already/],
    ['more things than spots', (f) => void (entry(f, 'carts-ashore').home = { at: 'slope', count: 3 }), /"slope" has 2 spots and not 3/],
    ['an id twice', (f) => more(f, { id: 'dinghy-1' }), /"dinghy-1": another entry has this id/],
    ['an id that cannot name a craft', (f) => more(f, { id: 'cart#1' }), /entries\[5\] needs an "id"/],
    ['something on several things', (f) => more(f, { home: { on: 'carts-ashore', spots: ['x'] } }), /"more": "carts-ashore" is several things/],
    ['a thing on itself', (f) => void (entry(f, 'ferry-1').home = { on: 'ferry-1', spots: ['stand-1'] }), /"ferry-1" would stand on itself/],
    ['a misspelt field', (f) => void ((entry(f, 'ferry-1') as unknown as Record<string, unknown>)['sigth'] = 3), /has no field "sigth"/],
    ['a place on a ship nobody knows', (f) => void (place(f, 'deck').frame = { roster: 'ferry-2' }), /^places\/deck\.json: no roster has an entry "ferry-2"/],
    ['fallbacks in a circle', (f) => void (place(f, 'quay').fallback = 'deck'), /^places\/(deck|quay)\.json: its fallbacks must come to an end/],
    ['an unknown fallback', (f) => void (place(f, 'hop').fallback = 'pier'), /^places\/hop\.json: unknown place "pier"/],
    ['people who stand in each other', (f) => void (place(f, 'deck').spots.spacing = 0.5), /^places\/deck\.json: "spots\.spacing"/],
    ['a place for nobody known', (f) => void ((place(f, 'deck') as { for: string }).for = 'friends'), /^places\/deck\.json: "for"/],
  ];
  it.each(mistakes)('%s is refused, and the file named', (_what, change, says) => {
    expect(() => labDefs(change)).toThrow(says);
  });

  it('is told by the loader', async () => {
    const real = fsDefSource();
    const source: DefSource = { list: async () => [...(await real.list()), 'places/nowhere.json'], read: async (f) => (f === 'places/nowhere.json' ? { ...FILES.places['quay'], id: 'nowhere', frame: { body: 'vulcan', lat: 0, lon: 0 } } : real.read(f)) };
    await expect(loadDefs(source)).rejects.toThrow(/places\/nowhere\.json.*unknown body "vulcan"/);
  });
});

describe('a layout given from a site', () => {
  it('lies so many metres east and north of it', () => {
    const { frame } = labDefs().world!.places['quay']!;
    const { lat, lon } = frame as { lat: number; lon: number };
    const at = plan(dirFromLatLon(lat * DEG, lon * DEG));
    expect(Math.hypot(at.e - 200, at.n)).toBeLessThan(0.005);
  });

  it('goes with the site to another coast', () => {
    const spread = (at?: typeof PORT): { quay: Vec3; corners: number[] } => {
      const { places, routes } = labDefs(undefined, at).world!;
      const dir = ({ lat, lon }: { lat: number; lon: number }): Vec3 => dirFromLatLon(lat * DEG, lon * DEG);
      const quay = dir(places['quay']!.frame as { lat: number; lon: number });
      return { quay, corners: routes['loop']!.points.map((p) => R * v3.dist(dir(p), quay)) };
    };
    const there = { lat: -33.9, lon: 151.2 };
    const here = spread();
    const moved = spread(there);
    expect(R * v3.dist(moved.quay, dirFromLatLon(there.lat * DEG, there.lon * DEG))).toBeCloseTo(200, 1);
    moved.corners.forEach((d, i) => expect(d).toBeCloseTo(here.corners[i]!, 1));
  });
});

describe('a roster whose vehicles are not built yet', () => {
  it('has the rest of the world in place, and says what waits for what', () => {
    const { roster, places, waiting } = labDefs((f) => void (entry(f, 'ferry-1').vehicle = 'liner')).world!;
    expect(waiting).toEqual({ 'ferry-1': 'the vehicle "liner"', 'carts-aboard': '"ferry-1"', deck: '"ferry-1"' });
    expect(Object.keys(roster).sort()).toEqual(['carts-ashore', 'dinghy-1', 'hopper-1']);
    expect(places['deck']).toBeUndefined();
    expect(places['quay']).toBeDefined();
  });

  it('sends people past a place that waits', () => {
    const { places } = labDefs((f) => {
      entry(f, 'ferry-1').vehicle = 'liner';
      place(f, 'hop').fallback = 'deck';
    }).world!;
    expect(places['hop']!.fallback).toBe('quay');
  });
});

describe('the world that is shipped', () => {
  let defs: DefLibrary;
  it('is in order, and waits for nothing but the vehicles that are being built', async () => {
    defs = await loadDefs(fsDefSource());
    const { routes, places, waiting } = defs.world!;
    expect(Object.keys(routes).length).toBeGreaterThan(0);
    expect(Object.keys(places).length).toBeGreaterThan(0);
    const coming = new Set(['fleet-carrier', 'carrier-jet', 'utility-plane', 'rescue-boat', 'jeep'].map((v) => `the vehicle "${v}"`));
    for (const [id, what] of Object.entries(waiting)) if (what.startsWith('the vehicle')) expect(coming, `${id} waits for ${what}`).toContain(what);
  });

  it('is part of what a page and its server must agree on', () => {
    const other = { ...defs, world: { ...defs.world!, routes: {} } };
    expect(hashLibrary(other)).not.toBe(hashLibrary(defs));
  });
});
