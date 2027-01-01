import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { FAKE_VESSEL_ID } from '@/core/fakes/fakeSession';
import { createFakeSim, type FakeScene } from '@/core/fakes/fakeSim';
import {
  buildMfdPage,
  createMfdPainter,
  describeFlight,
  describeLandingTarget,
  describeOrbit,
  describeResources,
  describeStages,
  describeWarp,
  formatApsis,
  formatDeltaV,
  formatSpeedReadout,
  formatWarp,
  formatBearing,
  formatCountdown,
  formatDuration,
  formatLength,
  formatMet,
  formatNumber,
  formatSignedRange,
  formatUt,
  formatVerticalSpeed,
  altitudeDatumName,
  G_SCALE,
  gTone,
  landingScope,
  orbitPhase,
  verticalTrend,
  landingTargetRows,
  MARKER_COLORS,
  MFD_PAGES,
  NBSP,
  ORBIT_COUNTDOWN_MIN_REAL_SECONDS,
  RADAR_ALTITUDE_SWITCH,
} from '@/ui';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { LAB_STAGES, labVehicleParts, tagLabVehicle, vehicleStaging, withLabVehicle } from '../../support/labVehicle';
import { describeStages as describeStageWords } from '@/core/defs/stageWords';
import { UI_COLORS } from '@/core/ui/theme';
import { balanceColumns } from '@/ui/hud/hud';
import { ablatorGauge, drawBarGauge, type Frame } from '@/ui/mfd/mfdPainter';
import {
  describeAirData,
  describeChuteEnvelope,
  hasGroundTrack,
  isEntering,
  landingTargetExpanded,
  milestoneSoiBody,
  milestoneTitle,
  stageAcceleration,
  stageActionText,
  stageBurnLabel,
  summarizeResources,
  zoneStatus,
} from '@/ui/model';
import type { PartSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';

let defs: DefLibrary;
beforeAll(async () => {
  defs = withLabVehicle(await loadDefs(fsDefSource()));
});

const snap = (scene: FakeScene): SimSnapshot => {
  const sim = createFakeSim(defs, { scene, parts: labVehicleParts(defs) });
  for (let i = 0; i < 30; i++) sim.advance(1 / 60);
  return tagLabVehicle(sim.snapshot());
};

const n = (s: string): string => s.replaceAll(NBSP, ' ');

/** An apsis of a body that is a sphere (the Earth and the Moon of the library), as a snapshot states it: both pairs, equal. */
const periapsisAt = (m: number): { periapsisAltitude: number; periapsisAltitudeAsl: number } => ({ periapsisAltitude: m, periapsisAltitudeAsl: m });
const apoapsisAt = (m: number): { apoapsisAltitude: number; apoapsisAltitudeAsl: number } => ({ apoapsisAltitude: m, apoapsisAltitudeAsl: m });

describe('formatters', () => {
  it('formats lengths with SI prefixes and grouping', () => {
    expect(n(formatLength(12.34))).toBe('12.3 m');
    expect(n(formatLength(8765.4))).toBe('8 765 m');
    expect(n(formatLength(12_345))).toBe('12.35 km');
    expect(n(formatLength(12_345, 'altitude'))).toBe('12 345 m');
    expect(n(formatLength(2_298_300))).toBe('2 298 km');
    expect(n(formatLength(998_765))).toBe('998.8 km');
    expect(n(formatLength(2_298_300, 'apsis'))).toBe('2 298 km');
    expect(n(formatLength(384_400_000))).toBe('384.4 Mm');
    expect(n(formatLength(-6_360_200))).toBe('−6 360 km');
    expect(n(formatLength(-6_360_200, 'apsis'))).toBe('−6 360 km');
    // An apoapsis a few metres up (a hover, a lift-off) reads in metres, not "0.0 km".
    expect(n(formatLength(16, 'apsis'))).toBe('16.0 m');
    expect(n(formatLength(15_500, 'apsis'))).toBe('15.5 km');
    expect(n(formatLength(2e9))).toBe('200.0 Mm'.replace('200.0 Mm', '2 000.0 Mm'));
    expect(n(formatLength(2e10))).toBe('20.000 Gm');
  });

  it('formats durations, countdowns, MET and UT', () => {
    expect(formatDuration(75)).toBe('1:15');
    expect(formatDuration(3725)).toBe('1:02:05');
    expect(n(formatDuration(3 * 86400 + 4 * 3600 + 5 * 60 + 6))).toBe('3d 04:05');
    expect(n(formatCountdown(600))).toBe('T− 10:00');
    expect(n(formatCountdown(-12))).toBe('T+ 0:12');
    // A day or more away: to the hour (the HUD's time column holds "T− 10d 8h", not "T− 10d 08:11").
    expect(n(formatCountdown(10 * 86400 + 8 * 3600 + 11 * 60))).toBe('T− 10d 8h');
    expect(n(formatMet(3725))).toBe('T+ 01:02:05');
    expect(formatUt(0)).toBe('2000-01-01 12:00:00 UTC');
    expect(formatUt(86400 + 3661)).toBe('2000-01-02 13:01:01 UTC');
  });

  it('formats apsides in km on both sides of 100 km, and vertical speed with a direction arrow', () => {
    // The 100 km lunar parking orbit: never "100.0 km" next to "100 000 m", nor "100.0" next to "99.96".
    expect(n(formatApsis(100_040))).toBe('100.0 km');
    expect(n(formatApsis(99_960))).toBe('100.0 km');
    expect(n(formatApsis(99_640))).toBe('99.6 km');
    expect(n(formatApsis(15_200))).toBe('15.2 km');
    // Below 1 km (a hop, a hover, a lift-off) the apsis reads in metres.
    expect(n(formatApsis(360))).toBe('360 m');
    expect(n(formatApsis(-1_736_400))).toBe('−1 736 km');
    expect(n(formatApsis(384_400_000))).toBe('384.4 Mm');
    // The current altitude keeps metres up to 50 km (ascent, landing), and reads the 100 km orbit in km.
    expect(n(formatLength(49_960, 'altitude'))).toBe('49 960 m');
    expect(n(formatLength(60_000, 'altitude'))).toBe('60.0 km');
    expect(n(formatLength(99_960, 'altitude'))).toBe('100.0 km');
    expect(n(formatLength(100_040, 'altitude'))).toBe('100.0 km');
    // A signed number; the direction is an icon (verticalTrend), never a font glyph such as a solid square.
    expect(n(formatVerticalSpeed(12.34))).toBe('+12.3 m/s');
    expect(n(formatVerticalSpeed(-4))).toBe('−4.0 m/s');
    expect(n(formatVerticalSpeed(0.01))).toBe('0.0 m/s');
    expect(n(formatVerticalSpeed(-0.01))).toBe('0.0 m/s');
    expect([verticalTrend(12.34), verticalTrend(-4), verticalTrend(0.01)]).toEqual(['up', 'down', 'level']);
    for (const v of [12.34, -4, 0, 0.01]) expect(formatVerticalSpeed(v)).not.toMatch(/[■-◿]/);
  });

  it('spells out signs of ranges and normalises bearings', () => {
    expect(n(formatSignedRange(12_300, 'ahead', 'behind'))).toBe('12.30 km ahead');
    expect(n(formatSignedRange(-450, 'right', 'left'))).toBe('450 m left');
    expect(formatSignedRange(0.2, 'ahead', 'behind')).toBe('on track');
    expect(formatBearing(-3)).toBe('357°');
    expect(formatBearing(45.4)).toBe('045°');
    expect(formatBearing(359.7)).toBe('000°');
    expect(n(formatNumber(-0.0001, 2))).toBe('0.00');
  });
});

describe('display models', () => {
  it('describes the lunar landing target of the FakeSim lunar scenes', () => {
    for (const scene of ['lunarOrbit', 'lunarSurface'] as const) {
      const s = snap(scene);
      const lt = s.readouts.landingTarget!;
      const view = describeLandingTarget(s)!;
      expect(view.name).toBe('Tranquility Base');
      expect(view.kindLabel).toBe('Landing target');
      expect(view.distance).toBe(formatLength(lt.distance));
      // Landed on the target the bearing is "on target", not a compass bearing to a point under the vessel.
      expect(view.bearing).toBe(lt.distance < 0.5 ? 'on target' : formatBearing(lt.bearingDeg));
      expect(view.predicted).toBeNull();
      const rows = landingTargetRows(view);
      // Rows without data collapse: stationary on the surface there is neither a ground track nor a prediction.
      expect(rows.map((r) => r[0])).toEqual(scene === 'lunarOrbit' ? ['Distance', 'Bearing', 'Down-range', 'Cross-range', 'Predicted arrival'] : ['Distance', 'Bearing', 'Track · arrival']);
      if (scene === 'lunarOrbit') {
        expect(view.downRange).toMatch(/ (ahead|behind)$/);
        expect(view.crossRange).toMatch(/ (left|right)$/);
      } else {
        expect(view.downRange).toBe('no ground track');
      }
    }
  });

  it('labels a predicted impact and a predicted entry point', () => {
    const s = snap('lunarOrbit');
    const lt = s.readouts.landingTarget!;
    const withImpact = { ...s, readouts: { ...s.readouts, landingTarget: { ...lt, predicted: { kind: 'impact' as const, ut: s.ut + 100, latitude: 0, longitude: 0, missDistance: 1234, missBearingDeg: 90 } } } };
    const v = describeLandingTarget(withImpact)!;
    expect(landingTargetRows(v)[4]).toEqual(['Impact miss', `1${NBSP}234${NBSP}m · 090°`]);
    const withEntry = { ...s, readouts: { ...s.readouts, landingTarget: { ...lt, predicted: { kind: 'entry' as const, ut: s.ut + 100, latitude: 0, longitude: 0, missDistance: 12, missBearingDeg: 271 } } } };
    expect(landingTargetRows(describeLandingTarget(withEntry)!)[4]![0]).toBe('Entry point');
  });

  it('lights the recovery zone only once something says where the vessel comes down', () => {
    const s = snap('reentry');
    const lt = s.readouts.landingTarget!;
    const zone = s.surfaceTargets.find((t) => t.id === lt.targetId)!;
    expect(zone.kind).toBe('recovery');
    const withPrediction = (kind: 'impact' | 'entry', missDistance: number): SimSnapshot => ({ ...s, readouts: { ...s.readouts, landingTarget: { ...lt, predicted: { kind, ut: s.ut + 100, latitude: 0, longitude: 0, missDistance, missBearingDeg: 0 } } } });
    // A predicted impact decides it, whatever the sub-point.
    expect(zoneStatus(withPrediction('impact', zone.radius * 0.5), defs)).toEqual({ inside: true, basis: 'impact' });
    expect(zoneStatus(withPrediction('impact', zone.radius * 1.5), defs)).toEqual({ inside: false, basis: 'impact' });
    // The entry interface is where the trajectory meets the air, not where it ends: no light.
    expect(zoneStatus(withPrediction('entry', 10), defs)).toBeNull();
    // Coming down slowly through the air (under chutes) the sub-point decides it.
    const chutes = snap('chutes');
    const c = zoneStatus(chutes, defs)!;
    expect(c.basis).toBe('position');
    expect(c.inside).toBe(chutes.readouts.landingTarget!.distance <= chutes.surfaceTargets.find((t) => t.id === chutes.readouts.landingTarget!.targetId)!.radius);
    // In orbit nothing does.
    expect(zoneStatus({ ...s, readouts: { ...s.readouts, landingTarget: { ...lt, predicted: null }, altitudeAsl: 200e3 } }, defs)).toBeNull();
  });

  it('names what a stage burns from what the staging panel states, never from a vehicle definition', () => {
    const s = snap('ascent');
    expect(stageBurnLabel(s, 0)).toBe('Meridian M-1');
    expect(stageBurnLabel(s, 3)).toBe('Meridian M-3');
    expect(stageBurnLabel(s, 4)).toBe('Heron descent stage');
    // Stages that ignite nothing have no burn name, and neither has a stage whose panel states none or a stage the stack does not have.
    expect(stageBurnLabel(s, 5)).toBeNull();
    const silent = { ...s, staging: { ...s.staging, stages: s.staging.stages.map((stage) => ({ ...stage, burnLabel: null })) } };
    expect(stageBurnLabel(silent, 0)).toBeNull();
    expect(stageBurnLabel(s, s.staging.stages.length)).toBeNull();
    // The vehicle ids of the vessel and its craft name no design the library has: the words are the panel's.
    const unknown = { ...s, vessels: s.vessels.map((v) => ({ ...v, vehicleId: 'no-such-vehicle', crafts: v.crafts.map((c) => ({ ...c, vehicleId: 'no-such-vehicle' })) })) };
    expect(stageBurnLabel(unknown, 0)).toBe('Meridian M-1');
    expect(describeStages(unknown, defs).tiles[3]!.burnName).toBe('Meridian M-3');
    expect(describeStages(s, defs).tiles[3]!.burnName).toBe('Meridian M-3');
  });

  it('shows Ap and Pe of the lunar parking orbit in one unit on the HUD and the MFD', () => {
    const s = snap('lunarOrbit');
    const o = describeOrbit(s);
    expect(n(o.apoapsis)).toMatch(/ km$/);
    expect(n(o.periapsis)).toMatch(/ km$/);
    const rows = buildMfdPage('orbit', s, defs).rows;
    expect(rows.find((r) => r.label === 'Apoapsis')!.value).toBe(o.apoapsis);
    expect(rows.find((r) => r.label === 'Periapsis')!.value).toBe(o.periapsis);
  });

  it('uses one flight-data model on the HUD and the MFD (heading, radar switch, vertical speed)', () => {
    const base = snap('ascent');
    const at = (radar: number, vs: number): SimSnapshot => ({ ...base, readouts: { ...base.readouts, altitudeRadar: radar, verticalSpeed: vs } });
    for (const [radar, expectSource] of [
      [RADAR_ALTITUDE_SWITCH - 1, 'radar'],
      [RADAR_ALTITUDE_SWITCH + 1, 'asl'],
      [4000, 'asl'],
    ] as const) {
      const s = at(radar, -12.34);
      const f = describeFlight(s);
      expect(f.altitudeSource).toBe(expectSource);
      const rows = buildMfdPage('flight', s, defs).rows;
      expect(rows[0]).toMatchObject({ label: expectSource === 'radar' ? 'Radar alt' : 'Altitude', value: f.altitude });
      expect(rows.find((r) => r.label === 'Vertical')!.value).toBe(f.verticalSpeed);
      expect(n(f.verticalSpeed)).toBe('−12.3 m/s');
      expect(f.verticalTrend).toBe('down');
      expect(rows.find((r) => r.label === 'Heading')!.value).toBe(formatBearing(s.navball.headingDeg));
      expect(rows.find((r) => r.label === 'Heading')!.value).toBe(f.heading);
    }
    // On the ground the automatic altimeter reads the height over the ground (round 7: a landing site off the datum
    // read its datum height, -1 902 m at Tranquility Base, and jumped to radar at lift-off).
    const pad = snap('pad');
    expect(describeFlight(pad).altitudeSource).toBe('radar');
    expect(buildMfdPage('flight', pad, defs).rows[0]!.label).toBe('Radar alt');
    // The landing page reads radar altitude and the same vertical / horizontal speed strings.
    const landing = buildMfdPage('landing', at(850, 3.21), defs).rows;
    expect(landing[0]).toMatchObject({ label: 'Radar alt', value: describeFlight(at(850, 3.21), 'radar').altitude });
    expect(n(landing[1]!.value)).toBe('+3.2 m/s');
    expect(landing[1]!.icon).toBe('up');
  });

  it('MFD landing and entry pages carry exactly the landing-target rows of the HUD panel', () => {
    for (const scene of ['lunarOrbit', 'lunarSurface', 'reentry'] as const) {
      const s = snap(scene);
      const rows = landingTargetRows(describeLandingTarget(s)!);
      for (const page of ['landing', 'entry'] as const) {
        const m = buildMfdPage(page, s, defs);
        expect(m.section!.rows.map((r) => [r.label, r.value])).toEqual(rows);
      }
    }
  });

  it('builds every MFD page for every scene', () => {
    for (const scene of ['pad', 'ascent', 'lowOrbit', 'translunar', 'lunarOrbit', 'lunarSurface', 'reentry', 'chutes'] as const) {
      const s = snap(scene);
      for (const page of MFD_PAGES) {
        const m = buildMfdPage(page, s, defs);
        expect(m.rows.length).toBeGreaterThan(0);
        for (const r of [...m.rows, ...(m.section?.rows ?? [])]) expect(r.value).not.toMatch(/NaN|undefined/);
      }
    }
  });

  it('aggregates resources per stage group as the parts state it, in the order of the stack', () => {
    const sim = createFakeSim(defs, { scene: 'lowOrbit', parts: labVehicleParts(defs, { upper: 0.25 }, ['upper', 'descent', 'ascent', 'capsule']) });
    const groups = describeResources(tagLabVehicle(sim.snapshot()), defs);
    expect(groups.map((g) => g.label)).toEqual(['Meridian M-2', 'Heron descent stage', 'Heron ascent stage', 'Kestrel capsule']);
    expect(groups[0]!.bars.map((b) => b.name)).toEqual(['RP-1', 'Liquid oxygen']);
    expect(groups[0]!.bars[0]!.fraction).toBeCloseTo(0.25, 9);
    // The groups and their labels are the parts' own: a vessel whose vehicle is not in the library has the same bars.
    const s = sim.snapshot();
    const unknown = describeResources({ ...s, vessels: s.vessels.map((v) => ({ ...v, vehicleId: 'no-such-vehicle' })) }, defs);
    expect(unknown).toEqual(groups);
    // The order is that of the vehicle's list of groups, which every part states (`stageOrder`), whatever the
    // order of the part list; a group the vehicle does not list (-1) comes after the listed ones.
    const reversed = describeResources({ ...s, vessels: s.vessels.map((v) => ({ ...v, parts: [...v.parts].reverse() })) }, defs);
    expect(reversed.map((g) => g.label)).toEqual(groups.map((g) => g.label));
    const unlisted = describeResources({ ...s, vessels: s.vessels.map((v) => ({ ...v, parts: v.parts.map((p) => (p.stageGroup === 'upper' ? { ...p, stageOrder: -1 } : p)) })) }, defs);
    expect(unlisted.map((g) => g.label)).toEqual(['Heron descent stage', 'Heron ascent stage', 'Kestrel capsule', 'Meridian M-2']);
    // Parts of one place (a hand-built list that states no order: all -1) keep the order of the part list.
    const unordered = describeResources({ ...s, vessels: s.vessels.map((v) => ({ ...v, parts: [...v.parts].reverse().map((p) => ({ ...p, stageOrder: -1 })) })) }, defs);
    expect(unordered.map((g) => g.label)).toEqual([...groups].reverse().map((g) => g.label));
  });

  it('never merges the bars of two craft of one vehicle in one vessel', () => {
    const sim = createFakeSim(defs, { scene: 'lowOrbit', parts: labVehicleParts(defs, { upper: 0.25 }, ['upper', 'capsule']) });
    const s = sim.snapshot();
    const active = s.vessels.find((v) => v.id === s.activeVesselId)!;
    const craft = (id: string, name: string): NonNullable<typeof active.crafts>[number] => ({
      id,
      parent: null,
      vehicleId: active.vehicleId,
      name,
      ownerId: null,
      ownerCallsign: null,
      commandPart: 'capsule',
      cockpit: null,
      staging: { nextStage: 0, stages: [], lockout: false },
      chase: { defaultDistance: 100, minDistance: 10, maxDistance: 1000 },
      policy: { lendAttitude: true, lendEngines: true, lendPropellant: true, helm: 'owner' },
    });
    // The second craft is the same vehicle with its upper stage three quarters full instead of a quarter.
    const second = labVehicleParts(defs, { upper: 0.75 }, ['upper', 'capsule']);
    const docked = {
      ...active,
      crafts: [craft('craft-a', 'Alba'), craft('craft-b', 'Brio')],
      parts: [...active.parts.map((p) => ({ ...p, craftId: 'craft-a' })), ...second.map((p) => ({ ...p, craftId: 'craft-b' }))],
    };
    const groups = describeResources({ ...s, vessels: s.vessels.map((v) => (v === active ? docked : v)) }, defs);
    expect(groups.map((g) => g.id)).toEqual(['craft-a/upper', 'craft-a/capsule', 'craft-b/upper', 'craft-b/capsule']);
    expect(groups.map((g) => g.label)).toEqual(['Alba · Meridian M-2', 'Alba · Kestrel capsule', 'Brio · Meridian M-2', 'Brio · Kestrel capsule']);
    expect(groups[0]!.bars[0]!.fraction).toBeCloseTo(0.25, 9);
    expect(groups[2]!.bars[0]!.fraction).toBeCloseTo(0.75, 9);
    // One craft alone keeps the plain group ids (the HUD's rows and the tests of a single stack).
    expect(describeResources(s, defs).map((g) => g.id)).toEqual(['upper', 'capsule']);
  });

  describe('landing scope (MFD landing page)', () => {
    /** Canvas 2D stand-in that records every call and property write (Node has no canvas). */
    function recordingCtx(): { ctx: OffscreenCanvasRenderingContext2D; calls: { op: string; args: unknown[] }[] } {
      const calls: { op: string; args: unknown[] }[] = [];
      const props: Record<string | symbol, unknown> = {};
      const ctx = new Proxy(props, {
        get(t, prop) {
          if (prop in t) return t[prop];
          if (prop === 'measureText') return (s: string) => ({ width: s.length * 10 });
          return (...args: unknown[]) => void calls.push({ op: String(prop), args });
        },
        set(t, prop, value) {
          t[prop] = value;
          calls.push({ op: `set:${String(prop)}`, args: [value] });
          return true;
        },
      });
      return { ctx: ctx as unknown as OffscreenCanvasRenderingContext2D, calls };
    }

    /** Centres and colours of every icon drawIcon drew (save, translate, scale(k), ..., strokeStyle = colour). */
    function icons(calls: { op: string; args: unknown[] }[]): { x: number; y: number; color: string }[] {
      const out: { x: number; y: number; color: string }[] = [];
      calls.forEach((c, i) => {
        if (c.op !== 'translate' || calls[i + 1]?.op !== 'scale') return;
        const k = calls[i + 1]!.args[0] as number;
        const color = calls.slice(i + 2).find((x) => x.op === 'set:strokeStyle' && x.args[0] !== 'rgba(6,10,16,0.85)')!.args[0] as string;
        out.push({ x: (c.args[0] as number) + 12 * k, y: (c.args[1] as number) + 12 * k, color });
      });
      return out;
    }

    /** Compass direction of the dashed ground-track line (the only dashed path of the page), or null. */
    function trackLine(calls: { op: string; args: unknown[] }[]): number | null {
      const i = calls.findIndex((c) => c.op === 'setLineDash');
      if (i < 0) return null;
      const from = calls.slice(i).find((c) => c.op === 'moveTo')!.args as number[];
      const to = calls.slice(i).find((c) => c.op === 'lineTo')!.args as number[];
      const deg = (Math.atan2(to[0]! - from[0]!, -(to[1]! - from[1]!)) * 180) / Math.PI;
      return (deg + 360) % 360;
    }

    function paintLanding(s: SimSnapshot): { vessel: { x: number; y: number }; target: { x: number; y: number }; texts: string[]; trackLineDeg: number | null } {
      const g = globalThis as unknown as { Path2D?: unknown };
      g.Path2D ??= class {};
      const { ctx, calls } = recordingCtx();
      createMfdPainter().paint(ctx, 1024, 768, 'landing', s, defs);
      const drawn = icons(calls);
      return {
        vessel: drawn.find((d) => d.color === '#ffa53a')!,
        target: drawn.find((d) => d.color === MARKER_COLORS.target)!,
        texts: calls.filter((c) => c.op === 'fillText').map((c) => c.args[0] as string),
        trackLineDeg: trackLine(calls),
      };
    }

    const withTarget = (horizontalSpeed: number, lt: { distance: number; bearingDeg: number; downRange: number; crossRange: number }): SimSnapshot => {
      const s = snap('lunarSurface');
      return { ...s, readouts: { ...s.readouts, horizontalSpeed, landingTarget: { ...s.readouts.landingTarget!, ...lt, predicted: null } } };
    };

    it('places a target 400 m away off the vessel symbol while hovering (no ground track)', () => {
      // Hovering: surface speed below 0.1 m/s, so the readout's down-range and cross-range are both 0.
      const s = withTarget(0.03, { distance: 400, bearingDeg: 30, downRange: 0, crossRange: 0 });
      const view = describeLandingTarget(s)!;
      expect(view.tracked).toBe(false);
      const g = landingScope(view);
      expect(Math.hypot(g.east, g.north)).toBeCloseTo(400, 9);
      expect(g.trackDeg).toBeNull();
      const { vessel, target, texts, trackLineDeg } = paintLanding(s);
      const dx = target.x - vessel.x;
      const dy = target.y - vessel.y;
      expect(Math.hypot(dx, dy)).toBeGreaterThan(40);
      // North-up: bearing 030 is up and to the right.
      expect((Math.atan2(dx, -dy) * 180) / Math.PI).toBeCloseTo(30, 6);
      expect(texts).toContain('N');
      expect(texts).toContain('NORTH UP · NO GROUND TRACK');
      expect(trackLineDeg).toBeNull();
    });

    it('stays north-up with a ground track, and draws the track where the down-range / cross-range rows put it', () => {
      // Target at bearing 200, 300 m ahead and 100 m left of the track: the track heads 200 + 18.4 = 218.4 deg.
      const s = withTarget(45, { distance: Math.hypot(300, 100), bearingDeg: 200, downRange: 300, crossRange: -100 });
      const view = describeLandingTarget(s)!;
      const g = landingScope(view);
      const expectedTrack = 200 - (Math.atan2(-100, 300) * 180) / Math.PI;
      expect(g.trackDeg).toBeCloseTo(expectedTrack, 9);
      // Rotating the target into the track frame gives back the readout's own numbers.
      const rel = ((200 - g.trackDeg!) * Math.PI) / 180;
      expect(view.raw.distance * Math.cos(rel)).toBeCloseTo(300, 9);
      expect(view.raw.distance * Math.sin(rel)).toBeCloseTo(-100, 9);
      const { vessel, target, texts, trackLineDeg } = paintLanding(s);
      const dx = target.x - vessel.x;
      const dy = target.y - vessel.y;
      expect((((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360)).toBeCloseTo(200, 6);
      expect(trackLineDeg).toBeCloseTo(expectedTrack, 6);
      expect(texts).toContain(`NORTH UP · TRACK ${formatBearing(expectedTrack)}`);
    });

    it('does not move the target when a slow drift crosses the ground-track threshold', () => {
      // The same geometry just below (no track: down/cross-range 0) and just above (track due east) the threshold.
      const d = 250;
      const brg = 120;
      const rel = ((brg - 90) * Math.PI) / 180;
      const below = paintLanding(withTarget(0.9, { distance: d, bearingDeg: brg, downRange: 0, crossRange: 0 }));
      const above = paintLanding(withTarget(1.1, { distance: d, bearingDeg: brg, downRange: d * Math.cos(rel), crossRange: d * Math.sin(rel) }));
      expect(Math.hypot(above.target.x - below.target.x, above.target.y - below.target.y)).toBeLessThan(1e-9);
      expect(below.trackLineDeg).toBeNull();
      expect(above.trackLineDeg).toBeCloseTo(90, 6);
    });

    it('draws a target at the vessel only when it really is there', () => {
      const { vessel, target } = paintLanding(withTarget(0, { distance: 0.2, bearingDeg: 0, downRange: 0, crossRange: 0 }));
      expect(Math.hypot(target.x - vessel.x, target.y - vessel.y)).toBeLessThan(1e-9);
    });
  });

  it('names the altitude reference by the body: sea level on Earth, the datum on the Moon', () => {
    expect(altitudeDatumName(snap('pad'), defs)).toBe('sea level');
    expect(altitudeDatumName(snap('lowOrbit'), defs)).toBe('sea level');
    for (const scene of ['lunarOrbit', 'lunarSurface'] as const) expect(altitudeDatumName(snap(scene), defs)).toBe('datum');
  });

  it('reads the orbit by flight phase: a suborbital ascent is amber, an entry or a descent under chutes hides it', () => {
    // (The apsides the screens read are the pair above the surface, `...AltitudeAsl`; on the Earth and the Moon
    // it equals the pair above the reference radius, and a snapshot made here states both.)
    const asc = snap('ascent');
    const powered = { ...asc, readouts: { ...asc.readouts, throttle: 0.9, thrust: 8e6, ...periapsisAt(-6.3e6), verticalSpeed: 300 } };
    expect(orbitPhase(powered, defs)).toEqual({ show: true, suborbital: true, periapsisTone: 'caution' });
    const falling = { ...asc, readouts: { ...asc.readouts, throttle: 0, thrust: 0, ...periapsisAt(-6.3e6), verticalSpeed: -20, altitudeAsl: 3000 } };
    expect(orbitPhase(falling, defs).show).toBe(false);
    const lo = snap('lowOrbit');
    expect(orbitPhase(lo, defs)).toEqual({ show: true, suborbital: false, periapsisTone: 'normal' });
    // Coasting above the atmosphere with the periapsis below the surface: an impact (red).
    const impact = { ...lo, readouts: { ...lo.readouts, throttle: 0, thrust: 0, ...periapsisAt(-1e5) } };
    expect(orbitPhase(impact, defs).periapsisTone).toBe('warning');
  });

  it('tones g on one scale from the sim limits (HUD gauge and MFD pages)', () => {
    expect(G_SCALE).toEqual({ caution: 6, limit: 10, full: 12 });
    expect([gTone(1), gTone(4.5), gTone(6), gTone(9.9), gTone(10)]).toEqual(['normal', 'normal', 'caution', 'caution', 'warning']);
    const s = snap('reentry');
    const at = (g: number): string => buildMfdPage('flight', { ...s, readouts: { ...s.readouts, gLoad: g } }, defs).rows.find((r) => r.label === 'G load')!.tone!;
    expect([at(1), at(7), at(11)]).toEqual(['normal', 'caution', 'warning']);
  });

  it('collapses the orbit page to one status line while landed (no orbit to tabulate)', () => {
    const rows = buildMfdPage('orbit', snap('lunarSurface'), defs).rows;
    expect(rows.map((r) => r.label)).toEqual(['Body', 'Situation']);
    expect(rows[1]!.value).toBe('Landed · no orbit');
    expect(buildMfdPage('orbit', snap('lunarOrbit'), defs).rows.find((r) => r.label === 'Apoapsis')!.value).not.toBe('—');
  });

  it('paints every MFD page of every scene at 1024 x 768 and 512 x 384 with no text under 3 % of the height', () => {
    const g = globalThis as unknown as { Path2D?: unknown };
    g.Path2D ??= class {};
    for (const [w, h] of [
      [1024, 768],
      [512, 384],
    ] as const) {
      for (const scene of ['pad', 'ascent', 'lowOrbit', 'translunar', 'lunarOrbit', 'lunarSurface', 'reentry', 'chutes'] as const) {
        const s = snap(scene);
        for (const page of MFD_PAGES) {
          const texts: string[] = [];
          const sizes: number[] = [];
          const gradient = { addColorStop: () => undefined };
          const ctx = new Proxy({} as Record<string | symbol, unknown>, {
            get(t, prop) {
              if (prop in t) return t[prop];
              if (prop === 'measureText') return (x: string) => ({ width: x.length * h * 0.02 });
              if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => gradient;
              if (prop === 'fillText') return (x: string) => void texts.push(x);
              return () => undefined;
            },
            set(t, prop, value) {
              t[prop] = value;
              if (prop === 'font') sizes.push(Number(/(\d+(?:\.\d+)?)px/.exec(String(value))![1]));
              return true;
            },
          }) as unknown as OffscreenCanvasRenderingContext2D;
          createMfdPainter().paint(ctx, w, h, page, s, defs);
          expect(texts.length, `${scene} ${page}`).toBeGreaterThan(5);
          for (const t of texts) expect(t, `${scene} ${page}`).not.toMatch(/NaN|undefined|Infinity/);
          expect(Math.min(...sizes), `${scene} ${page} ${w}x${h}`).toBeGreaterThanOrEqual(Math.floor(h * 0.03));
        }
      }
    }
  });

  it('the orbit page marks a highest point only where the rows name one: not on an ellipse that leaves the sphere before it', () => {
    const orbitPage = (s: SimSnapshot): string[] => {
      const texts: string[] = [];
      const gradient = { addColorStop: () => undefined };
      const ctx = new Proxy({} as Record<string | symbol, unknown>, {
        get: (t, prop) => (prop in t ? t[prop] : prop === 'measureText' ? (x: string) => ({ width: x.length * 15 }) : prop === 'createLinearGradient' || prop === 'createRadialGradient' ? () => gradient : prop === 'fillText' ? (x: string) => void texts.push(x) : () => undefined),
      }) as unknown as OffscreenCanvasRenderingContext2D;
      createMfdPainter().paint(ctx, 1024, 768, 'orbit', s, defs);
      return texts;
    };
    const s = snap('lowOrbit');
    expect(orbitPage(s)).toEqual(expect.arrayContaining(['Pe', 'Ap']));
    const [first, ...rest] = s.patches.current;
    const soi = s.bodies.find((b) => b.id === s.vessels[0]!.bodyId)!.soiRadius!;
    const c = first!.conic;
    const a = soi;
    const e = 1 - (c.a * (1 - c.e)) / a;
    const leaving: SimSnapshot = {
      ...s,
      readouts: { ...s.readouts, eccentricity: e, apoapsisAltitude: a * (1 + e), timeToApoapsis: 9e5 },
      patches: { ...s.patches, current: [{ ...first!, conic: { ...c, a, e, p: a * (1 - e * e) }, tStart: s.simUt, tEnd: s.simUt + 4e5, endReason: 'soiExit' }, ...rest] },
    };
    const texts = orbitPage(leaving);
    expect(texts).toContain('escape');
    expect(texts).toContain('Pe');
    expect(texts).not.toContain('Ap');
    expect(texts.some((t) => t.includes('ESCAPE'))).toBe(true);
  });

  it('describes stages and the warp limit', () => {
    const sim = createFakeSim(defs, { scene: 'ascent' });
    sim.commands.stage();
    const s = sim.snapshot();
    const st = describeStages(s);
    expect(st.tiles[0]!.fired).toBe(true);
    expect(st.tiles[1]!.next).toBe(true);
    // At x1 under a x4 cap the note is not shown (B34: it stood on for a whole flight); at the cap it is.
    expect(describeWarp(s, WARP_LEVELS).limit).toBeNull();
    const w = describeWarp({ ...s, warp: { ...s.warp, index: s.warp.maxIndex, factor: WARP_LEVELS[s.warp.maxIndex]! } }, WARP_LEVELS);
    expect(w.limit).toMatch(/^Limited to ×4: /);
  });
});

describe('round-2 display rules', () => {
  const frame: Frame = { w: 1024, h: 768, top: 80, bottom: 700, pad: 23, min: 23 };

  /** Colour of every solid fill (globalAlpha 1) exactly as wide as the gauge's bar (30 px): the fill, not the redline. */
  function solidFills(paint: (ctx: OffscreenCanvasRenderingContext2D) => void): string[] {
    const t: Record<string | symbol, unknown> = { globalAlpha: 1 };
    const out: string[] = [];
    const ctx = new Proxy(t, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === 'measureText') return (x: string) => ({ width: x.length * 10 });
        if (prop === 'fillRect') return (_x: number, _y: number, w: number) => void (target.globalAlpha === 1 && w === 30 && out.push(String(target.fillStyle)));
        return () => undefined;
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    }) as unknown as OffscreenCanvasRenderingContext2D;
    paint(ctx);
    return out;
  }

  it('fills the ablator gauge in one colour by the zone of its reading: no red at a nominal 80 %, red below the redline', () => {
    for (const [frac, red] of [
      [0.8, false],
      [0.31, false],
      [0.2, true],
    ] as const) {
      const fills = solidFills((ctx) => drawBarGauge(ctx, frame, 100, 100, 30, 300, ablatorGauge(frac)));
      expect(fills.includes(UI_COLORS.warning), `ablator ${frac}`).toBe(red);
      expect(fills.includes(UI_COLORS.good), `ablator ${frac}`).toBe(!red);
    }
    // A high-is-bad gauge (g load) still shows every zone it passes.
    const g = { ...ablatorGauge(0.9), lowIsBad: false, zones: [[0.5, UI_COLORS.good], [0.8, UI_COLORS.caution], [1, UI_COLORS.warning]] as [number, string][] };
    expect(solidFills((ctx) => drawBarGauge(ctx, frame, 100, 100, 30, 300, g))).toEqual(expect.arrayContaining([UI_COLORS.good, UI_COLORS.caution, UI_COLORS.warning]));
  });

  it('reports the stage that owns the running engines as active, with its live numbers', () => {
    const base = snap('ascent');
    const stages = base.staging.stages.map((x, i) => ({ ...x, fired: i === 0, propellantFraction: i === 0 ? 0.6 : x.propellantFraction, deltaVVac: i === 0 ? 1890 : x.deltaVVac, deltaVNow: i === 0 ? 1650 : x.deltaVNow }));
    const s = { ...base, staging: { ...base.staging, nextStage: 1, stages } };
    const st = describeStages(s);
    expect(st.active).toBe(0);
    expect(st.tiles[0]!.active).toBe(true);
    // Every stage's delta-v in vacuum (the header's basis); the active stage's figure at the current pressure apart.
    expect(n(st.tiles[0]!.deltaV)).toBe('1 890 m/s');
    expect(n(st.tiles[0]!.deltaVNow)).toBe('1 650 m/s');
    // A fired stage the sim no longer reports (its engines shut down) is not active.
    const off = { ...s, staging: { ...s.staging, stages: stages.map((x, i) => (i === 0 ? { ...x, propellantFraction: null } : x)) } };
    expect(describeStages(off).active).toBe(-1);
    // The MFD staging strip takes its numbers from the active stage.
    const rows = buildMfdPage('staging', s, defs).rows;
    // ... titled with what burns (the stage group of the engines stage 1 ignites), not the event that lit it.
    expect(rows.find((r) => r.label === 'Active stage')!.value).toBe('1 · Meridian M-1');
    expect(rows.find((r) => r.label === 'Stage Δv')!.value).toBe(st.tiles[0]!.deltaV);
  });

  it('names what an engine-less stage does instead of what it lacks', () => {
    expect(stageActionText(['decouple', 'deployParachute'])).toBe('separate · deploy chute');
    expect(stageActionText(['fireSeparationMotors', 'jettisonLES', 'jettisonFairing'])).toBe('sep. motors · jettison tower · jettison fairing');
    expect(stageActionText(['deployLegs', 'deployLegs'])).toBe('deploy gear');
    expect(stageActionText(['someFutureAction'])).toBe('');
    // Where the staging panel states the chutes every chute is named by its kind, and a cut releases what an earlier stage deployed.
    const sim = createFakeSim(defs, { scene: 'pad', parts: labVehicleParts(defs), stageLabels: LAB_STAGES.map((x) => x.label) });
    const tiles = describeStages(tagLabVehicle(sim.snapshot()), defs).tiles;
    expect(tiles.find((t) => t.label === 'Drogues')!.actions).toBe('separate · deploy drogues');
    expect(tiles.find((t) => t.label === 'Mains')!.actions).toBe('release drogues · deploy mains');
  });

  it('gives a stage acceleration instead of a thrust-to-weight ratio where local gravity is weak', () => {
    const near = describeStages(snap('lowOrbit'), defs).tiles.find((t) => t.hasEngines)!;
    expect(near.thrustLabel).toBe('TWR');
    expect(near.thrustValue).toBe(near.twr);
    const far = snap('translunar');
    const tile = describeStages(far, defs).tiles.find((t) => t.hasEngines)!;
    expect(tile.thrustLabel).toBe('Accel');
    expect(n(tile.thrustValue)).toMatch(/^\d+\.\d\d m\/s²$/);
    expect(buildMfdPage('staging', far, defs).rows.some((r) => r.label === 'Stage accel')).toBe(true);
  });

  it('gives the altimeter speeds in the frame of the navball: in orbit mode they add up to the orbital speed', () => {
    const s = snap('translunar');
    expect(s.navball.mode).toBe('orbit');
    // A climb on an ellipse: vertical +1.4 km/s, orbital 1.5 km/s (the surface frame turns with the Earth: 12 km/s).
    const r = { ...s.readouts, verticalSpeed: 1449.4, speedOrbital: 1499.6, horizontalSpeed: 13_200 };
    const f = describeFlight({ ...s, readouts: r });
    const num = (x: string): number => Number(n(x).replace(/[^\d.+−-]/g, '').replace('−', '-'));
    expect(Math.hypot(num(f.verticalSpeed), num(f.horizontalSpeed))).toBeCloseTo(r.speedOrbital, 0);
    expect(f.speedMode).toBe('orbit');
    expect(num(f.horizontalSpeedSurface)).toBeCloseTo(13_200, 0);
    // Surface mode: the ground speed, as before.
    const surf = describeFlight({ ...s, navball: { ...s.navball, mode: 'surface' }, readouts: r });
    expect(num(surf.horizontalSpeed)).toBeCloseTo(13_200, 0);
    // The landing page always reads the ground speed.
    expect(n(buildMfdPage('landing', { ...s, readouts: r }, defs).rows.find((x) => x.label === 'Horizontal')!.value)).toBe(n(f.horizontalSpeedSurface));
  });

  it('shows no time to periapsis, no period and no apoapsis ahead on a path that meets the surface', () => {
    const s = snap('reentry');
    const r = { ...s.readouts, ...periapsisAt(-480e3), ...apoapsisAt(205e3), verticalSpeed: -480, timeToPeriapsis: 1200, timeToApoapsis: 3800, period: 5100 };
    const o = describeOrbit({ ...s, readouts: r });
    expect([o.periapsisTime, o.period, o.apoapsisTime]).toEqual(['—', '—', '—']);
    // Climbing on a suborbital path (an ascent): the apoapsis is still ahead.
    const up = describeOrbit({ ...s, readouts: { ...r, verticalSpeed: 300, timeToApoapsis: 40 } });
    expect(up.apoapsisTime).not.toBe('—');
    expect(up.periapsisTime).toBe('—');
    // At rest just past the apoapsis (more than half a period to the next one): it comes down first.
    expect(describeOrbit({ ...s, readouts: { ...r, verticalSpeed: 0, timeToApoapsis: 5000 } }).apoapsisTime).toBe('—');
  });

  it('shows no apsis countdowns while the time warp takes the vessel round its orbit in under ORBIT_COUNTDOWN_MIN_REAL_SECONDS of real time (B36 of docs/qa/v2/trailer-platform-feedback.md)', () => {
    const s = snap('lowOrbit');
    const period = s.readouts.period!;
    expect(period).toBeGreaterThan(0);
    const at = (factor: number, readouts = s.readouts) => describeOrbit({ ...s, readouts, warp: { ...s.warp, factor } });
    const still = at(1);
    expect(still.apoapsisTime).toBe(formatCountdown(s.readouts.timeToApoapsis!));
    expect(still.periapsisTime).toBe(formatCountdown(s.readouts.timeToPeriapsis!));
    // One orbit in exactly the limit of real time: still shown.
    expect(at(period / ORBIT_COUNTDOWN_MIN_REAL_SECONDS)).toEqual(still);
    // Any faster: neither countdown; the apsides, the period and the rest of the panel as they were.
    const racing = at((period / ORBIT_COUNTDOWN_MIN_REAL_SECONDS) * 1.001);
    expect([racing.apoapsisTime, racing.periapsisTime]).toEqual(['—', '—']);
    expect({ ...racing, apoapsisTime: still.apoapsisTime, periapsisTime: still.periapsisTime }).toEqual(still);
    // The feedback's case: a 15-day orbit (250,000 km) passes in 1.3 s at x1,000,000 and 0.13 s at x10,000,000;
    // at x100,000 it takes 13 s and the countdowns read.
    const high = { ...s.readouts, period: 15 * 86400, timeToApoapsis: 7 * 86400, timeToPeriapsis: 16 * 3600 };
    for (const factor of [1e6, 1e7]) expect([at(factor, high).apoapsisTime, at(factor, high).periapsisTime]).toEqual(['—', '—']);
    expect(at(1e5, high).periapsisTime).toBe(formatCountdown(16 * 3600));
    // Without a period (an escape) the rule does not apply: the time to periapsis reads at every warp.
    expect(at(1e7, { ...s.readouts, period: null }).periapsisTime).toBe(formatCountdown(s.readouts.timeToPeriapsis!));
  });

  it('opens the entry panel for an entry, not for the heating of an ascent', () => {
    const asc = snap('ascent');
    const climbing = { ...asc, readouts: { ...asc.readouts, heatFlux: 2000, verticalSpeed: 202, thrust: 6e6, throttle: 1, ...apoapsisAt(15e3) } };
    expect(isEntering(climbing, defs)).toBe(false);
    expect(landingTargetExpanded(climbing, defs)).toBe(landingTargetExpanded({ ...climbing, readouts: { ...climbing.readouts, heatFlux: 0 } }, defs));
    expect(isEntering({ ...climbing, readouts: { ...climbing.readouts, verticalSpeed: -20 } }, defs)).toBe(true);
    // A skip: rising unpowered on a path that stays inside the atmosphere.
    expect(isEntering({ ...climbing, readouts: { ...climbing.readouts, thrust: 0, throttle: 0, ...apoapsisAt(90e3) } }, defs)).toBe(true);
  });

  it('folds the full resource groups into one line and shows the groups in use', () => {
    const groups = [
      { id: 'a', label: 'Booster', bars: [{ resourceId: 'x', name: 'X', fraction: 0.62, amount: '62 %', primary: true }] },
      { id: 'b', label: 'Upper', bars: [{ resourceId: 'x', name: 'X', fraction: 1, amount: '100 %', primary: true }] },
      { id: 'c', label: 'Capsule', bars: [{ resourceId: 'y', name: 'Y', fraction: 1, amount: '100 %', primary: true }] },
    ];
    expect(summarizeResources(groups)).toEqual({ inUse: [{ id: 'a', label: 'Booster', fraction: 0.62, amount: '62 %', detail: 'X 62 %' }], full: ['Upper', 'Capsule'] });
    // A group is one line: the resource that runs out first.
    const two = [{ ...groups[0]!, bars: [...groups[0]!.bars, { resourceId: 'z', name: 'Z', fraction: 0.55, amount: '55 %', primary: true }] }];
    expect(summarizeResources(two).inUse[0]).toMatchObject({ fraction: 0.55, amount: '55 %', detail: 'X 62 % · Z 55 %' });
    // All full (on the pad): one folded line.
    const full = groups.map((g) => ({ ...g, bars: g.bars.map((b) => ({ ...b, fraction: 1 })) }));
    expect(summarizeResources(full)).toEqual({ inUse: [], full: ['Booster', 'Upper', 'Capsule'] });
  });

  it('opens the landing-target rows only with a prediction, in an entry or while descending', () => {
    const orbit = snap('lunarOrbit');
    expect(landingTargetExpanded(orbit, defs)).toBe(false);
    expect(landingTargetExpanded(snap('lunarSurface'), defs)).toBe(false);
    const lt = orbit.readouts.landingTarget!;
    const predicted = { ...orbit, readouts: { ...orbit.readouts, landingTarget: { ...lt, predicted: { kind: 'impact' as const, ut: orbit.ut + 100, latitude: 0, longitude: 0, missDistance: 10, missBearingDeg: 0 } } } };
    expect(landingTargetExpanded(predicted, defs)).toBe(true);
    const descent = { ...orbit, readouts: { ...orbit.readouts, verticalSpeed: -12, ...periapsisAt(-40_000) } };
    expect(landingTargetExpanded(descent, defs)).toBe(true);
  });

  it('reads "on target" only when the vessel sits on the landing target', () => {
    const s = snap('lunarOrbit');
    const lt = s.readouts.landingTarget!;
    const at = (distance: number): string => describeLandingTarget({ ...s, readouts: { ...s.readouts, landingTarget: { ...lt, distance, bearingDeg: 87 } } })!.bearing;
    expect(at(0.3)).toBe('on target');
    expect(at(0.6)).toBe('087°');
    expect(at(400)).toBe('087°');
  });

  it('draws few resources as full-height tank gauges on the systems page, many as bars', () => {
    const g = globalThis as unknown as { Path2D?: unknown };
    g.Path2D ??= class {};
    const paintSystems = (s: SimSnapshot): { texts: string[]; tallest: number } => {
      const texts: string[] = [];
      let tallest = 0;
      const ctx = new Proxy({} as Record<string | symbol, unknown>, {
        get(t, prop) {
          if (prop in t) return t[prop];
          if (prop === 'measureText') return (x: string) => ({ width: x.length * 10 });
          if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => ({ addColorStop: () => undefined });
          if (prop === 'fillText') return (x: string) => void texts.push(x);
          // Every fill but the page background (the whole canvas).
          if (prop === 'fillRect') return (_x: number, _y: number, _w: number, hh: number) => void (hh < 768 && (tallest = Math.max(tallest, hh)));
          return () => undefined;
        },
        set(t, prop, value) {
          t[prop] = value;
          return true;
        },
      }) as unknown as OffscreenCanvasRenderingContext2D;
      createMfdPainter().paint(ctx, 1024, 768, 'systems', s, defs);
      return { texts, tallest };
    };
    // Entry: the capsule's ablator alone is one tank gauge filling the column's height.
    const sim = createFakeSim(defs, { scene: 'reentry', parts: labVehicleParts(defs, { capsule: 0.8 }, ['capsule']) });
    const capsule = paintSystems(tagLabVehicle(sim.snapshot()));
    expect(capsule.texts).toEqual(expect.arrayContaining(['KESTREL CAPSULE', 'ABLATOR', `80${NBSP}%`]));
    // The tallest fill is the tank's track above the low zone (90 % of the tube).
    expect(capsule.tallest, 'tank track height').toBeGreaterThan(768 * 0.4);
    // The full stack on the pad (more than six resources): bars, no tall tank.
    const pad = paintSystems(snap('pad'));
    expect(pad.tallest).toBeLessThan(768 * 0.2);
  });

  it('balances the key-help columns by height', () => {
    // The default binding groups: Attitude 7, Throttle 6, SAS 9, Translation 6, Systems 3, Time 5, Views 12, Cockpit 3.
    const heights = [7, 6, 9, 6, 3, 5, 12, 3].map((x) => x + 1.6);
    const cols = balanceColumns(heights, 3);
    const sums = cols.map((c) => c.reduce((a, i) => a + heights[i]!, 0));
    expect(cols.flat().sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    for (const c of cols) expect(c).toEqual([...c].sort((a, b) => a - b));
    expect(cols[0]![0]).toBe(0);
    expect(Math.max(...sums) - Math.min(...sums)).toBeLessThanOrEqual(3);
  });
});

/**
 * Round 6: what the whole-mission flight in the real app showed wrong (out/screens/mission/): title-cased milestone
 * ids, a stage read as empty while its tanks were full, a chute light read against the wrong chutes, Mach in vacuum.
 */
describe('round-6 mission read-outs', () => {
  const MISSION_VEHICLE = 'meridian-lunar';
  /** The lab snapshot flying the mission vehicle with the parts of the given stage groups and fills (kg by resource). */
  const missionSnap = (scene: FakeScene, groups: readonly string[], fill: (partId: string, resource: string, capacity: number) => number, patch: Partial<SimSnapshot> = {}): SimSnapshot => {
    const base = snap(scene);
    const vehicle = defs.vehicles[MISSION_VEHICLE]!;
    const parts: PartSnapshot[] = vehicle.parts
      .filter((p) => groups.includes(p.stageGroup))
      .map((p) => ({
        instanceId: p.id,
        craftId: FAKE_VESSEL_ID,
        stageGroup: p.stageGroup,
        stageLabel: vehicle.stageGroups.find((g) => g.id === p.stageGroup)?.label ?? p.stageGroup,
        stageOrder: vehicle.stageGroups.findIndex((g) => g.id === p.stageGroup),
        def: p.def,
        localPos: v3.new(0, 0, 0),
        localRot: quat.identity(),
        tempSkin: 290,
        maxTemp: 1400,
        resources: Object.fromEntries((defs.parts[p.def]!.resources ?? []).map((r) => [r.resource, fill(p.id, r.resource, r.capacity)])),
        modules: [],
        shielded: false,
        panel: null,
      }));
    return {
      ...base,
      ...patch,
      // The staging panel is the mission vehicle's as its session states it: every stage with its action kinds and
      // what it says about itself (the words about a stage are read from there).
      staging: vehicleStaging(vehicle, describeStageWords(vehicle, (id) => defs.parts[id]), patch.staging ?? base.staging),
      vessels: base.vessels.map((v) => (v.id === base.activeVesselId ? { ...v, vehicleId: MISSION_VEHICLE, crafts: v.crafts.map((c) => ({ ...c, vehicleId: MISSION_VEHICLE })), parts } : v)),
    };
  };

  it('reads a stage group by its main supply, not by its spent ullage motors or the ablator', () => {
    // M-2 a few seconds after ignition (out/screens/mission/04: "Meridian M-2 0 %" while the tanks held 95 %):
    // the ullage motors' solid propellant is gone by design, the tanks are nearly full.
    const s = missionSnap('ascent', ['m2', 'capsule'], (_part, res, cap) => (res === 'SolidProp' ? 0 : res === 'Ablator' ? 0.58 * cap : res === 'RCSProp' ? 0.93 * cap : 0.95 * cap));
    const groups = describeResources(s, defs);
    const m2 = groups.find((g) => g.id === 'm2')!;
    expect(m2.bars.filter((b) => b.primary).map((b) => b.resourceId).sort()).toEqual(['LH2', 'LOX']);
    const lines = summarizeResources(groups).inUse;
    const m2Line = lines.find((l) => l.id === 'm2')!;
    expect(n(m2Line.amount)).toBe('95 %');
    expect(n(m2Line.detail)).toContain('Solid propellant 0 %');
    // The capsule's line is its RCS supply; the ablator is the entry panel's heat shield (58 %), not a tank.
    const cap = lines.find((l) => l.id === 'capsule')!;
    expect(n(cap.amount)).toBe('93 %');
    expect(n(cap.detail)).toContain('Ablator 58 %');
    // A capsule whose only resource is its heat shield (the lab's) has no resource line at all.
    const shieldOnly = groups.map((g) => (g.id === 'capsule' ? { ...g, bars: g.bars.filter((b) => b.resourceId === 'Ablator') } : g));
    expect(summarizeResources(shieldOnly).inUse.map((l) => l.id)).toEqual(['m2']);
    expect(summarizeResources(shieldOnly).full).toEqual([]);
  });

  it('names the chutes the envelope light is about: the mains once the drogues are out', () => {
    // At the drogue deploy (7 256 m, 111 m/s): the sim's light is the NEXT chute stage's, the mains' (RISKY above
    // 4 500 m), while the drogues opened inside their envelope (flight record: chuteEnvelope 0 = safe).
    const base = snap('chutes');
    const at = (nextStage: number, env: 'safe' | 'risky' | 'unsafe'): SimSnapshot =>
      missionSnap('chutes', ['capsule'], (_p, _r, c) => c, { staging: { ...base.staging, nextStage }, readouts: { ...base.readouts, chuteEnvelope: env } });
    const mains = describeChuteEnvelope(at(9, 'risky'), defs)!;
    expect(mains.label).toBe('Main deploy');
    expect(mains.light).toBe('RISKY');
    expect(mains.tone).toBe('caution');
    expect(n(mains.detail)).toBe(
      'Deploying the mains now: RISKY. Safe below 4 500 m, under 95.0 m/s and under 2.8 kPa dynamic pressure; the canopies fail above 130.0 m/s or above 4.5 kPa dynamic pressure.',
    );
    const drogues = describeChuteEnvelope(at(8, 'unsafe'), defs)!;
    expect([drogues.label, drogues.light, drogues.tone]).toEqual(['Drogue deploy', 'UNSAFE', 'warning']);
    expect(describeChuteEnvelope({ ...base, readouts: { ...base.readouts, chuteEnvelope: null } }, defs)).toBeNull();
  });

  it('gives a coasting stage its full-throttle acceleration whatever gravity the sim last computed its TWR at', () => {
    // At the Moon's SOI (out/screens/mission/08: "Heron descent stage · Δv 3 547 m/s · 0.00 m/s²"): the sim's
    // TWR was computed near the Earth before the rails coast, the HUD multiplied it by the Moon's 0.001 m/s^2.
    const m0 = 45_000;
    const mprop = 30_000;
    const engine = defs.parts['lyra-d']!.modules.find((m) => m.type === 'engine')!;
    if (engine.type !== 'engine') throw new Error('lyra-d has no engine');
    const ve = engine.ispVac * 9.80665;
    const burnTime = mprop / (engine.thrustVac / ve);
    const base = missionSnap('translunar', ['capsule'], (_p, _r, c) => c);
    const stages = base.staging.stages.map((x) => ({ ...x }));
    // Stage index 4 ignites the descent engine (lyra-d); its TWR is stale (Earth gravity at 10 000 km).
    stages[4] = { ...stages[4]!, fired: true, deltaVVac: ve * Math.log(m0 / (m0 - mprop)), deltaVNow: ve * Math.log(m0 / (m0 - mprop)), burnTime, twr: engine.thrustVac / (m0 * 1.49), propellantFraction: 0.92 };
    const s = { ...base, staging: { ...base.staging, stages, nextStage: 5 } };
    expect(stageAcceleration(s, 4)).toBeCloseTo(engine.thrustVac / m0, 6);
    const tile = describeStages(s, defs).tiles[4]!;
    expect(tile.thrustLabel).toBe('Accel');
    expect(n(tile.thrustValue)).toBe(`${(engine.thrustVac / m0).toFixed(2)} m/s²`);
  });

  it('shows no Mach number or angle of attack outside an atmosphere', () => {
    // The sim keeps a nominal 275 m/s speed of sound in vacuum: M 26.8 at 184 km, M 4 at the Moon.
    const orbit = snap('lowOrbit');
    expect(orbit.readouts.altitudeAsl).toBeGreaterThan(defs.bodies.earth!.atmosphere!.simTop);
    const vac = describeAirData({ ...orbit, readouts: { ...orbit.readouts, mach: 26.8 } }, defs);
    expect([vac.mach, vac.aoa]).toEqual(['—', '—']);
    const moon = snap('lunarOrbit');
    expect(describeAirData({ ...moon, readouts: { ...moon.readouts, mach: 3.99 } }, defs).mach).toBe('—');
    const asc = snap('ascent');
    expect(asc.readouts.altitudeAsl).toBeLessThan(defs.bodies.earth!.atmosphere!.simTop);
    expect(n(describeAirData({ ...asc, readouts: { ...asc.readouts, mach: 1.17 } }, defs).mach)).toBe('M 1.17');
  });

  it('names milestones by their title in the scenario data, never by the id', () => {
    const s = missionSnap('lowOrbit', ['capsule'], (_p, _r, c) => c, { scenario: { id: 'lunar-direct', startKind: 'pad', stagesAlreadyFired: 0 }, missionScenarioId: 'lunar-direct' });
    const t = (id: string): string => n(milestoneTitle(id, s, defs));
    expect(t('TLI_COMPLETE')).toBe('TLI complete');
    expect(t('MOON_SOI_ENTER')).toBe("Entered the Moon's sphere of influence");
    expect(t('EARTH_PERIGEE_TARGETED')).toBe('Entry corridor targeted');
    for (const m of defs.scenarios['lunar-direct']!.milestones) expect(t(m.id), m.id).toBe(m.title);
  });

  it('on the menu path names milestones from the mission the snapshot names, not from the universe the craft flies in (B02 of docs/qa/v2/trailer-platform-feedback.md)', () => {
    // The universe's scenario has no milestones: the launched craft's objectives are those of its mission
    // (SimSnapshot.missionScenarioId). Before the field the HUD looked in `scenario` and said "Milestone reached".
    const universe = { id: 'local-universe', startKind: 'none' as const, stagesAlreadyFired: 0 };
    expect(defs.scenarios[universe.id]!.milestones).toEqual([]);
    const s = missionSnap('lowOrbit', ['capsule'], (_p, _r, c) => c, { scenario: universe, missionScenarioId: 'lunar-direct' });
    for (const m of defs.scenarios['lunar-direct']!.milestones) expect(n(milestoneTitle(m.id, s, defs)), m.id).toBe(m.title);
    expect(milestoneSoiBody('MOON_SOI_ENTER', s, defs)).toBe('moon');
    // A craft without objectives (null): no rules, whatever the session's own scenario has.
    const none = missionSnap('lowOrbit', ['capsule'], (_p, _r, c) => c, { scenario: { id: 'lunar-direct', startKind: 'pad', stagesAlreadyFired: 0 }, missionScenarioId: null });
    expect(n(milestoneTitle('TLI_COMPLETE', none, defs))).toBe('Milestone reached');
    expect(milestoneSoiBody('MOON_SOI_ENTER', none, defs)).toBeNull();
    // A producer that does not state the mission (the field absent): the rules of the session's own scenario.
    const { missionScenarioId: _stated, ...older } = missionSnap('lowOrbit', ['capsule'], (_p, _r, c) => c, { scenario: { id: 'lunar-direct', startKind: 'pad', stagesAlreadyFired: 0 } });
    expect(n(milestoneTitle('TLI_COMPLETE', older, defs))).toBe('TLI complete');
    const { missionScenarioId: _none, ...olderMenu } = s;
    expect(n(milestoneTitle('TLI_COMPLETE', olderMenu, defs))).toBe('Milestone reached');
  });

  it('words a milestone without a title from its trigger and the definitions, never from the id', () => {
    // The same scenario with its titles taken out.
    const scenario = defs.scenarios['lunar-direct']!;
    const plain = { ...defs, scenarios: { ...defs.scenarios, 'lunar-direct': { ...scenario, milestones: scenario.milestones.map(({ title: _title, ...m }) => m) } } };
    // The staging panel of the mission vehicle as its session states it: a stage's label is read from there,
    // never from a vehicle definition.
    const stages = defs.vehicles[MISSION_VEHICLE]!.stages.map((st) => ({ label: st.label, icon: st.icon, fired: false, deltaVVac: 0, deltaVNow: 0, twr: 0, burnTime: 0, propellantFraction: null, actionKinds: st.actions.map((a) => a.kind as string), burnLabel: null, thrustVac: 0, weightFlowVac: 0, actionChutes: st.actions.map(() => null), chuteEnvelopes: null }));
    const s = missionSnap('lowOrbit', ['capsule'], (_p, _r, c) => c, { scenario: { id: 'lunar-direct', startKind: 'pad', stagesAlreadyFired: 0 }, missionScenarioId: 'lunar-direct', staging: { nextStage: 0, stages, lockout: false } });
    const t = (id: string): string => n(milestoneTitle(id, s, plain));
    expect(n(milestoneTitle('STAGE_SEP_1', { ...s, vessels: s.vessels.map((v) => ({ ...v, vehicleId: 'no-such-vehicle' })) }, plain))).toBe('M-1 separation');
    expect(t('LIFTOFF')).toBe('Lift-off');
    expect(t('STAGE_SEP_1')).toBe('M-1 separation');
    expect(t('EARTH_ORBIT')).toBe('Earth orbit reached');
    expect(t('TLI_COMPLETE')).toBe('Moon encounter predicted');
    expect(t('MOON_SOI_ENTER')).toBe('Entered the Moon sphere of influence');
    expect(t('LUNAR_TOUCHDOWN')).toBe('Moon touchdown');
    expect(t('EARTH_PERIGEE_TARGETED')).toBe('Earth periapsis targeted · 30.0 km to 60.0 km');
    expect(t('ENTRY_INTERFACE')).toBe('Down through 122.0 km');
    expect(t('DROGUE_DEPLOY')).toBe('Drogues deployed');
    expect(t('SPLASHDOWN')).toBe('Splashdown');
    expect(t('NOT_A_RULE')).toBe('Milestone reached');
    // No title-cased ids ("Tli Complete", "Moon Soi Enter") anywhere in the scenario.
    for (const m of plain.scenarios['lunar-direct']!.milestones) {
      const munged = m.id
        .toLowerCase()
        .split('_')
        .map((w) => w[0]!.toUpperCase() + w.slice(1))
        .join(' ');
      // (Two ids happen to title-case into their right name.)
      if (munged !== 'Splashdown' && munged !== 'Max Q') expect(t(m.id)).not.toBe(munged);
    }
    expect(milestoneSoiBody('MOON_SOI_ENTER', s, defs)).toBe('moon');
    expect(milestoneSoiBody('TLI_COMPLETE', s, defs)).toBeNull();
  });
});

/** Round 7: what the real game reaches and the lab did not. */
describe('round-7 real-flight values', () => {
  it('formats the real mission extremes to fit their windows', () => {
    expect(n(formatWarp(100_000))).toBe('×100k');
    expect(n(formatWarp(1000))).toBe('×1k');
    expect(n(formatWarp(4))).toBe('×4');
    // The navball speed readout: whole m/s from 10 km/s (a lunar return's 10 835.5 m/s).
    expect(n(formatSpeedReadout(10_835.5))).toBe('10 836 m/s');
    expect(n(formatSpeedReadout(7788.54))).toBe('7 788.5 m/s');
  });

  it('reads the height over the ground in AUTO near it, landed included, never below zero', () => {
    // Landed at Tranquility Base, 1 902 m below the Moon's datum, standing on the gear.
    const surface = snap('lunarSurface');
    const landed = { ...surface, readouts: { ...surface.readouts, altitudeAsl: -1902, altitudeRadar: 2.1 } };
    const f = describeFlight(landed);
    expect(f.altitudeSource).toBe('radar');
    expect(n(f.altitude)).toBe('2.1 m');
    // The lift-off continues from that number: 54 m up, the same reference.
    const up = { ...landed, readouts: { ...landed.readouts, altitudeAsl: -1850, altitudeRadar: 54 } };
    expect(n(describeFlight(up).altitude)).toBe('54.0 m');
    // Afloat slightly below sea level: 0, not "−0.1 m".
    expect(n(describeFlight({ ...landed, readouts: { ...landed.readouts, altitudeRadar: -0.1 } }).altitude)).toBe('0.0 m');
    // The MFD flight and landing pages read the same.
    expect(buildMfdPage('flight', landed, defs).rows[0]).toMatchObject({ label: 'Radar alt', value: f.altitude });
    expect(buildMfdPage('landing', landed, defs).rows[0]!.value).toBe(f.altitude);
    // Above 2 km: sea level / datum again.
    expect(describeFlight({ ...landed, readouts: { ...landed.readouts, altitudeAsl: 3000, altitudeRadar: 4900 } }).altitudeSource).toBe('asl');
  });

  it('resolves down-range and cross-range only along a real ground track', () => {
    // A vertical climb drifting 2 m/s sideways at 300 m/s up (pitch 89.6 deg): no track.
    expect(hasGroundTrack(2, 300)).toBe(false);
    expect(hasGroundTrack(9, 202)).toBe(false);
    // A pitched-over ascent, a lunar approach, an entry: a track.
    expect(hasGroundTrack(120, 300)).toBe(true);
    expect(hasGroundTrack(8, -2)).toBe(true);
    expect(hasGroundTrack(7783, -504)).toBe(true);
    // Hovering: none.
    expect(hasGroundTrack(0.5, 0)).toBe(false);
    const asc = snap('ascent');
    const lt = asc.readouts.landingTarget!;
    const climb = { ...asc, readouts: { ...asc.readouts, horizontalSpeed: 2, verticalSpeed: 300, landingTarget: { ...lt, downRange: 1.2e6, crossRange: -2.0e6, predicted: null } } };
    const rows = landingTargetRows(describeLandingTarget(climb)!);
    expect(rows.map((r) => r[0])).not.toContain('Down-range');
    expect(rows.map((r) => r[0])).not.toContain('Cross-range');
  });

  it('shows no chute light without air: in lunar orbit and on the Moon the ENT page reads "—"', () => {
    for (const scene of ['lunarOrbit', 'lunarSurface'] as const) {
      const base = snap(scene);
      const s = { ...base, readouts: { ...base.readouts, chuteEnvelope: 'safe' as const } };
      expect(describeChuteEnvelope(s, defs), scene).toBeNull();
      const row = buildMfdPage('entry', s, defs).rows.find((r) => r.label === 'Chutes')!;
      expect(row.value, scene).toBe('—');
    }
    // Above the Earth's atmosphere too (low orbit, 200 km).
    const orbit = snap('lowOrbit');
    expect(describeChuteEnvelope({ ...orbit, readouts: { ...orbit.readouts, chuteEnvelope: 'risky' } }, defs)).toBeNull();
  });

  it('gives every stage its vacuum delta-v, so the rows add up to the total', () => {
    const pad = snap('pad');
    // At the pad's pressure the sim's per-stage figures fall (the lunar lift-off stage to a third of its vacuum figure).
    const stages = pad.staging.stages.map((x) => ({ ...x, deltaVNow: x.deltaVVac * 0.3 }));
    const s = { ...pad, staging: { ...pad.staging, stages } };
    const st = describeStages(s, defs);
    for (const [i, t] of st.tiles.entries()) {
      if (!t.hasEngines) continue;
      expect(t.deltaV, `stage ${i + 1}`).toBe(formatDeltaV(stages[i]!.deltaVVac));
    }
    // (The rows' sum against the header is asserted on the lab's pad, whose stage figures are computed: screens spec.)
  });
});
