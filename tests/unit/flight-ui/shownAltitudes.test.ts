/**
 * The apsides a player is shown are above the body's TRUE (flattened) surface (the condition of the second
 * review of solar-system-sim for switching the other bodies on; its finding 4).
 *
 * A snapshot states each apsis twice: above the body's reference radius (`Readouts.apoapsisAltitude`,
 * `periapsisAltitude`: the orbital element's convention, which pilots and planners read) and above the surface
 * of reference under the apsis point (`apoapsisAltitudeAsl`, `periapsisAltitudeAsl`: what the altimeter reads
 * there, and the convention of the air's top). On a sphere the two are equal; on Jupiter they differ by up to
 * 3,057 km. The HUD's orbit block, the MFD's orbit page (its rows and the labels of its diagram) and every
 * judgement that hangs on an apsis ("meets the surface", "inside the air", "an entry") read the second pair.
 *
 * The reviewer's cases, as synthetic snapshots that carry both pairs (the numbers of data/staged/bodies/jupiter.json):
 *   an equatorial circle 774 km above the surface: the old pair says 2,355 km;
 *   a pass 974 km over the pole: the old periapsis says -2,083 km, "below the surface".
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { BodyDef, DefLibrary } from '@/core/contracts/defs';
import type { PatchEndReason, Readouts, SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { homeBodyId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { UI_COLORS } from '@/core/ui/theme';
import { buildMfdPage, createMfdPainter, describeOrbit, formatApsis, NBSP, orbitPhase } from '@/ui';
import { isDescending, isEntering, shownApsides } from '@/ui/model';

const KM = 1000;
/** Jupiter: its reference radius, the spheroid of its shape and the top of its air above that spheroid, m. */
const JUPITER = { radius: 69_911 * KM, equatorial: 71_492 * KM, polar: 66_854 * KM, airTop: 473_784 };

let defs: DefLibrary;
let base: SimSnapshot;

beforeAll(async () => {
  const shipped = await loadDefs(fsDefSource());
  const home = shipped.bodies[homeBodyId(shipped)]!;
  if (!home.atmosphere) throw new Error('the home body of the shipped library has no atmosphere to take the shape of the definition from');
  const jupiter: BodyDef = {
    ...home,
    id: 'jupiter',
    name: 'Jupiter',
    radius: JUPITER.radius,
    shape: { equatorialRadius: JUPITER.equatorial, polarRadius: JUPITER.polar },
    atmosphere: { ...home.atmosphere, simTop: JUPITER.airTop },
    ocean: null,
  };
  defs = { ...shipped, bodies: { ...shipped.bodies, jupiter } };
  const sim = createFakeSim(shipped, { scene: 'lowOrbit' });
  for (let i = 0; i < 30; i++) sim.advance(1 / 60);
  base = sim.snapshot();
});

const n = (s: string): string => s.replaceAll(NBSP, ' ');

/** An apsis at the distance `r` from Jupiter's centre over the equator or over a pole: both of its altitudes. */
const apsisAt = (r: number, over: 'equator' | 'pole'): { old: number; asl: number } => ({ old: r - JUPITER.radius, asl: r - (over === 'equator' ? JUPITER.equatorial : JUPITER.polar) });

/**
 * The fake's vessel in orbit, coasting, about Jupiter on the ellipse with the periapsis at `rp` and the apoapsis
 * at `ra` from the centre, both over the equator or both over the poles (the apsides of an orbit lie opposite
 * each other: the same latitude, mirrored). The read-outs carry both pairs; the current patch is that ellipse.
 */
function orbitAtJupiter(rp: number, ra: number, over: 'equator' | 'pole', more: Partial<Readouts> = {}): SimSnapshot {
  const pe = apsisAt(rp, over);
  const ap = apsisAt(ra, over);
  const a = (rp + ra) / 2;
  const e = (ra - rp) / (ra + rp);
  const patch = base.patches.current[0]!;
  const period = 2 * Math.PI * Math.sqrt((a * a * a) / patch.conic.mu);
  return {
    ...base,
    vessels: base.vessels.map((v) => (v.id === base.activeVesselId ? { ...v, bodyId: 'jupiter' } : v)),
    patches: { current: [{ ...patch, bodyId: 'jupiter', conic: { ...patch.conic, a, e, p: a * (1 - e * e), period } }], planned: [] },
    readouts: {
      ...base.readouts,
      throttle: 0,
      thrust: 0,
      heatFlux: 0,
      verticalSpeed: 0,
      eccentricity: e,
      period,
      timeToApoapsis: period / 4,
      timeToPeriapsis: (3 * period) / 4,
      // above the air on both conventions unless a case says otherwise
      altitudeAsl: Math.max(pe.asl, JUPITER.airTop + 200 * KM),
      apoapsisAltitude: ap.old,
      periapsisAltitude: pe.old,
      apoapsisAltitudeAsl: ap.asl,
      periapsisAltitudeAsl: pe.asl,
      ...more,
    },
  };
}

/** Every text the MFD paints for a page, with the colour it is painted in. */
function painted(s: SimSnapshot, page: 'orbit'): { text: string; color: string }[] {
  const g = globalThis as unknown as { Path2D?: unknown };
  g.Path2D ??= class {};
  const out: { text: string; color: string }[] = [];
  const gradient = { addColorStop: () => undefined };
  const ctx = new Proxy({} as Record<string | symbol, unknown>, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (prop === 'measureText') return (x: string) => ({ width: x.length * 12 });
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => gradient;
      if (prop === 'fillText') return (x: string) => void out.push({ text: n(x), color: String(t['fillStyle']) });
      return () => undefined;
    },
    set(t, prop, value) {
      t[prop] = value;
      return true;
    },
  }) as unknown as OffscreenCanvasRenderingContext2D;
  createMfdPainter().paint(ctx, 1024, 768, page, s, defs);
  return out;
}

describe('the apsides a player is shown are above the true surface of an oblate body', () => {
  it('the equatorial circle 774 km above Jupiter reads 774 km on the HUD and the MFD, not the 2,355 km above its reference radius', () => {
    const r = JUPITER.equatorial + 774 * KM;
    const s = orbitAtJupiter(r, r, 'equator');
    // The snapshot carries both: they differ by the bulge of the equator.
    expect(s.readouts.periapsisAltitude).toBe(2355 * KM);
    expect(s.readouts.periapsisAltitudeAsl).toBe(774 * KM);
    expect(shownApsides(s)).toEqual({ apoapsis: 774 * KM, periapsis: 774 * KM });

    const o = describeOrbit(s);
    expect(n(o.periapsis)).toBe('774.0 km');
    expect(n(o.apoapsis)).toBe('774.0 km');
    expect(o.meetsSurface).toBe(false);
    expect(o.closed).toBe(true);
    // 300 km above the air's top (474 km): an orbit, in the normal tone.
    expect(orbitPhase(s, defs)).toEqual({ show: true, suborbital: false, periapsisTone: 'normal' });

    const rows = buildMfdPage('orbit', s, defs).rows;
    expect(rows.find((x) => x.label === 'Body')!.value).toBe('Jupiter');
    expect(n(rows.find((x) => x.label === 'Apoapsis')!.value)).toBe('774.0 km');
    expect(rows.find((x) => x.label === 'Periapsis')).toMatchObject({ value: o.periapsis, tone: 'accent' });
    // The page as painted: the rows and the two labels of the diagram say 774, and nothing says 2,355.
    const texts = painted(s, 'orbit');
    expect(texts.filter((t) => t.text === '774.0 km').length, 'Ap and Pe in the rows and under the two diamonds of the diagram').toBe(4);
    expect(texts.filter((t) => t.text.includes(n(formatApsis(2355 * KM)))).map((t) => t.text)).toEqual([]);
    expect(texts.some((t) => /NaN|undefined|Infinity/.test(t.text))).toBe(false);
  });

  it('a pass 974 km over the pole is an orbit: 974 km, its time and its period shown, nothing "below the surface"', () => {
    const rp = JUPITER.polar + 974 * KM;
    const ra = JUPITER.polar + 60_000 * KM;
    // Coming down toward the periapsis, coasting, above the air.
    const s = orbitAtJupiter(rp, ra, 'pole', { verticalSpeed: -900, altitudeAsl: 20_000 * KM });
    // The reference-radius periapsis is 2,083 km BELOW the reference sphere: the old screens called this an impact.
    expect(s.readouts.periapsisAltitude).toBe(-2083 * KM);
    expect(s.readouts.periapsisAltitudeAsl).toBe(974 * KM);

    const o = describeOrbit(s);
    expect(n(o.periapsis)).toBe('974.0 km');
    expect(n(o.apoapsis)).toBe(n(formatApsis(60_000 * KM)));
    expect(o.meetsSurface).toBe(false);
    expect(o.periapsisTime).not.toBe('—');
    expect(o.apoapsisTime).not.toBe('—');
    expect(o.period).not.toBe('—');
    const phase = orbitPhase(s, defs);
    expect(phase).toEqual({ show: true, suborbital: false, periapsisTone: 'normal' });
    // Falling toward a periapsis above the surface and above the air is no descent (the HUD keeps its orbit panel).
    expect(isDescending(s, defs)).toBe(false);

    const rows = buildMfdPage('orbit', s, defs).rows;
    expect(rows.find((x) => x.label === 'Periapsis')).toMatchObject({ value: o.periapsis, tone: 'accent' });
    expect(rows.find((x) => x.label === 'Time to Pe')!.value).toBe(o.periapsisTime);
    const texts = painted(s, 'orbit');
    const pe = texts.filter((t) => t.text === '974.0 km');
    expect(pe.length, 'the row and the label under the Pe diamond').toBe(2);
    for (const t of pe) expect(t.color, 'the periapsis is not painted as an impact').not.toBe(UI_COLORS.warning);
    expect(texts.filter((t) => t.text.includes(n(formatApsis(-2083 * KM)))).map((t) => t.text)).toEqual([]);
  });

  it('a path that meets high ground before a periapsis that clears the surface counts down to no point behind it, and reads as an impact', () => {
    const s = orbitAtJupiter(JUPITER.equatorial + 600 * KM, JUPITER.equatorial + 9_000 * KM, 'equator', { verticalSpeed: -300, altitudeAsl: 5_000 * KM, timeToPeriapsis: 3000, timeToApoapsis: 9000 });
    const ending = (endReason: PatchEndReason, after: number): SimSnapshot => ({ ...s, patches: { current: [{ ...s.patches.current[0]!, tStart: s.simUt, tEnd: s.simUt + after, endReason }], planned: [] } });
    const ground = ending('impact', 2900);
    expect(describeOrbit(ground)).toMatchObject({ periapsisTime: '—', apoapsisTime: '—', period: '—' });
    expect(orbitPhase(ground, defs).periapsisTone).toBe('warning');
    // Into the air: how deep it goes and when is told, the way up again is not.
    const air = describeOrbit(ending('atmosphere', 2500));
    expect(air.periapsisTime).not.toBe('—');
    expect(air.apoapsisTime).toBe('—');
    const free = ending('closed', 12_000);
    expect(describeOrbit(free).apoapsisTime).not.toBe('—');
    expect(orbitPhase(free, defs).periapsisTone).toBe('normal');
  });

  it('a periapsis below the true surface still reads as one: the surface is judged where the apsis lies', () => {
    // Over the equator, 500 km below the surface there: the reference-radius periapsis is +1,081 km, "an orbit".
    const s = orbitAtJupiter(JUPITER.equatorial - 500 * KM, JUPITER.equatorial + 30_000 * KM, 'equator', { verticalSpeed: -400, altitudeAsl: 10_000 * KM });
    expect(s.readouts.periapsisAltitude).toBe(1081 * KM);
    expect(s.readouts.periapsisAltitudeAsl).toBe(-500 * KM);
    const o = describeOrbit(s);
    expect(n(o.periapsis)).toBe('−500.0 km');
    expect(o.meetsSurface).toBe(true);
    expect(o.periapsisTime).toBe('—');
    expect(o.period).toBe('—');
    // Coasting above the air toward it: an impact (red), and the vessel is coming down.
    expect(orbitPhase(s, defs)).toEqual({ show: true, suborbital: false, periapsisTone: 'warning' });
    expect(isDescending(s, defs)).toBe(true);
    expect(buildMfdPage('orbit', s, defs).rows.find((x) => x.label === 'Periapsis')!.tone).toBe('warning');
    const pe = painted(s, 'orbit').filter((t) => t.text === '−500.0 km');
    expect(pe.length).toBe(2);
    for (const t of pe) expect(t.color, 'the row and the label under the Pe diamond are red').toBe(UI_COLORS.warning);
  });

  it('"inside the air" is judged above the surface under the apsis, as the top of the air is', () => {
    // Over the equator: a periapsis 300 km up is inside the air (top 474 km); above the reference radius it is 1,881 km.
    const dips = orbitAtJupiter(JUPITER.equatorial + 300 * KM, JUPITER.equatorial + 5000 * KM, 'equator');
    expect(dips.readouts.periapsisAltitude).toBe(1881 * KM);
    expect(orbitPhase(dips, defs).periapsisTone).toBe('caution');
    // Over the pole: a periapsis 600 km up is clear of the air; above the reference radius it is 2,457 km below the sphere.
    const clear = orbitAtJupiter(JUPITER.polar + 600 * KM, JUPITER.polar + 5000 * KM, 'pole');
    expect(clear.readouts.periapsisAltitude).toBe(-2457 * KM);
    expect(orbitPhase(clear, defs).periapsisTone).toBe('normal');

    // A skip: rising unpowered and heating, on a path whose apoapsis (400 km, over the equator) stays inside the
    // air: an entry. The reference-radius apoapsis, 1,981 km, would have called it an orbit above the air.
    const skip = orbitAtJupiter(JUPITER.equatorial - 200 * KM, JUPITER.equatorial + 400 * KM, 'equator', { verticalSpeed: 150, heatFlux: 5e5, altitudeAsl: 250 * KM });
    expect(skip.readouts.apoapsisAltitude).toBe(1981 * KM);
    expect(isEntering(skip, defs)).toBe(true);
    // The same rise toward an apoapsis above the air's top is not one.
    const climbsOut = orbitAtJupiter(JUPITER.equatorial - 200 * KM, JUPITER.equatorial + 900 * KM, 'equator', { verticalSpeed: 150, heatFlux: 5e5, altitudeAsl: 250 * KM });
    expect(isEntering(climbsOut, defs)).toBe(false);
  });

  it('on a sphere the two pairs are one number and the screens read as before', () => {
    // The fake's Earth has no shape and its sea is at 0: the snapshot's two pairs are equal to the bit.
    expect(base.readouts.apoapsisAltitudeAsl).toBe(base.readouts.apoapsisAltitude);
    expect(base.readouts.periapsisAltitudeAsl).toBe(base.readouts.periapsisAltitude);
    const o = describeOrbit(base);
    expect(o.periapsis).toBe(formatApsis(base.readouts.periapsisAltitude));
    expect(o.apoapsis).toBe(formatApsis(base.readouts.apoapsisAltitude));
    // The diagram's labels are the rows' values.
    const texts = painted(base, 'orbit');
    expect(texts.filter((t) => t.text === n(o.periapsis)).length).toBeGreaterThanOrEqual(2);
    expect(texts.filter((t) => t.text === n(o.apoapsis)).length).toBeGreaterThanOrEqual(2);
  });
});
