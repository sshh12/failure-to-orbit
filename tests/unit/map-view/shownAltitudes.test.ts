/**
 * The altitudes the map shows are above the body's TRUE (flattened) surface (the condition of the second review
 * of solar-system-sim for switching the other bodies on; its finding 4).
 *
 * A marker states its altitude twice: `altitude`, above the body's reference radius (a planner's number), and
 * `altitudeAsl`, as a pilot is shown it (an apsis as src/core/defs/heights.ts counts it, any other point above the
 * surface under it); the entry marker states its vacuum periapsis both ways too. The labels and the hover
 * details show the `Asl` members and nothing else. The reviewer's cases, as markers that carry both (the numbers
 * of data/staged/bodies/jupiter.json):
 *   the apsides of an equatorial circle 774 km above the surface: `altitude` says 2,355 km;
 *   the periapsis of a pass 974 km over the pole: `altitude` says -2,083 km;
 *   an entry over the pole: the marker lies at the top of the air, 474 km up; `altitude` says -2,583 km.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { PointerState } from '@/core/contracts/controls';
import type { BodyDef, DefLibrary } from '@/core/contracts/defs';
import type { Marker, Patch, SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { homeBodyId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim, type FakeScene } from '@/core/fakes/fakeSim';
import { v3 } from '@/core/math/vec3';
import { MapController } from '@/map/controller';
import { formatDistance, formatTimeTo, GROUP, MINUS } from '@/map/format';
import { markerLabels } from '@/map/labels';
import type { MarkerItem } from '@/map/scene';
import { orbitCamera } from '@/map/testing/camera';
import { createSyntheticFixture } from '@/map/testing/syntheticSnapshots';

const KM = 1000;
/** Jupiter: its reference radius, the spheroid of its shape and the top of its air above that spheroid, m. */
const JUPITER = { radius: 69_911 * KM, equatorial: 71_492 * KM, polar: 66_854 * KM, airTop: 473_784 };
const CSS: [number, number] = [1280, 720];

let shipped: DefLibrary;
let defs: DefLibrary;
let snapshot: SimSnapshot;

beforeAll(async () => {
  shipped = await loadDefs(fsDefSource());
  const home = shipped.bodies[homeBodyId(shipped)]!;
  const jupiter: BodyDef = { ...home, id: 'jupiter', name: 'Jupiter', radius: JUPITER.radius, shape: { equatorialRadius: JUPITER.equatorial, polarRadius: JUPITER.polar }, ocean: null };
  defs = { ...shipped, bodies: { ...shipped.bodies, jupiter } };
  snapshot = createFakeSim(shipped, { scene: 'lowOrbit' }).snapshot();
});

/** The texts with plain spaces and a plain minus, to read them here. */
const n = (s: string): string => s.replaceAll(GROUP, ' ').replaceAll(MINUS, '-');

/** A point at the distance `r` from Jupiter's centre over the equator or over a pole: both of its altitudes. */
const pointAt = (r: number, over: 'equator' | 'pole'): { altitude: number; altitudeAsl: number } => ({ altitude: r - JUPITER.radius, altitudeAsl: r - (over === 'equator' ? JUPITER.equatorial : JUPITER.polar) });

/** The label and the hover details of a marker of Jupiter, as the map's scene asks for them. */
function labelOf(kind: Marker['kind'], fields: Partial<Marker>): { label: string[]; details: string[]; all: string } {
  const marker: Marker = { kind, ut: snapshot.ut + 600, bodyId: 'jupiter', r: { x: JUPITER.equatorial, y: 0, z: 0 }, ...fields };
  const item = { kind, marker, patchKey: { list: 'current', index: 0 } } as unknown as Omit<MarkerItem, 'label' | 'details'>;
  const out = markerLabels.markerLabel(item, { snapshot, defs });
  const label = out.label.map(n);
  const details = out.details.map(n);
  return { label, details, all: [...label, ...details].join(' | ') };
}

describe('the times the map shows', () => {
  it('a place of an orbit that the craft has passed is told with the next time it comes there; a place it will not come to again keeps its time', () => {
    const [ut, conic] = [snapshot.ut, snapshot.patches.current[0]!.conic];
    const said = (kind: Marker['kind'], endReason: Patch['endReason']): string => {
      const { r } = snapshot.patches.current[0]!.markers.find((m) => m.kind === 'apoapsis')!;
      const marker: Marker = { kind, ut: ut - 700, bodyId: snapshot.patches.current[0]!.bodyId, r, altitudeAsl: 3e5, value: 1e6 };
      const patch: Patch = { ...snapshot.patches.current[0]!, tStart: ut - 1200, tEnd: ut - 1200 + conic.period!, endReason, markers: [marker] };
      const map = new MapController(shipped);
      map.setActive(true);
      const s: SimSnapshot = { ...snapshot, patches: { current: [patch], planned: [] } };
      map.frame(s, orbitCamera(v3.zero(), 0, 1, 3e7), CSS);
      return n(map.currentScene!.markers.find((m) => m.kind === kind)!.label[1]!);
    };
    for (const kind of ['periapsis', 'apoapsis', 'ascendingNode'] as const) {
      expect(said(kind, 'closed'), kind).toBe(n(formatTimeTo(conic.period! - 700)));
      expect(said(kind, 'soiExit'), kind).toBe(n(formatTimeTo(-700)));
    }
    expect(said('closestApproach', 'closed')).toBe(n(formatTimeTo(-700)));
  });
});

describe('the altitudes the map shows are above the true surface of an oblate body', () => {
  it('the apsides of the equatorial circle 774 km above Jupiter are labelled 774 km, not the 2,355 km above its reference radius', () => {
    const at = pointAt(JUPITER.equatorial + 774 * KM, 'equator');
    expect(at).toEqual({ altitude: 2355 * KM, altitudeAsl: 774 * KM });
    for (const [kind, short] of [
      ['periapsis', 'Pe'],
      ['apoapsis', 'Ap'],
    ] as const) {
      const l = labelOf(kind, at);
      expect(l.label[0]).toBe(`${short} 774.0 km`);
      expect(l.details).toContain('Altitude 774.0 km (Jupiter)');
      expect(l.all).not.toMatch(/2 355/);
    }
  });

  it('the periapsis of a pass 974 km over the pole is labelled 974 km, not 2,083 km below the reference sphere', () => {
    const at = pointAt(JUPITER.polar + 974 * KM, 'pole');
    expect(at).toEqual({ altitude: -2083 * KM, altitudeAsl: 974 * KM });
    const l = labelOf('periapsis', at);
    expect(l.label[0]).toBe('Pe 974.0 km');
    expect(l.details).toContain('Altitude 974.0 km (Jupiter)');
    // (no altitude below zero anywhere: "-2 083.0 km" was the old label)
    expect(l.all).not.toMatch(/2 083|-\d/);
  });

  it('an entry over the pole lies at the top of the air, and its vacuum periapsis is below the surface under it', () => {
    // The interface over the pole, and a vacuum periapsis 300 km below the surface there.
    const at = pointAt(JUPITER.polar + JUPITER.airTop, 'pole');
    const vacuum = pointAt(JUPITER.polar - 300 * KM, 'pole');
    expect(at.altitude).toBe(-2_583_216);
    expect(vacuum.altitude).toBe(-3357 * KM);
    const l = labelOf('atmosphereEntry', { ...at, value: 47_000, flightPathAngle: -0.1, vacuumPeriapsisAltitude: vacuum.altitude, vacuumPeriapsisAltitudeAsl: vacuum.altitudeAsl, latitude: Math.PI / 2 - 0.01, longitude: 0 });
    expect(l.details).toContain('Interface altitude 473.8 km');
    expect(l.details).toContain(`Interface altitude ${n(formatDistance(JUPITER.airTop, 'altitude'))}`);
    expect(l.details).toContain('Vacuum periapsis -300.0 km');
    expect(l.all).not.toMatch(/2 583|3 357/);
    // The ground point of the entry says the same in its details.
    const ground = labelOf('entrySurface' as Marker['kind'], { ...at, value: 47_000, vacuumPeriapsisAltitude: vacuum.altitude, vacuumPeriapsisAltitudeAsl: vacuum.altitudeAsl });
    expect(ground.details).toContain('Interface altitude 473.8 km');
    expect(ground.all).not.toMatch(/2 583|3 357/);
  });

  it('a marker that states only the reference-radius altitude shows no altitude at all: never the wrong one', () => {
    const l = labelOf('periapsis', { altitude: 2355 * KM });
    expect(l.label[0]).toBe('Pe');
    expect(l.all).not.toMatch(/km/);
    const entry = labelOf('atmosphereEntry', { altitude: -2_583_216, vacuumPeriapsisAltitude: -3357 * KM, value: 47_000 });
    expect(entry.all).not.toMatch(/Interface altitude|Vacuum periapsis/);
  });

  it('every producer of the presentation states the shown altitude beside the other, equal to it on its spheres', () => {
    const snapshots: [string, SimSnapshot][] = [
      ['synthetic fixture', createSyntheticFixture(shipped).snapshot],
      ['synthetic fixture with correction nodes', createSyntheticFixture(shipped, { correctionNodes: 3 }).snapshot],
    ];
    for (const scene of ['pad', 'ascent', 'lowOrbit', 'translunar', 'lunarOrbit', 'lunarSurface', 'reentry', 'chutes'] as const satisfies readonly FakeScene[]) {
      snapshots.push([`fake ${scene}`, createFakeSim(shipped, { scene }).snapshot()]);
    }
    let withAltitude = 0;
    let entries = 0;
    for (const [name, s] of snapshots) {
      for (const p of [...s.patches.current, ...s.patches.planned]) {
        for (const m of p.markers) {
          if (m.altitude !== undefined) {
            withAltitude++;
            expect(m.altitudeAsl, `${name}: ${m.kind} states altitude ${m.altitude}`).toBe(m.altitude);
          } else expect(m.altitudeAsl, `${name}: ${m.kind}`).toBeUndefined();
          if (m.vacuumPeriapsisAltitude !== undefined) {
            entries++;
            expect(m.vacuumPeriapsisAltitudeAsl, `${name}: ${m.kind}`).toBe(m.vacuumPeriapsisAltitude);
          }
        }
      }
      expect(s.readouts.apoapsisAltitudeAsl, name).toBe(s.readouts.apoapsisAltitude);
      expect(s.readouts.periapsisAltitudeAsl, name).toBe(s.readouts.periapsisAltitude);
    }
    expect(withAltitude).toBeGreaterThan(10);
    expect(entries).toBeGreaterThan(0);
  });

  it('the hover text of the active vessel states the altimeter\'s altitude', () => {
    const sim = createFakeSim(shipped, { scene: 'lowOrbit' });
    // (Ten minutes on: the vessel has left the apsis marker that the fake's circular orbit puts where it started.)
    for (let i = 0; i < 600; i++) sim.advance(1);
    const s0 = sim.snapshot();
    const active = s0.vessels.find((v) => v.id === s0.activeVesselId)!;
    const aboveSphere = v3.len(active.r) - shipped.bodies[active.bodyId]!.radius;
    // An altimeter that reads otherwise than the height above the reference sphere, as it does over a bulge.
    const s: SimSnapshot = { ...s0, readouts: { ...s0.readouts, altitudeAsl: aboveSphere - 61_000 } };
    const map = new MapController(shipped);
    map.setActive(true);
    const cam = orbitCamera(v3.zero(), 0, 1, 3e7);
    const pointer = (x: number, y: number): PointerState => ({ x, y, dx: 0, dy: 0, buttons: 0, pressed: false, released: false, doubleClick: false, wheel: 0, shift: false, ctrl: false, alt: false, overUi: false });
    map.update(s, cam, sim.commands, pointer(1, 1), CSS);
    map.frame(s, cam, CSS);
    const icon = map.currentScene!.vessels.find((v) => v.active)!;
    map.update(s, cam, sim.commands, pointer(icon.x, icon.y), CSS);
    const list = map.frame(s, cam, CSS)!;
    const texts = [...list.texts[0], ...list.texts[1]].map((t) => t.text);
    expect(texts, texts.join(' | ')).toContain(`Altitude ${formatDistance(aboveSphere - 61_000, 'altitude')}`);
    expect(texts).not.toContain(`Altitude ${formatDistance(aboveSphere, 'altitude')}`);
  });
});
