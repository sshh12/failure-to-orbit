import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { DriveDef } from '@/core/contracts/form';
import type { Strip } from '@/core/contracts/plan';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { v3, type Vec3 } from '@/core/math/vec3';
import { directed, holdShortLines, joinLanes, lengthOf, pointAt, stripsOfSite, stripsOfVehicle, upFromGround, type GroundStrip, type LaneNet } from '@/sim/world/strips';
import { bodyStrips, locate, padSource, stripPoint } from '@/terrain/earthworks';
import { DECK, DEG, R, labDefs, plan } from './lab';

const deckUp = (): Vec3 => v3.unitZ();
const lane = (id: string, width: number, ...axis: [number, number, number?][]): Strip => ({ id, role: 'lane', axis: axis.map(([x, y, z = 0]) => ({ x, y, z })), width, aim: 0, glide: 0 });

/** Metres of the shortest way over the net between two points of it; Infinity = there is none. */
function way(net: LaneNet, from: Vec3, to: Vec3): number {
  const at = (p: Vec3): number => net.places.findIndex((q) => v3.dist(p, q) < 1.5);
  const dist = net.places.map(() => Infinity);
  dist[at(from)] = 0;
  for (let i = 0; i < net.places.length; i++) for (const r of net.runs) for (const [a, b] of [[r.from, r.to], [r.to, r.from]] as const) dist[b] = Math.min(dist[b]!, dist[a]! + r.length);
  return dist[at(to)]!;
}

describe('the strips of a site', () => {
  const defs = labDefs();
  const strips = stripsOfSite(defs.bodies['home']!, defs.sites['port']!);
  const by = (id: string): GroundStrip => strips.find((s) => s.id === id)!;

  it('a runway is landed on from either end, at the heights its ends have', () => {
    const { axis, role, width, glide, aim } = by('field');
    expect(role).toBe('landing');
    expect(width).toBe(40);
    expect(glide / DEG).toBeCloseTo(3, 9);
    expect(aim).toBe(150);
    expect(lengthOf(axis)).toBeCloseTo(900, 0);
    expect(v3.len(axis[0]!) - R).toBeCloseTo(30, 6);
    expect(v3.len(axis[1]!) - R).toBeCloseTo(36, 6);
    const [from, to] = axis.map((p) => plan(v3.normalize(p)));
    expect(Math.atan2(to!.e - from!.e, to!.n - from!.n) / DEG).toBeCloseTo(70, 3);
    const other = directed(by('field'), 'end').axis;
    expect(other).toEqual([axis[1], axis[0]]);
    expect(by('field').axis).toBe(axis);
  });

  it('says of a road without stated heights that the ground is to be asked, and names it after its pad', () => {
    expect(by('taxi').levelled).toBe(true);
    expect(by('b/ring')).toMatchObject({ role: 'lane', width: 6, levelled: false });
    expect(v3.len(by('b/ring').axis[0]!) - R).toBeCloseTo(55, 6);
    expect(strips.map((s) => s.id)).not.toContain('yard');
  });

  it('whoever leaves the runway comes to the shore road, and stops short of the runway on the way back', () => {
    const net = joinLanes(strips, upFromGround);
    const taxi = by('taxi').axis;
    const shore = by('shore').axis;
    expect(way(net, taxi[taxi.length - 1]!, shore[shore.length - 1]!)).toBeCloseTo(lengthOf(taxi) + lengthOf(shore), 3);
    const lines = holdShortLines(strips, 25, upFromGround);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line).toMatchObject({ lane: 'taxi', strip: 'field', end: 'end' });
    const { p } = pointAt(taxi, line!.hold);
    const field = by('field').axis;
    const along = v3.normalize(v3.sub(field[1]!, field[0]!));
    const off = v3.len(v3.reject(v3.reject(v3.sub(p, field[0]!), along), v3.normalize(p)));
    expect(off).toBeGreaterThanOrEqual(45);
    expect(off).toBeLessThan(46);
    const joined = pointAt(field, line!.at).p;
    expect(v3.dist(joined, taxi[taxi.length - 1]!)).toBeLessThan(1);
  });
});

describe('the strips of a deck', () => {
  const strips = stripsOfVehicle(labDefs(), 'ferry');
  const by = (id: string): Strip => strips.find((s) => s.id === id)!;

  it('are those of all its parts, as wide as their floor is on both sides of the line', () => {
    expect(strips.map((s) => `${s.part}/${s.id}`)).toEqual(['hull/wires', 'hull/stand-1', 'hull/stand-2', 'hull/spine', 'hull/to-wires', 'bow/bow-stand']);
    expect(by('spine').width).toBeCloseTo(4, 9);
    expect(by('wires').width).toBeCloseTo(20 * Math.cos(Math.atan2(7, 148)), 1);
    expect(by('wires').aim).toBe(57);
    expect(by('wires').glide / DEG).toBeCloseTo(3.5, 9);
  });

  it('is as wide as its narrowest place, also where its floor bends and is laid in pieces', () => {
    const floor = (id: string, outline: [number, number][], more: Partial<DriveDef> = {}): DriveDef => ({ id, outline: outline.map(([x, y]) => [x, y, DECK]), surface: 'deck', ...more });
    const width = (...drive: DriveDef[]): number => stripsOfVehicle(labDefs((_f, lib) => void lib.parts['bow']!.form!.drive.push(...drive)), 'ferry').find((s) => s.id === 'way')!.width;
    const role = 'lane';
    const straight: DriveDef['axis'] = [[0, 0, DECK], [0, 100, DECK]];
    expect(width(floor('way', [[-10, 0], [10, 0], [1, 100], [-1, 100]], { role, axis: straight }))).toBeCloseTo(2, 9);
    // The ends of an angled deck are cut askew: that makes it no narrower.
    expect(width(floor('way', [[-10, -3], [10, 3], [10, 103], [-10, 97]], { role, axis: straight }))).toBeCloseTo(20, 9);
    const axis: DriveDef['axis'] = [[0, 0, DECK], [0, 50, DECK], [40, 90, DECK]];
    const k = 4 * Math.tan(Math.PI / 8);
    const [left, right]: [number, number][] = [[-4, 50 + k], [4, 50 - k]];
    const e = 2 * Math.SQRT2;
    const first = floor('way', [[-4, 0], [4, 0], right!, left!], { role, axis });
    expect(width(first, floor('way-2', [left!, right!, [40 + e, 90 - e], [40 - e, 90 + e]]))).toBeCloseTo(8, 9);
    expect(width(first, floor('way-2', [left!, right!, [40 + e / 2, 90 - e / 2], [40 - e, 90 + e]]))).toBeCloseTo(4, 9);
  });

  it('are one net by the same rule as those ashore', () => {
    const net = joinLanes(strips, deckUp);
    expect(way(net, by('spine').axis[1]!, by('to-wires').axis[2]!)).toBeCloseTo(120 + lengthOf(by('to-wires').axis), 6);
    const [line] = holdShortLines(strips, 1, deckUp);
    expect(line).toMatchObject({ lane: 'to-wires', strip: 'wires', end: 'end' });
    expect(pointAt(by('to-wires').axis, line!.hold).p.x).toBeGreaterThan(5);
  });
});

describe('lanes that meet', () => {
  it('make one way where they end together, end on each other or cross, and none where one passes over the other', () => {
    const net = joinLanes(
      [
        lane('main', 8, [0, 0], [100, 0]),
        lane('on', 6, [100.4, 0.3], [150, 40]),
        lane('side', 6, [40, 3.5], [40, 60]),
        lane('across', 6, [70, -30], [70, 30]),
        lane('bridge', 6, [20, -30, 5], [20, 30, 5]),
        lane('beside', 6, [0, 9], [30, 9]),
      ],
      deckUp,
    );
    const end = { x: 0, y: 0, z: 0 };
    expect(way(net, end, { x: 150, y: 40, z: 0 })).toBeCloseTo(100 + Math.hypot(49.6, 39.7), 1);
    expect(way(net, end, { x: 40, y: 60, z: 0 })).toBeCloseTo(100, 1);
    expect(way(net, end, { x: 70, y: 30, z: 0 })).toBeCloseTo(100, 6);
    expect(way(net, end, { x: 20, y: 30, z: 5 })).toBe(Infinity);
    expect(way(net, end, { x: 30, y: 9, z: 0 })).toBe(Infinity);
  });

  it('meet as often as they cross', () => {
    const ring = lane('ring', 6, [0, -50], [50, 0], [0, 50], [-50, 0], [0, -49]);
    const net = joinLanes([ring, lane('through', 6, [-80, 5], [80, 5])], deckUp);
    expect(way(net, { x: -80, y: 5, z: 0 }, { x: 80, y: 5, z: 0 })).toBeCloseTo(160, 6);
    expect(net.runs.filter((r) => r.strip === 'through')).toHaveLength(3);
    expect(net.runs.filter((r) => r.strip === 'ring')).toHaveLength(3);
  });
});

describe('where one waits for a runway to be free', () => {
  const runway: Strip = { id: 'runway', role: 'landing', axis: [{ x: 0, y: -500, z: 0 }, { x: 0, y: 500, z: 0 }], width: 40, aim: 150, glide: 0.05 };
  /** Where whoever goes along the lane, and whoever goes against it, waits: x of the points. */
  const waits = (l: Strip, clear = 15): [string, number][] => holdShortLines([runway, l], clear, deckUp).map((h) => [h.end, pointAt(l.axis, h.hold).p.x]);

  it('is on both sides of it where a road crosses it, and not under or over a bridge', () => {
    expect(waits(lane('road', 6, [-200, 0], [200, 0]))).toEqual([['end', -35], ['start', 35]]);
    expect(holdShortLines([runway, lane('road', 6, [-200, 0], [200, 0])], 15, deckUp)[0]!.at).toBeCloseTo(500, 9);
    expect(waits(lane('road', 6, [-200, 0, 6], [200, 0, 6]))).toEqual([]);
  });

  it('is at the end of a lane that stops as far off as one has to, and further back on one that comes nearer', () => {
    expect(waits(lane('taxi', 6, [-200, 0], [-35, 0]))).toEqual([['end', -35]]);
    expect(waits(lane('taxi', 6, [-200, 0], [-25, 0]))).toEqual([['end', -35]]);
    expect(waits(lane('taxi', 6, [-20, 0], [-200, 0]))).toEqual([['start', -35]]);
    expect(waits(lane('taxi', 6, [-200, 0], [-60, 0]))).toEqual([]);
  });

  it('is before each of the places where a road comes onto it, also when it turns round on the paving', () => {
    expect(waits(lane('loop', 6, [-200, 0], [-10, 0], [-10, 80], [-200, 80]))).toEqual([['end', -35], ['start', -35]]);
    expect(waits(lane('twice', 6, [-200, 0], [200, 0], [200, 90], [-200, 90]))).toEqual([['end', -35], ['start', 35], ['end', 35], ['start', -35]]);
  });

  it('is as far off as the way goes where it is never far enough', () => {
    expect(waits(lane('stub', 6, [-30, 0], [-10, 0]))).toEqual([['end', -30]]);
    const both = waits(lane('taxi', 6, [-20, -300], [-50, -270], [-50, 270], [-20, 300]), 80);
    expect(both.map(([end]) => end)).toEqual(['start', 'end']);
    for (const [, x] of both) expect(x).toBeCloseTo(-50, 1);
  });

  it('is nowhere on a lane that only runs beside it', () => {
    expect(waits(lane('beside', 6, [-30, -400], [-30, 400]))).toEqual([]);
  });
});

describe('the roads and runways that are shipped', () => {
  let defs: DefLibrary;
  beforeAll(async () => {
    defs = await loadDefs(fsDefSource());
  });

  it('are followed in the middle of the paving the ground is made of', () => {
    let followed = 0;
    for (const site of Object.values(defs.sites)) {
      const body = defs.bodies[site.bodyId]!;
      const levels = new Map(padsOf(site).map((p) => [padSource(site.id, p.id), padLocationOf(site, p.id).padElevation as number]));
      const paved = new Map(bodyStrips(body, [site], (pad) => levels.get(pad)!).map((s) => [s.source, s]));
      for (const strip of stripsOfSite(body, site)) {
        const [work, pad] = strip.id.split('/').reverse();
        const laid = paved.get(`sites/${site.id}.json${pad ? ` pad "${pad}"` : ''} earthwork "${work}"`)!;
        const { east, north } = laid.frame;
        const length = lengthOf(strip.axis);
        for (let s = 0; s <= length; s += 7) {
          const { p } = pointAt(strip.axis, s);
          const d = v3.normalize(p);
          const at = stripPoint();
          locate(laid, null, v3.dot(d, east) * body.radius, v3.dot(d, north) * body.radius, at);
          expect(Math.abs(at.across), `${strip.id} at ${s} m`).toBeLessThan(0.05);
          if (strip.levelled) expect(Math.abs(v3.len(p) - body.radius - laid.datum() - at.height), `${strip.id} at ${s} m`).toBeLessThan(0.5);
        }
        expect(strip.width).toBe(laid.def.width);
        followed++;
      }
    }
    expect(followed).toBeGreaterThan(0);
  });
});
