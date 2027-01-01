/**
 * A PILOT WHO GOES FROM ONE SHIP TO ANOTHER by what is to be seen out of the cockpit and on its instruments, and with the stick, the
 * levers, the keys and the holds a player has. Nothing here is known to the game: it looks five times a second, as well as an eye can,
 * and asks for what a hand can ask for. (Beside the line and over the slope it sees as sharp as an eye does; speeds, distances and its place
 * on the track it reads exactly.)
 */
import type { ActionArg } from '@/core/contracts/control';
import type { HookModuleDef, LaunchBarModuleDef } from '@/core/contracts/machines';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { structureOf, type Vessel } from '@/sim/vessel';

/** What an eye tells apart, rad, and how often a hand answers it, s. */
const SHARP = 0.02 * DEG;
export const LOOKS = 0.2;

/** A deck as a pilot knows it from its plan: the line to land along and the catapult to go to, in the axes of the ship. */
export interface Deck {
  /** Where to aim at, and the way from there along the line; the slope, rad. */
  aim: Vec3;
  along: Vec3;
  glide: number;
  shuttle: Vec3;
  track: Vec3;
}

/** What is to be seen at one moment. */
export interface Seen {
  time: number;
  // The instruments.
  airspeed: number;
  climb: number;
  height: number;
  heading: number;
  pitch: number;
  bank: number;
  fuel: number;
  flaps: number;
  /** The gear is down and locked; the hook is told to be down; the wheels are on something; how fast it goes by, m/s. */
  gear: boolean;
  hook: boolean;
  touches: boolean;
  pace: number;
  /** Of the launch bar, and whether a wire pulls. */
  bar: 'off' | 'on' | 'stroke';
  wire: boolean;
  /** Of each ship. */
  ships: Record<string, ShipSeen>;
}

export interface ShipSeen {
  /** Of her landing line, and how fast she goes along it and to starboard of it, m/s: by the map. */
  course: number;
  ahead: number;
  aside: number;
  /** Before the place to aim at, to starboard of the line, and over the slope, m: by angles as sharp as an eye is. */
  before: number;
  beside: number;
  over: number;
  /** As the deck is seen that one stands on: the launch bar from the shuttle, along its track and to starboard of it, m; the nose off the track, rad. */
  toShuttle: number;
  offTrack: number;
  askew: number;
}

/** What hands and keys reach. A stick that is not named is let go, a lever stays where it stands, be it there by the assist. A key answers null when it was done, else why not. */
export interface Cockpit {
  hands(levers: Readonly<Record<string, number>>): void;
  press(key: string, arg?: ActionArg): string | null;
}

const seenAt = (x: number, far: number): number => far * Math.tan(SHARP * Math.round(Math.atan2(x, far) / SHARP));
const turned = (a: number): number => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));

/** From the state of the craft and of the ships, as a cockpit has it. `spin`: of the body, in the axes the vessels are told in. */
export function look(time: number, jet: Vessel, ships: Readonly<Record<string, Pick<Vessel, 'r' | 'v' | 'q'>>>, decks: Readonly<Record<string, Deck>>, spin: Vec3, radius: number): Seen {
  const up = v3.normalize(jet.r);
  const east = v3.normalize(v3.cross(spin, up));
  const north = v3.cross(up, east);
  const over = v3.sub(jet.v, v3.cross(spin, jet.r));
  const nose = quat.rotate(jet.q, v3.unitY());
  const right = quat.rotate(jet.q, v3.unitX());
  const { parts } = jet;
  const modules = parts.flatMap((p) => p.modules);
  const defs = parts.flatMap((p) => p.def.modules);
  const hook = modules.find((m) => m.type === 'hook')!;
  const bar = modules.find((m) => m.type === 'launchBar')!;
  const barAt = v3.add(jet.r, quat.rotate(jet.q, v3.fromTuple((defs.find((m) => m.type === 'launchBar') as LaunchBarModuleDef).at)));
  // (Where the hook goes when it hangs: a pilot knows how far under and behind the eye that is.)
  const hookAt = v3.add(jet.r, quat.rotate(jet.q, v3.fromTuple((defs.find((m) => m.type === 'hook') as HookModuleDef).at)));
  const flap = modules[defs.findIndex((m) => m.type === 'surface' && m.channel === 'flap')];
  const wheels = structureOf(jet).fitted.wheels;
  const ground = wheels.find((w) => w.state.surface > 0);
  return {
    time,
    airspeed: v3.len(over),
    climb: v3.dot(over, up),
    height: v3.len(jet.r) - radius,
    heading: Math.atan2(v3.dot(nose, east), v3.dot(nose, north)),
    pitch: Math.asin(v3.dot(nose, up)),
    bank: Math.atan2(-v3.dot(right, up), v3.dot(quat.rotate(jet.q, v3.unitZ()), up)),
    fuel: parts.reduce((s, p) => s + p.resources.reduce((a, b) => a + b, 0), 0),
    flaps: flap?.type === 'surface' ? flap.at : 0,
    gear: wheels.every((w) => w.down.every(Boolean)),
    hook: hook.type === 'hook' && hook.down,
    touches: ground !== undefined,
    pace: ground === undefined ? Infinity : Math.hypot(...wheels.filter((w) => w.state.surface > 0).slice(0, 1).map((w) => Math.hypot(w.state.ahead, w.state.aside))),
    bar: bar.type === 'launchBar' ? bar.phase : 'off',
    wire: hook.type === 'hook' && hook.force > 0,
    ships: Object.fromEntries(
      Object.entries(ships).map(([id, ship]) => {
        const deck = decks[id]!;
        const own = (p: Vec3): Vec3 => v3.add(ship.r, quat.rotate(ship.q, p));
        const aim = own(deck.aim);
        const top = v3.normalize(aim);
        const along = v3.normalize(v3.reject(quat.rotate(ship.q, deck.along), top));
        const side = v3.cross(along, top);
        const pace = v3.sub(ship.v, v3.cross(spin, ship.r));
        const d = v3.sub(hookAt, aim);
        const before = -v3.dot(d, along);
        const far = Math.max(1, Math.abs(before));
        const e = v3.normalize(v3.cross(spin, top));
        const shuttle = own(deck.shuttle);
        const track = quat.rotate(ship.q, deck.track);
        const abeam = v3.cross(track, quat.rotate(ship.q, v3.unitZ()));
        const b = v3.sub(barAt, shuttle);
        return [
          id,
          {
            course: Math.atan2(v3.dot(along, e), v3.dot(along, v3.cross(top, e))),
            ahead: v3.dot(pace, along),
            aside: v3.dot(pace, side),
            before,
            beside: seenAt(v3.dot(d, side), far),
            over: seenAt(v3.dot(d, top) - before * Math.tan(deck.glide), far),
            toShuttle: -v3.dot(b, track),
            offTrack: v3.dot(b, abeam),
            askew: Math.asin(clamp(v3.dot(nose, abeam), -1, 1)),
          },
        ];
      }),
    ),
  };
}

type Stage = 'start' | 'taxi' | 'hitched' | 'power' | 'shot' | 'climb' | 'transit' | 'final' | 'deck' | 'around' | 'stopped' | 'stands';

export interface Plan {
  from: string;
  to: string;
  /** To go there at, m/s. */
  speed?: number;
  /** Speed of the approach, m/s. */
  approach: number;
  /** The jet begins its way down this far out, m. */
  final?: number;
  /** On the first pass they aim so much too far, m. */
  long?: number;
  /** They have come in before and stand with the parking brake set. */
  again?: boolean;
}

/** Nose wheel: what full stick turns it by, rad; from there to the main wheels, m; slower than this it turns all the way, m/s. */
const LOCK = 1.309;
const BASE = 5.55;
const CREEP = 3;
/** What the lens of a deck shows, rad. */
const SLOPE = 3.5 * DEG;
/** Away from the line while they come round, and the height they come round at, under the slope where it begins, m. */
const ABEAM = 5000;
const PATTERN = 300;

export class DeckPilot {
  stage: Stage = 'start';
  /** What happened, with its time. */
  readonly log: { t: number; what: string }[] = [];
  /** Passes that ended without a wire, and why. */
  readonly passes: { kind: 'wire' | 'bolter' | 'waved off'; why: string }[] = [];
  #since = 0;
  #next = -Infinity;
  #last: Seen | null = null;
  readonly #held = new Map<string, number>();
  #pressed = new Set<string>();
  readonly #did = new Map<string, number>();
  #levers: Readonly<Record<string, number>> = {};
  #slowed = 0;
  #sum = 0;
  #aside = 0;
  #inbound = false;

  constructor(
    private readonly craft: Cockpit,
    private readonly plan: Plan,
  ) {}

  #go(stage: Stage, s: Seen, why = ''): void {
    this.stage = stage;
    this.#since = s.time;
    this.#pressed.clear();
    this.log.push({ t: s.time, what: `${stage}${why === '' ? '' : `: ${why}`}` });
  }
  #hands(levers: Readonly<Record<string, number>>): void {
    if (JSON.stringify(levers) === JSON.stringify(this.#levers)) return;
    this.#levers = levers;
    this.craft.hands(levers);
  }
  /** A key once in a stage. */
  #once(key: string, as = key): void {
    if (this.#pressed.has(as)) return;
    this.#pressed.add(as);
    this.#press(key);
  }
  /** A number on the card of holds. Not again for next to nothing. */
  #hold(id: string, value: number, least = 0): void {
    const had = this.#held.get(id);
    if (had !== undefined && Math.abs(had - value) <= least) return;
    this.#held.set(id, value);
    // (A way and a height cannot both be kept.)
    if (id === 'holdPath' || id === 'holdAltitude') this.#held.delete(id === 'holdPath' ? 'holdAltitude' : 'holdPath');
    this.#press(id, { kind: 'number', value });
  }
  #letGo(): void {
    for (const id of this.#held.keys()) this.#press(id);
    this.#held.clear();
  }

  /** At every picture; it answers five times a second. */
  see(s: Seen): void {
    if (s.time < this.#next) return;
    this.#next = s.time + LOOKS;
    this.#act(s);
    this.#last = s;
  }

  #act(s: Seen): void {
    const { plan } = this;
    const age = s.time - this.#since;
    const from = s.ships[plan.from]!;
    const to = s.ships[plan.to]!;
    switch (this.stage) {
      case 'start':
        this.#once('engine');
        if (plan.again) this.#once('park');
        if (age > 4) this.#go('taxi', s);
        break;
      case 'taxi':
        this.#taxi(s, from);
        break;
      case 'hitched':
        this.#hands({ brake: 0 });
        this.#once('flapsOut');
        if (age > 0.5) this.#once('flapsOut', 'more');
        if (age > 1 && s.flaps > 0.98) this.#go('power', s);
        break;
      case 'power':
        this.#hands({ power: 1 });
        if (age < 3) break;
        {
          const no = this.craft.press('launch');
          if (no === null) this.#go('shot', s);
          else if (!this.#pressed.has(no)) {
            this.#pressed.add(no);
            this.log.push({ t: s.time, what: `"launch": ${no}` });
          }
        }
        break;
      case 'shot':
        if (s.bar !== 'stroke' && age > 1) this.#go('climb', s, `${s.airspeed.toFixed(1)} m/s`);
        break;
      case 'climb':
        // (Hands off: she keeps the way she was shot; the gear in as soon as she climbs.)
        this.#hold('holdPath', 8 * DEG);
        if (s.climb > 2 && s.height > 30) this.#once('gear');
        if (s.airspeed > 100) {
          this.#once('flapsIn');
          this.#once('flapsIn', 'all');
        }
        if (s.height > 150 && s.airspeed > 120) this.#go('transit', s);
        break;
      case 'transit':
        this.#transit(s, to);
        break;
      case 'final':
        this.#final(s, to);
        break;
      case 'deck':
        this.#onDeck(s);
        break;
      case 'around':
        this.#around(s);
        break;
      case 'stopped':
        this.#hands({ power: 0, brake: 1 });
        if (age > 0.5) this.#once('hook');
        if (age > 1.5) this.#once('park');
        if (age > 3) this.#once('engine');
        if (age > 4) this.#go('stands', s);
        break;
      case 'stands':
        this.#hands({ power: 0 });
        break;
    }
  }

  /** On to the shuttle: along its track from behind, at the pace of a fast walk, and slowly over the last of it. */
  #taxi(s: Seen, on: ShipSeen): void {
    if (s.bar === 'on') {
      this.#go('hitched', s);
      return;
    }
    const gone = on.toShuttle;
    const pace = s.touches ? s.pace : 0;
    const want = gone < 0.4 ? 0 : clamp(0.35 * gone, 0.5, 4);
    // Look ahead along the track and turn for it.
    const ahead = clamp(gone * 0.5, 6, 14);
    const across = -on.offTrack - ahead * Math.sin(on.askew);
    const steer = Math.atan((2 * across * BASE) / (ahead * ahead));
    const full = LOCK * Math.min(1, (CREEP / Math.max(CREEP, pace)) ** 2);
    if (gone < 0.4 && pace < 0.3) {
      const no = this.craft.press('catapult');
      if (no === null) this.#go('hitched', s, `${gone.toFixed(2)} m, ${on.offTrack.toFixed(2)} m, ${(on.askew / DEG).toFixed(1)} deg`);
      else if (!this.#pressed.has(no)) {
        this.#pressed.add(no);
        this.log.push({ t: s.time, what: `"catapult": ${no}` });
      }
      this.#hands({ power: 0, brake: 1 });
      return;
    }
    const need = want - pace;
    this.#hands({ power: clamp(0.25 * need, 0, 0.3), brake: clamp(-0.4 * need, 0, 1), roll: clamp(steer / full, -1, 1) });
  }

  /** To a place well astern of her and abeam of her line, and from there round on to it. */
  #transit(s: Seen, to: ShipSeen): void {
    const { speed = 200, final = 6000 } = this.plan;
    const { before, beside } = to;
    if (!this.#inbound) this.#inbound = before > final + 3000;
    else if (before < final && Math.abs(beside) > 400) this.#inbound = false;
    this.#hands({});
    const near = Math.hypot(before, beside) < 16_000;
    this.#hold('holdAltitude', near ? PATTERN : 450);
    const goal = { before: final + 4500, beside: beside < 0 ? -ABEAM : ABEAM };
    const way = this.#inbound ? -Math.atan2(beside, Math.max(2500, 0.5 * (before - final))) : Math.atan2(goal.beside - beside, before - goal.before);
    this.#hold('holdHeading', turned(to.course + way), 0.2 * DEG);
    const slow = this.#inbound && Math.abs(beside) < 800;
    this.#hold('holdSpeed', slow ? 90 : near ? 120 : speed);
    if (slow && s.airspeed < 122) this.#dirty(s);
    if (this.#inbound && before < final) this.#go('final', s, `${before.toFixed(0)} m out, ${beside.toFixed(0)} m beside`);
  }

  /** Gear, flaps and hook down, each when it is not. */
  #dirty(s: Seen): void {
    if (!s.gear && this.#idle('gear', s, 8)) this.#press('gear');
    if (!s.hook && this.#idle('hook', s, 3)) this.#press('hook');
    if (s.airspeed < 115 && s.flaps < 0.99 && this.#idle('flapsOut', s, 5)) this.#press('flapsOut');
  }

  /** So long ago, s, that what the key does would be seen by now. */
  #idle(key: string, s: Seen, after: number): boolean {
    if (s.time - (this.#did.get(key) ?? -Infinity) < after) return false;
    this.#did.set(key, s.time);
    return true;
  }
  #press(key: string, arg?: ActionArg): void {
    const no = this.craft.press(key, arg);
    if (no !== null) this.log.push({ t: this.#last?.time ?? 0, what: `"${key}": ${no}` });
  }

  #final(s: Seen, at: ShipSeen): void {
    const { approach, long = 0 } = this.plan;
    const by = this.passes.length === 0 ? long : 0;
    const to = { ...at, before: at.before + by, over: at.over - by * Math.tan(SLOPE) };
    if (s.touches) {
      this.#touch(s);
      return;
    }
    this.#dirty(s);
    this.#hold('holdSpeed', approach);
    const d = to.before;
    const closing = Math.max(20, s.airspeed * Math.cos(s.heading - to.course) - to.ahead);
    // LINE: back on to it over a few seconds, and with her where she goes sideways.
    this.#sum = clamp(this.#sum + (Math.abs(to.beside) < 30 ? 0.01 * to.beside * LOOKS : 0), -2, 2);
    const wantSide = to.aside - clamp(0.14 * to.beside, -0.3 * s.airspeed, 0.3 * s.airspeed) - this.#sum;
    this.#hold('holdHeading', turned(to.course + Math.asin(clamp(wantSide / s.airspeed, -0.5, 0.5))), 0.05 * DEG);
    // SLOPE: level until it comes down to her, then along it.
    const slope = to.over;
    const catches = d > 2500 ? 0.1 : 0.25;
    const down = closing * Math.tan(SLOPE) + clamp(catches * slope, -4, 4);
    this.#hold('holdPath', slope < -12 && d > 1500 ? 0 : Math.asin(clamp(-down / s.airspeed, -0.12, 0.08)), 0.02 * DEG);
    this.#aside = to.beside;
    // Not good enough close in: round again. (Farther out the line swings more with the ship, and there is more room to come back to it.)
    if (d < 700 && d > 250 && (Math.abs(to.over) > 4 || Math.abs(to.beside) > 3 + 0.007 * d)) {
      this.passes.push({ kind: 'waved off', why: `${d.toFixed(0)} m out: ${to.over.toFixed(1)} m over the slope, ${to.beside.toFixed(1)} m beside` });
      this.#go('around', s, this.passes.at(-1)!.why);
    } else if (d < -150) {
      this.passes.push({ kind: 'waved off', why: 'never touched' });
      this.#go('around', s, 'never touched');
    }
  }

  #touch(s: Seen): void {
    this.#slowed = 0;
    this.#go('deck', s, `${s.airspeed.toFixed(1)} m/s, ${this.#aside.toFixed(1)} m beside`);
    this.#hands({ power: 1 });
  }

  /** On the deck at full power until the wire has her. */
  #onDeck(s: Seen): void {
    const age = s.time - this.#since;
    const was = this.#last!;
    const slowing = (was.airspeed - s.airspeed) / Math.max(1e-3, s.time - was.time);
    this.#slowed = slowing > 6 ? this.#slowed + 1 : this.#slowed;
    if (this.#slowed >= 2 && s.pace < 3) {
      this.passes.push({ kind: 'wire', why: '' });
      this.#go('stopped', s);
    } else if (this.#slowed < 2 && age > 0.7) {
      this.passes.push({ kind: 'bolter', why: `${this.#slowed} looks of slowing` });
      this.#go('around', s, 'no wire');
    }
  }

  /** Full power and up, then round for another. */
  #around(s: Seen): void {
    const age = s.time - this.#since;
    this.#sum = 0;
    if (age < 1.5 * LOOKS) this.#letGo();
    this.#hands({ power: 1, pitch: s.pitch < 8 * DEG && age < 4 ? 0.6 : 0 });
    if (age > 4) this.#hold('holdPath', 7 * DEG);
    if (s.height > 250 && age > 10) {
      this.#inbound = false;
      this.#go('transit', s);
    }
  }
}

