/**
 * Why a ship was lost, in one honest line, from the events and read-outs of the snapshots that led to it.
 *
 * The first thing that went wrong is the cause: a rocket that broke up in the air and fell for two minutes "broke up",
 * and the fall is only how it ended. The numbers are those of the last snapshot in which the ship was still whole.
 */
import type { DefLibrary, VehicleKind } from '@/core/contracts/defs';
import type { SimEvent, SimSnapshot } from '@/core/contracts/sim';
import { bendingAngle } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { enginesThrust } from './generic/common';

export interface FlightLoss {
  /** "Broke up: aerodynamic load at 12 km, 640 m/s". */
  cause: string;
  /** What to do differently next time; null when there is nothing useful to say. */
  advice: string | null;
  /** What was lost, where that is no ship. */
  craft?: string;
}

/** An air load (dynamic pressure x angle of attack, Pa rad) from which a break-up is the air's doing. */
const AIR_LOAD = 1000;
/** Air thinner than this, kg/m^3, neither turns a ship over nor fills a parachute that stops it. */
const THIN_AIR = 0.1;
/** A ship that turns faster than this, rad/s, tumbles: the load that breaks it is the tumble's. */
const TUMBLE = 0.7;
/** A capsule that falls into the air harder than this, g, is broken by the fall. */
const STEEP_FALL = 10;
/** A joint that gives way less than this far above where the ship stands, m, is a landing gone wrong, not a break-up in flight. */
const NEAR_GROUND = 30;
/** A path that reaches this high, m, comes in from far out. */
const FAR_OUT = 10_000_000;
/** The last read-outs of a ship are kept over this much time, s: the load that broke it is the peak just before. */
const LOAD_MEMORY = 0.5;
/** Reasons of `vesselRemoved` that are a loss (the others tidy up, or send the ship home). */
const LOST: ReadonlySet<string> = new Set(['burnedUp', 'impact', 'lost', 'pressure']);

/** What goes wrong up to this long after the link is back, s, is the outage's doing: the pilot has just got her hands back on the ship. */
const OUTAGE_AFTERMATH = 15;
/** The ship as the server has it is on the screen this long after the link is back, s. */
const SEEN_AGAIN = 2;

/** Events that damage a ship. */
const DAMAGE: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['collision', 'jointBroken', 'partDestroyed']);

/** What to do differently, by what went wrong. */
export const NEXT_TIME = {
  airLoad: 'Low down, keep the nose within a few degrees of the prograde marker.',
  tailFirst: 'It fell tail first. Keep the engines running until you are high up.',
  turnedOver: 'It had turned over. Low down, tilt it only a little, in short taps, and keep the nose on the prograde marker.',
  gLoad: 'Ease the throttle when the g-load climbs.',
  steep: 'It fell too steeply. Once the escape tower is gone, go on to orbit: the way down from there is gentle.',
  steepFromOrbit: 'It came down from orbit too steeply. Next time stop the burn sooner: the lowest point of the path is to stay in the upper air.',
  steepFromFar: 'It came back from far out on too low a path. Next time lift the lowest point of the path with a small burn, long before the air.',
  tooFast: 'It went too fast too low. Climb more steeply until the air is thin.',
  heat: 'Come in from orbit with the capsule alone, and with its heat shield first.',
  noShield: 'This ship has no heat shield. Keep its orbit above 150 km.',
  engines: 'Going up, keep the engines running until you are in orbit; coming down, brake with them in good time.',
  noAir: 'There is no air here to slow you down. Coming down, brake with the engines in good time; going up, keep them running.',
  thinAir: 'The air here is too thin for a parachute to stop a ship. Coming down, brake with the engines in good time; going up, keep them running.',
  spun: 'It turned too fast. Steer in short taps.',
  torn: 'The parachutes tore off: the ship was too fast for them. Open the first ones low down, and the next only when those have slowed the ship.',
  parachutes: 'Going up, keep the engines running; coming down, open the parachutes in good time.',
};

/** Craft that were never on the way to orbit, and what their pilot hears who hit the ground with one; `all`: whatever broke it. */
const OTHER_CRAFT: Partial<Record<VehicleKind, { craft: string; advice: string | null; all: boolean }>> = {
  ground: { craft: 'car', advice: 'Take rough ground and slopes slowly, and brake in good time.', all: true },
  aircraft: { craft: 'plane', advice: 'Come down slowly, with the wings level and the nose a little up.', all: false },
  sea: { craft: 'boat', advice: null, all: true },
};

/** Air at the ground of a body, kg/m^3. */
function airOver(body: DefLibrary['bodies'][string] | undefined): number {
  const air = body?.atmosphere;
  if (!air) return 0;
  return air.model === 'exponential' ? (air.rho0 ?? 0) : air.model === 'table' ? (air.table?.[0]?.rho ?? 0) : 1.225;
}

interface Flown {
  altitude: number;
  height: number;
  speed: number;
  gLoad: number;
  airLoad: number;
  tailFirst: boolean;
  tumbles: boolean;
  underPower: boolean;
  climbs: boolean;
  /** The air at the ground of the body it was at, kg/m^3, and whether it was where that is thick. */
  air: number;
  thick: boolean;
}

const distance = (m: number): string => (Math.abs(m) >= 10_000 ? `${Math.round(m / 1000)} km` : Math.abs(m) >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const speed = (v: number): string => (v >= 2000 ? `${(v / 1000).toFixed(1)} km/s` : `${Math.round(v)} m/s`);

export class FlightLossWatch {
  constructor(private readonly defs: Pick<DefLibrary, 'bodies' | 'vehicles'>) {}

  private shipId: string | null = null;
  private craftId: string | null = null;
  private first: FlightLoss | null = null;
  private ended = false;
  private last: Flown | null = null;
  private fromFar = false;
  private fromOrbit = false;
  private peakLoad = { air: 0, g: 0, ut: -Infinity };
  private met: { speed: number; what: 'ground' | 'water' | 'launch pad' } | null = null;
  /** The last collision that destroyed no part, and its time: a joint that gives way with it is its doing. */
  private struck: { loss: FlightLoss; ut: number } | null = null;
  /** The ships around, as they were last seen whole, and the callsign of another pilot who owns one: what is hit may be gone in the snapshot that tells it. */
  private readonly others = new Map<string, { name: string; callsign: string | null }>();
  /** The link is lost; the universe time it came back at; and the parts the ship had when it was lost (null: looked at). */
  private away = false;
  private backUt = -Infinity;
  private seenUt = 0;
  private partsAtLoss: number | null = null;
  /** The height of the read-outs is the middle's: what it reads while the ship stands. */
  private standing = 0;
  private other: (typeof OTHER_CRAFT)[VehicleKind];
  /** What the ship was built with to come down again. */
  private built = { shield: false, canopies: false };
  private torn = false;

  /** What broke of the ship under the pilot while it still flies: the cause it will be lost for, if it is. */
  get damage(): FlightLoss | null {
    return this.ended ? null : this.first;
  }

  /** What the last update said. */
  get loss(): FlightLoss | null {
    return this.ended ? this.first : null;
  }

  /**
   * The loss, once the ship is gone; null while it flies (also damaged). Call it with every snapshot drained: it lives on
   * their events. `linkLost`: the ship flies without its pilot, and what happens to it is not her doing.
   */
  update(s: SimSnapshot, linkLost = false): FlightLoss | null {
    if (linkLost && !this.away) this.partsAtLoss = this.partsOf(s);
    // (The time the server flew on alone is passed in one step, a moment after the link is back: the outage ends with it.)
    const caughtUp = this.seenUt - this.backUt < SEEN_AGAIN && s.simUt - this.seenUt > 1;
    if (!linkLost && (this.away || caughtUp)) this.backUt = s.simUt;
    this.away = linkLost;
    this.seenUt = s.simUt;
    const active = s.activeVesselId;
    if (active !== null && active !== this.shipId) {
      // (What broke the ship is told of the vessel it was, with the news that the pilot sits in a piece of it.)
      for (const e of s.events) if (e.vesselId === this.shipId && DAMAGE.has(e.type)) this.hear(e, s);
      this.board(active, s);
    }
    const v = this.shipId !== null ? s.vessels.find((x) => x.id === this.shipId) : undefined;
    // A ship that stands on a pad is a new flight, whatever happened to one of its name before.
    if (v?.situation === 'prelaunch' && this.ended) this.begin(v.id);
    if (this.shipId === null) return null;
    const mine = v?.crafts[0]?.ownerId ?? null;
    for (const x of s.vessels) if (x.id !== this.shipId && x.parts.length > 0 && !this.others.get(x.id)?.callsign) this.others.set(x.id, { name: x.name, callsign: x.crafts.find((c) => c.ownerId !== null && c.ownerId !== mine)?.ownerCallsign ?? null });
    for (const e of s.events) if (e.vesselId === this.shipId) this.hear(e, s);
    this.lookAfterOutage(s);
    if (s.mission.failed && !this.ended) {
      this.ended = true;
      this.note({ cause: s.mission.failureReason ?? 'The ship is lost', advice: null }, s);
    }
    if (this.ended) return this.first;
    if (active !== null) this.remember(s);
    return null;
  }

  /** Parts that are gone when the link is back went while nobody steered: no event tells of it. */
  private lookAfterOutage(s: SimSnapshot): void {
    if (this.away || this.partsAtLoss === null) return;
    const parts = this.partsOf(s);
    // (The ship as the server has it comes a moment after the link; a stage dropped meanwhile is no damage.)
    if (s.simUt - this.backUt > SEEN_AGAIN || s.events.some((e) => e.type === 'stageFired' || e.type === 'decoupled')) this.partsAtLoss = null;
    else if (parts > 0 && parts < this.partsAtLoss) {
      this.partsAtLoss = null;
      this.first ??= { cause: 'Broke up while the connection was lost', advice: null };
    }
  }

  private partsOf(s: SimSnapshot): number {
    return s.vessels.find((v) => v.id === this.shipId)?.parts.length ?? 0;
  }

  /** Another vessel under the pilot: what is left of the ship (it broke up, or docked, or parted) goes on with its damage; any other is a new flight. */
  private board(id: string, s: SimSnapshot): void {
    const crafts = s.vessels.find((v) => v.id === id)?.crafts ?? [];
    if (!this.ended && crafts.some((c) => c.id === this.craftId || (c.parent !== null && c.parent === this.craftId))) this.shipId = id;
    else this.begin(id);
    this.craftId = s.vessels.find((v) => v.id === id)?.helm?.craftId ?? crafts[0]?.id ?? null;
  }

  private begin(id: string): void {
    this.shipId = id;
    this.first = this.last = this.met = this.struck = null;
    this.standing = 0;
    this.fromFar = this.fromOrbit = false;
    this.built = { shield: false, canopies: false };
    this.torn = false;
    this.others.clear();
    this.ended = false;
    this.peakLoad = { air: 0, g: 0, ut: -Infinity };
    this.backUt = -Infinity;
    this.partsAtLoss = null;
  }

  private remember(s: SimSnapshot): void {
    const r = s.readouts;
    const v = s.vessels.find((x) => x.id === this.shipId);
    if (v) this.other = OTHER_CRAFT[this.defs.vehicles[v.vehicleId]?.kind ?? 'launcher'];
    if (v?.situation === 'prelaunch') this.standing = r.altitudeRadar;
    for (const p of v?.parts ?? [])
      for (const m of p.modules) {
        if (m.type === 'heatShield') this.built.shield = true;
        else if (m.type === 'parachute') this.built.canopies = true;
      }
    this.fromOrbit ||= v?.situation === 'orbiting';
    const airLoad = r.dynamicPressure * bendingAngle(r.angleOfAttack);
    if (r.dynamicPressure < 1) this.fromFar = r.apoapsisAltitudeAsl > FAR_OUT;
    this.last = { altitude: r.altitudeAsl, height: r.altitudeRadar, speed: r.speedSurface, gLoad: r.gLoad, airLoad, tailFirst: Math.abs(r.angleOfAttack) > Math.PI / 2, tumbles: v !== undefined && v3.len(v.w) > TUMBLE, underPower: v !== undefined && enginesThrust(v) > 0, climbs: r.verticalSpeed > 0, air: airOver(this.defs.bodies[v?.bodyId ?? '']), thick: (v?.aero.airDensity ?? 0) > THIN_AIR };
    if (s.simUt - this.peakLoad.ut > LOAD_MEMORY) this.peakLoad = { air: airLoad, g: r.gLoad, ut: s.simUt };
    else this.peakLoad = { air: Math.max(this.peakLoad.air, airLoad), g: Math.max(this.peakLoad.g, r.gLoad), ut: this.peakLoad.ut };
  }

  private hear(e: SimEvent, s: SimSnapshot): void {
    const at = this.last;
    const where = at ? ` at ${distance(at.altitude)}, ${speed(at.speed)}` : '';
    switch (e.type) {
      case 'touchdown':
        this.met = { speed: e.speed, what: e.surface === 'water' ? 'water' : 'ground' };
        return;
      case 'chuteFailed':
        this.torn = true;
        return;
      case 'splash':
        this.met = { speed: e.speed, what: 'water' };
        return;
      case 'jointBroken':
        if (this.struck?.ut === e.ut) this.note(this.struck.loss, s);
        else if (!this.low()) this.note(this.brokeUp(where), s);
        else if (this.met?.what === 'launch pad') this.note(this.hitGround(), s);
        return;
      case 'collision': {
        // What it left behind (nobody commands it): close to the ground that is the clamps it stood on, and higher up
        // bumping into a dropped piece is not the cause of anything.
        const other = s.vessels.find((x) => x.id === e.otherVesselId);
        const own = s.vessels.find((x) => x.id === this.shipId);
        const whom = this.others.get(e.otherVesselId);
        if (other && !whom?.callsign && other.vehicleId === (own ?? other).vehicleId && other.crafts.every((c) => c.commandPart === null)) {
          if (this.low()) this.met = { speed: e.relSpeed, what: 'launch pad' };
          return;
        }
        const loss: FlightLoss = { cause: `Collided with ${whom?.callsign ? `${whom.callsign}'s ` : ''}${whom?.name ?? 'another craft'} at ${speed(e.relSpeed)}`, advice: null };
        if (e.partsDestroyed.length === 0) this.struck = { loss, ut: e.ut };
        else this.note(loss, s);
        return;
      }
      case 'partDestroyed':
        if (e.cause === 'overheat') this.note({ cause: `Burned up: heating${where}`, advice: this.heated() }, s);
        else if (e.cause === 'impact') this.note(this.hitGround(), s);
        else if (e.cause === 'overstress') this.note({ cause: `Crushed: air pressure${where}`, advice: null }, s);
        else if (e.cause === 'explosion') this.note({ cause: `Exploded${where}`, advice: null }, s);
        return;
      case 'crewLost':
        this.ended = true;
        this.note(
          /G-LOC|decelerat/i.test(e.cause)
            ? { cause: `Crew lost: ${Math.round(Math.max(this.peakLoad.g, at?.gLoad ?? 0))} g for too long${where}`, advice: this.last?.underPower ? NEXT_TIME.gLoad : this.steep() }
            : { cause: `Crew lost: ${e.cause.toLowerCase()}${where}`, advice: null },
          s,
        );
        return;
      case 'vesselRemoved':
        if (!LOST.has(e.reason)) return;
        this.ended = true;
        this.note(e.reason === 'burnedUp' ? { cause: `Burned up: heating${where}`, advice: this.heated() } : e.reason === 'impact' ? this.hitGround() : { cause: `Lost${where}`, advice: null }, s);
        return;
      default:
    }
  }

  private low(): boolean {
    return this.last !== null && this.last.height - this.standing < NEAR_GROUND;
  }

  /** The first damage of a flight is its cause; a ship that then lands safely was not lost. */
  private note(loss: FlightLoss, s: SimSnapshot): void {
    const outage = this.away ? 'while the connection was lost' : s.simUt - this.backUt < OUTAGE_AFTERMATH ? 'right after the connection was lost' : null;
    if (this.first) return;
    const { other } = this;
    const advice = outage !== null || loss.advice === null ? null : other?.all ? other.advice : loss.advice;
    this.first = { cause: outage === null ? loss.cause : `${loss.cause}, ${outage}`, advice, ...(other ? { craft: other.craft } : {}) };
  }

  private brokeUp(where: string): FlightLoss {
    const air = Math.max(this.peakLoad.air, this.last?.airLoad ?? 0);
    const g = Math.max(this.peakLoad.g, this.last?.gLoad ?? 0);
    // (A capsule comes in tail first as it should: what breaks it is the fall, not the air from the side.)
    if (this.last?.tailFirst && !this.last.tumbles && !this.last.underPower && this.built.shield && g > STEEP_FALL) return { cause: `Broke up: ${Math.round(g)} g${where}`, advice: this.steep() };
    if (air >= AIR_LOAD) return { cause: `Broke up: aerodynamic load${where}`, advice: !this.last?.tailFirst ? NEXT_TIME.airLoad : this.last.underPower ? NEXT_TIME.turnedOver : NEXT_TIME.tailFirst };
    return { cause: `Broke up: ${Math.round(g)} g${where}`, advice: !this.last?.tumbles ? NEXT_TIME.gLoad : this.last.thick ? NEXT_TIME.turnedOver : NEXT_TIME.spun };
  }

  private get inAir(): boolean {
    return this.last?.air !== 0;
  }

  private steep(): string | null {
    if (!this.inAir) return null;
    return this.fromFar ? NEXT_TIME.steepFromFar : this.fromOrbit ? NEXT_TIME.steepFromOrbit : NEXT_TIME.steep;
  }

  private hitGround(): FlightLoss {
    const met = this.met;
    const cause = met === null ? `Came down too fast: ${speed(this.last?.speed ?? 0)}` : `${met.what === 'launch pad' ? 'Fell back onto' : 'Hit'} the ${met.what} at ${speed(met.speed)}`;
    return { cause, advice: this.other ? this.other.advice : !this.inAir ? NEXT_TIME.noAir : (this.last?.air ?? 1) < THIN_AIR ? NEXT_TIME.thinAir : this.torn ? NEXT_TIME.torn : this.built.canopies ? NEXT_TIME.parachutes : NEXT_TIME.engines };
  }

  private heated(): string | null {
    if (!this.inAir) return null;
    return this.last?.underPower && this.last.climbs && this.last.altitude < 80_000 ? NEXT_TIME.tooFast : this.built.shield ? NEXT_TIME.heat : NEXT_TIME.noShield;
  }
}
