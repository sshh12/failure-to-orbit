/**
 * TRIALS OF A VEHICLE: how fast it goes, how soon it stops, how tight it turns, measured by driving it in the simulation and written into its
 * file (`VehicleDef.handling`), where laws and plans read them. Nobody types such a number by hand.
 *
 *   npm run trials -- <vehicle id | all> [--dry]
 *
 * A trial sees a vehicle through its rig, which stands it somewhere, holds its levers and says how it moves. A rig is a line in `RIGS`; a
 * vehicle whose way of moving has none, or that moves only in space, is left as it is and the tool says so.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DefLibrary, TyreDef, VehicleDef } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { getSection, loadDefs } from '@/core/defs/loader';
import { flatTerrain } from '../../tests/unit/session/fixtures';
import { onWheels } from '../../tests/unit/sim-modules/flying';
import { airTrials } from './airTrials';
import { Flight } from './flying';

const VEHICLES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'defs', 'vehicles');

export type Handling = Record<string, number>;

/** A vehicle on wheels, on a plane without end. SI and radians. */
export interface GroundRig {
  /** Seconds of one step. */
  readonly dt: number;
  /** What needs no driving: wheelbase, clearance. */
  readonly known: Handling;
  /** At rest, its nose uphill, on ground this steep and this rough (m between hollow and crest). */
  stand(slope: number, rough: number): void;
  /** Throttle -1..1, brake 0..1, steering -1..1, held until the next call. */
  levers(throttle: number, brake: number, steer: number): void;
  step(): void;
  /** Along its nose at the start and aside; how far it has turned in all; g of shaking at the driver; cosine of its lean; kg of what it runs on. */
  read(): { ahead: number; aside: number; turned: number; speed: number; shake: number; upright: number; fuel: number };
}

const DEG = Math.PI / 180;
/** A run that has not ended by then does not end, s. */
const LONGEST = 600;
/** At this speed a turning circle is measured: faster it slides, slower it takes all day, m/s. */
const TURNING_SPEED = 3;
/** Roughness of open country, m, and the shaking a driver bears for long, g. */
const COUNTRY = 0.15;
const BEARABLE = 0.4;
/** Leaning more than this it has gone over. */
const OVER = Math.cos(45 * DEG);

/** Steps until `done` says so; false when the time is up or it has gone over. */
function run(rig: GroundRig, done: (s: ReturnType<GroundRig['read']>, t: number) => boolean, most = LONGEST): boolean {
  for (let t = 0; t < most; t += rig.dt) {
    rig.step();
    const s = rig.read();
    if (s.upright < OVER) return false;
    if (done(s, t + rig.dt)) return true;
  }
  return false;
}

/** Holds a speed with throttle and brake. */
const holdSpeed = (rig: GroundRig, speed: number, steer: number): void => {
  const short = speed - rig.read().speed;
  rig.levers(Math.min(1, Math.max(0, short)), Math.min(1, Math.max(0, -short - 0.5)), steer);
};

/** Full throttle on level ground until it gains no more; then what it uses for a metre, and the brakes. */
function flatOut(rig: GroundRig): { topSpeed: number; stoppingDistance: number; range: number } {
  rig.stand(0, 0);
  const full = rig.read().fuel;
  rig.levers(1, 0, 0);
  let before = 0;
  let next = 5;
  run(rig, (s, t) => {
    if (t < next) return false;
    const gained = s.speed - before;
    before = s.speed;
    next += 5;
    return gained < 0.05;
  });
  const top = rig.read();
  run(rig, (_, t) => t >= 60, 61);
  const later = rig.read();
  const used = (top.fuel - later.fuel) / (later.ahead - top.ahead);
  rig.levers(0, 1, 0);
  run(rig, (s) => s.speed < 0.05);
  return { topSpeed: top.speed, stoppingDistance: rig.read().ahead - later.ahead, range: used > 0 ? full / used : 0 };
}

/** Across the circle it drives at full lock. */
function turningCircle(rig: GroundRig): number {
  rig.stand(0, 0);
  run(rig, (s) => {
    holdSpeed(rig, TURNING_SPEED, 0);
    return s.speed > 0.95 * TURNING_SPEED;
  });
  // (The wheels take a moment to reach their lock: the circle is measured once it runs round.)
  const from = rig.read().turned;
  run(rig, (s) => {
    holdSpeed(rig, TURNING_SPEED, 1);
    return Math.abs(s.turned - from) > Math.PI / 2;
  });
  const start = rig.read();
  let across = 0;
  const round = run(rig, (s) => {
    holdSpeed(rig, TURNING_SPEED, 1);
    across = Math.max(across, Math.hypot(s.ahead - start.ahead, s.aside - start.aside));
    return Math.abs(s.turned - start.turned) >= 2 * Math.PI;
  });
  if (!round) throw new Error('it does not come round in its turning circle');
  return across;
}

/** The steepest hill it starts on and climbs, to the degree. */
function steepest(rig: GroundRig): number {
  let best = 0;
  for (let deg = 1; deg <= 45; deg++) {
    rig.stand(deg * DEG, 0);
    rig.levers(1, 0, 0);
    if (!run(rig, (s) => s.ahead > 5, 30)) break;
    best = deg * DEG;
  }
  return best;
}

/** The fastest over open country that a driver bears, to the metre a second. */
function overCountry(rig: GroundRig, topSpeed: number): number {
  let best = 1;
  for (let speed = 2; speed <= topSpeed; speed++) {
    rig.stand(0, COUNTRY);
    run(rig, (s) => {
      holdSpeed(rig, speed, 0);
      return s.speed > 0.95 * speed;
    }, 120);
    let sum = 0;
    let n = 0;
    const stood = run(rig, (s, t) => {
      holdSpeed(rig, speed, 0);
      sum += s.shake * s.shake;
      n++;
      return t >= 20;
    });
    if (!stood || Math.sqrt(sum / n) > BEARABLE) break;
    best = speed;
  }
  return best;
}

/** Every number a plan on wheels needs (`HANDLING.ground` of src/plan/state.ts), and the stopping distance. */
export function groundTrials(rig: GroundRig): Handling {
  const { topSpeed, stoppingDistance, range } = flatOut(rig);
  return { ...rig.known, topSpeed, stoppingDistance, range, turnDiameter: turningCircle(rig), grade: steepest(rig), roughSpeed: overCountry(rig, topSpeed) };
}

type Domain = 'air' | 'ground' | 'sea';
const WORDS: Record<Domain, string> = { air: 'fly', ground: 'drive', sea: 'sail' };

/** How a vehicle is measured in each domain the simulation can move it in. */
const RIGS: Partial<Record<Domain, (defs: DefLibrary, vehicle: string) => Handling>> = { air: flownBy };

/** Down to the lowest point of what it rolls on. */
function standsOf(defs: DefLibrary, vehicle: string): number {
  let lowest = 0;
  for (const { def } of defs.vehicles[vehicle]!.parts) for (const m of defs.parts[def]!.modules) if (m.type === 'wheels') for (const w of m.wheels) lowest = Math.min(lowest, w.at[2] - getSection<TyreDef>(defs, `tyres/${m.tyre}`).radius);
  return -lowest;
}

function flownBy(defs: DefLibrary, vehicle: string): Handling {
  const engines = defs.vehicles[vehicle]!.parts.flatMap(({ def }) => defs.parts[def]!.modules.flatMap((m) => (m.type === 'airEngine' ? [m] : [])));
  const throttle = Math.min(1, ...engines.map((e) => (e.max > e.mil ? e.milAt : 1)));
  const rolling = onWheels(defs, vehicle);
  return airTrials({ stands: standsOf(defs, vehicle), throttle, fly: (start) => new Flight(rolling, vehicle, start, flatTerrain) });
}

/** What a vehicle moves on, from its modules. */
function domainsOf(defs: DefLibrary, vehicle: VehicleDef): Domain[] {
  const kinds = new Set(vehicle.parts.flatMap((p) => defs.parts[p.def]?.modules.map((m) => m.type) ?? []));
  const out: Domain[] = [];
  // (A rudder alone is no wing.)
  if (vehicle.parts.some((p) => defs.parts[p.def]?.aero?.some((a) => a.kind === 'surface'))) out.push('air');
  else if (kinds.has('wheels')) out.push('ground');
  if (kinds.has('hull')) out.push('sea');
  return out;
}

/** Three figures: more would be weather. */
const rounded = (h: Handling): Handling => Object.fromEntries(Object.entries(h).map(([k, x]) => [k, Number(x.toPrecision(3))]));

/** The vehicle's file with these numbers in it and nothing else changed. */
export function withHandling(file: string, numbers: Handling): string {
  const vehicle = JSON.parse(file) as VehicleDef;
  vehicle.handling = { ...vehicle.handling, ...rounded(numbers) };
  return `${JSON.stringify(vehicle, null, 2)}\n`;
}

async function main(args: readonly string[]): Promise<void> {
  const wanted = args.find((a) => !a.startsWith('--'));
  const defs = await loadDefs(fsDefSource());
  const ids = wanted === 'all' ? Object.keys(defs.vehicles) : wanted !== undefined && defs.vehicles[wanted] ? [wanted] : [];
  if (ids.length === 0) throw new Error(`name a vehicle, or all: ${Object.keys(defs.vehicles).join(', ')}`);
  for (const id of ids) {
    const domains = domainsOf(defs, defs.vehicles[id]!);
    if (domains.length === 0) console.log(`${id}: moves only in space, nothing to measure`);
    for (const domain of domains) {
      const measure = RIGS[domain];
      if (!measure) {
        console.log(`${id}: the simulation cannot ${WORDS[domain]} it yet, nothing measured`);
        continue;
      }
      const numbers = rounded(measure(defs, id));
      console.log(`${id}: ${JSON.stringify(numbers)}`);
      const file = path.join(VEHICLES, `${id}.json`);
      if (!args.includes('--dry')) fs.writeFileSync(file, withHandling(fs.readFileSync(file, 'utf8'), numbers));
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
