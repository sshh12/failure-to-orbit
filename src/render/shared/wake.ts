/**
 * THE WAKE OF A CRAFT IN THE WATER, without a picture of it: the outline it has at the water, the track it leaves, and what
 * the water does along both - the white water at its sides and behind it, the churned band that takes the short waves away,
 * the two arms of waves. Pure: the same snapshot gives the same wake, and any renderer can draw it.
 *
 * Lengths in m, times in s, angles in rad. A track is kept on the turning body, so that what a ship leaves stays where it
 * left it; it is drawn on a plane of metres, x east and y north.
 */
import { saturate, v3, type Vec3 } from '@/core/math';

/** Points of a track, and how long its water is told from the sea: three times what the calm takes to fade by 1/e. */
export const TRACK_POINTS = 256;
const CALM_LIFE = 300;
const TRACK_LIFE = 3 * CALM_LIFE;
/** A hull that is met under way is taken to have kept its course for so long, s: what it did before nobody can say. */
const KEPT_COURSE = 120;
/** A hull that turns lays a point of its track after this much of it at the latest, rad. */
const TURN = 0.2;
/** What a hull leaves at the end of a way has run out within one step of its track after this time, s. */
const RUN_OUT = 10;
/** A hull is under way from this speed on, m/s. */
export const UNDER_WAY = 0.3;
/** Water thrown up this high comes down white all over, m. */
const WHITE_HEIGHT = 0.5;
/** Foam on the surface, without bubbles that come up after it, is gone by 1/e in this time. */
const FOAM_LIFE = 3.5;
/** Bubbles that last in churned water are about this wide, m, and rise as wide bubbles do: 0.71 sqrt(g d). */
const BUBBLE = 0.012;
/** Kinematic viscosity of water, m^2/s. */
const VISCOSITY = 1.1e-6;
/** The foam behind a hull lies in streaks as long as this share of its beam, or of a step of its track if that is longer; their pattern repeats after so many. */
const STREAK = 0.8;
export const STREAK_CELLS = 512;
/** How much of the short waves' variance the churned water takes away behind the stern. */
const CALM = 0.75;
/** No wave stands steeper than this without breaking (slope). */
const BREAKING = 0.35;
/** Foam or calm less than this, and waves flatter than a fifth of it, are not there. */
const FAINT = 0.03;
/** Of all waves of a moving point the longest that still stand behind it run at asin(1/sqrt 3) to its way: cos^2 of that. */
const KELVIN_COS2 = 2 / 3;

// ------------------------------------------------------------------------------------------------ the hull at the water

/** An outline is told at so many stations. */
const STATIONS = 33;

/** A craft at still water, in its own axes: +x starboard, +y ahead. */
export interface HullOutline {
  /** The half breadth at even steps from the stern (first) to the bow (last), about `centre`. */
  half: readonly number[];
  centre: readonly number[];
  /** y of the stern and of the bow. */
  stern: number;
  bow: number;
  beam: number;
  draught: number;
  /** Half the angle with which either end meets the water. */
  entrance: { bow: number; stern: number };
}

/** The outline of the convex solids a hull is made of, cut by the plane z = 0. Null: nothing of it reaches that plane. */
export function outlineOf(solids: readonly { points: readonly (readonly [number, number, number])[] }[], draught: number, steps = STATIONS): HullOutline | null {
  // Where the edges of a convex solid pass the plane are the corners of its cut; every pair of points on both sides will do,
  // for a point between two others adds nothing to the breadth.
  const cuts = solids.map((s) => {
    const low = s.points.filter((p) => p[2] < 0);
    const high = s.points.filter((p) => p[2] >= 0);
    return low.flatMap((a) =>
      high.map((b): [number, number] => {
        const t = -a[2] / (b[2] - a[2]);
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      }),
    );
  });
  const ys = cuts.flat().map((p) => p[1]);
  const stern = Math.min(...ys);
  const bow = Math.max(...ys);
  if (!(bow > stern)) return null;
  const half: number[] = [];
  const centre: number[] = [];
  for (let i = 0; i < steps; i++) {
    const y = i === steps - 1 ? bow : stern + ((bow - stern) * i) / (steps - 1);
    let from = Infinity;
    let to = -Infinity;
    for (const cut of cuts)
      for (const a of cut)
        for (const b of cut) {
          if ((a[1] - y) * (b[1] - y) > 0) continue;
          const x = a[1] === b[1] ? a[0] : a[0] + ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]);
          from = Math.min(from, x);
          to = Math.max(to, x);
        }
    // (Between two solids that do not touch the hull goes on.)
    half.push(to >= from ? (to - from) / 2 : half[i - 1]!);
    centre.push(to >= from ? (to + from) / 2 : centre[i - 1]!);
  }
  return finish(half, centre, stern, bow, draught);
}

/** A craft that is no hull lies in a round hole of the sea, half a ball deep. */
export function roundOutline(radius: number): HullOutline {
  const half = Array.from({ length: STATIONS }, (_, i) => radius * Math.sqrt(Math.max(0, 1 - ((2 * i) / (STATIONS - 1) - 1) ** 2)));
  return finish(half, half.map(() => 0), -radius, radius, radius);
}

function finish(half: number[], centre: number[], stern: number, bow: number, draught: number): HullOutline {
  const beam = 2 * Math.max(...half);
  const step = (bow - stern) / (half.length - 1);
  // An end's angle is that of the line from its tip to where the hull has half its breadth: a flat end meets the water square.
  const entrance = (from: readonly number[]): number => {
    const k = from.findIndex((h) => h >= beam / 4);
    if (k <= 0) return Math.PI / 2;
    return Math.atan2(beam / 4, step * (k - 1 + (beam / 4 - from[k - 1]!) / (from[k]! - from[k - 1]!)));
  };
  return { half, centre, stern, bow, beam, draught, entrance: { bow: entrance([...half].reverse()), stern: entrance(half) } };
}

// ------------------------------------------------------------------------------------------------ the track

/** Where a craft lies and how it moves over the sea, on the turning body. */
export interface HullPose {
  /** Its origin on the sea; the vertical there and the horizontal way it points (units); its velocity along the sea, m/s. */
  at: Vec3;
  up: Vec3;
  ahead: Vec3;
  velocity: Vec3;
  /** Rate of its turn about the vertical, rad/s, anticlockwise from above. */
  turning: number;
  /** Speed with which it pushes water aside, m/s. */
  through: number;
  ut: number;
  /** Where its origin was before and which way it pointed, the latest first, where that is known. */
  came?: () => readonly { at: Vec3; ahead: Vec3; ut: number }[];
}

/** What went through the water at one moment: both ends of the hull, and the speed of the one that leaves the track. */
export interface TrackPoint {
  /** The end that goes last and the end that goes first. */
  at: Vec3;
  lead: Vec3;
  speed: number;
  ut: number;
  /** How far the hull had come, in streaks of its foam. */
  come: number;
  /** 1; less towards the end of a track that was never seen being made. */
  left: number;
}

/** A piece of a track made without turning about: newest point first. */
export interface Way {
  astern: boolean;
  points: TrackPoint[];
}

/** The track of one hull, newest way first. */
export class Track {
  ways: Way[] = [];
  /** The first point of the first way is the craft itself. */
  live = false;
  /** The speed the white water about the craft tells of, m/s: the greatest of late, less as the foam it threw up fades. */
  stirred = 0;
  /** Its time now, s, by the clock of the craft it belongs to. */
  ut = 0;
  readonly spacing: number;
  /** How long the streaks of its foam are, m. */
  streak: number;

  /** `known`: it points where it goes, so how one that is met under way has come here is taken from how it moves now. */
  constructor(
    public outline: HullOutline,
    readonly known: boolean,
  ) {
    this.spacing = Math.max((outline.bow - outline.stern) / 8, 8);
    // (It only grows, with what the craft shows of itself: one that bobs would make the pattern swim.)
    this.streak = STREAK * Math.max(this.spacing, outline.beam);
  }

  /**
   * The craft is here now. Its track gets a point every `spacing` metres of the way, laid where the way reached it whatever
   * the time between two calls. A leap that the craft's speed does not explain begins a new track.
   */
  move(pose: HullPose): void {
    const o = this.outline;
    this.streak = Math.max(this.streak, STREAK * o.beam);
    const along = v3.dot(pose.velocity, pose.ahead);
    const astern = along < (this.live && this.ways[0]?.astern ? UNDER_WAY : -UNDER_WAY);
    const [tail, nose] = astern ? [o.bow, o.stern] : [o.stern, o.bow];
    const velocity = v3.addScaled(pose.velocity, v3.cross(pose.up, pose.ahead), pose.turning * tail);
    const p: TrackPoint = { at: v3.addScaled(pose.at, pose.ahead, tail), lead: v3.addScaled(pose.at, pose.ahead, nose), speed: v3.len(velocity), ut: pose.ut, come: 0, left: 1 };
    this.back(p.ut);
    const last = this.ways[0]?.points[0];
    // (Foam is as white as the square of the speed.)
    this.stirred = Math.max(pose.through, last && this.live ? this.stirred * Math.exp((last.ut - p.ut) / (2 * FOAM_LIFE)) : 0);
    if (last && this.live && this.ways[0]!.astern === astern) {
      const gone = v3.dist(p.at, last.at);
      const should = (Math.max(p.speed, last.speed) + UNDER_WAY) * (p.ut - last.ut);
      if (gone > this.spacing + 2 * should || gone < 0.25 * should - this.spacing || gone > this.spacing * TRACK_POINTS) this.ways = [];
    }
    if (last && this.ways.length > 0) p.come = last.come;
    if (this.ways.length === 0) this.ways = [{ astern, points: [p, ...(this.known ? this.before(p, velocity, pose, nose - tail) : [p])] }];
    else if (!this.live || this.ways[0]!.astern !== astern) this.ways.unshift({ astern, points: [p, p] });
    else this.lay(this.ways[0]!.points, p);
    this.live = true;
    this.ut = p.ut;
    this.forget(p.ut);
  }

  /** The craft is out of the water; what it left goes on fading. */
  lift(ut: number): void {
    this.live = false;
    this.ut = ut;
    this.back(ut);
    this.forget(ut);
  }

  /** Time ran back to `ut`: what came later has not been yet. */
  private back(ut: number): void {
    if (!this.ways[0] || this.ways[0].points[0]!.ut <= ut) return;
    this.stirred = 0;
    for (const way of this.ways) way.points = way.points.filter((p) => p.ut <= ut);
    this.ways = this.ways.filter((way) => way.points.length > 0);
    // (The first point is the craft's own place, which goes on from here.)
    this.ways[0]?.points.unshift(this.ways[0].points[0]!);
  }

  private lay(points: TrackPoint[], p: TrackPoint): void {
    let from = points[0]!;
    // (The water that lay behind a hull at rest may have been forgotten.)
    if (points.length < 2) points.push(from);
    points[0] = p;
    for (;;) {
      const last = points[1]!;
      // (Along the track, not by what the craft rocks to and fro meanwhile.)
      p.come = last.come + v3.dist(p.at, last.at) / this.streak;
      const u = v3.sub(from.at, last.at);
      const w = v3.sub(p.at, from.at);
      const uw = v3.dot(u, w);
      const ww = v3.dot(w, w);
      const turned = this.known ? heading(p, last) : 0;
      const far = v3.dist(p.at, last.at) >= this.spacing;
      if (ww === 0 || (!far && turned < TURN)) return;
      const before = heading(from, last);
      const t = Math.min(
        far ? saturate((Math.sqrt(uw * uw + ww * Math.max(0, this.spacing ** 2 - v3.dot(u, u))) - uw) / ww) : 1,
        turned >= TURN ? saturate((TURN - before) / Math.max(turned - before, 1e-9)) : 1,
      );
      const at = v3.lerp(from.at, p.at, t);
      from = { at, lead: v3.lerp(from.lead, p.lead, t), speed: from.speed + (p.speed - from.speed) * t, ut: from.ut + (p.ut - from.ut) * t, come: last.come + v3.dist(at, last.at) / this.streak, left: 1 };
      points.splice(1, 0, from);
    }
  }

  private forget(ut: number): void {
    let n = 0;
    for (const way of this.ways) {
      const old = way.points.findIndex((p, i) => n + i >= TRACK_POINTS || ut - p.ut > TRACK_LIFE);
      if (old >= 0) way.points.length = old;
      n += way.points.length;
    }
    this.ways = this.ways.filter((w, i) => w.points.length > 1 || (i === 0 && this.live && w.points.length > 0));
  }

  /**
   * The points behind a hull that nobody has watched so far: the arc its speed and its turn describe, no further back than a
   * quarter of a circle, paler towards its end.
   */
  private before(p: TrackPoint, velocity: Vec3, pose: HullPose, length: number): TrackPoint[] {
    const { stern, bow } = this.outline;
    const [tail, nose] = length < 0 ? [bow, stern] : [stern, bow];
    const told: TrackPoint[] = [];
    let last = p;
    for (const c of pose.came?.() ?? []) {
      const at = v3.addScaled(c.at, c.ahead, tail);
      const way = v3.dist(at, last.at);
      if (c.ut >= last.ut || way < 1) continue;
      told.push((last = { at, lead: v3.addScaled(c.at, c.ahead, nose), speed: way / (last.ut - c.ut), ut: c.ut, come: last.come - way / this.streak, left: 1 }));
    }
    if (told.length > 0) return told;
    if (p.speed < UNDER_WAY) return [p];
    const w = pose.turning;
    const e1 = v3.scale(velocity, 1 / p.speed);
    const e2 = v3.cross(pose.up, e1);
    const side = v3.cross(pose.up, pose.ahead);
    const turn = Math.max(Math.abs(w), 1e-9);
    const step = Math.min(this.spacing / p.speed, TURN / turn);
    const reach = Math.min(KEPT_COURSE, step * (TRACK_POINTS - 2), Math.PI / 2 / turn);
    const out: TrackPoint[] = [];
    for (let k = 1; k * step <= reach; k++) {
      const t = k * step;
      const a = w * t;
      const [s, c] = Math.abs(a) < 1e-4 ? [t, (a * t) / 2] : [Math.sin(a) / w, (1 - Math.cos(a)) / w];
      const at = v3.addScaled(v3.addScaled(p.at, e1, -p.speed * s), e2, p.speed * c);
      const ahead = v3.addScaled(v3.scale(pose.ahead, Math.cos(a)), side, -Math.sin(a));
      out.push({ at, lead: v3.addScaled(at, ahead, length), speed: p.speed, ut: p.ut - t, come: p.come - (p.speed * t) / this.streak, left: Math.min(1, 3 * (1 - t / reach)) });
    }
    return out.length > 0 ? out : [p];
  }
}

/** How far a hull points elsewhere at one point of its track than at another, rad. */
function heading(a: TrackPoint, b: TrackPoint): number {
  const u = v3.sub(a.lead, a.at);
  const w = v3.sub(b.lead, b.at);
  return Math.atan2(v3.len(v3.cross(u, w)), v3.dot(u, w));
}

// ------------------------------------------------------------------------------------------------ what the water does

/** How white water is, 0..1, that something moving through it at `speed` throws up: as high as that speed carries it. */
function whiteness(speed: number, gravity: number): number {
  return Math.min(1, (speed * speed) / (2 * gravity * WHITE_HEIGHT));
}

/** Time in which the white water behind a hull is gone by 1/e: its bubbles come up from half the depth of the hull. */
function whiteLife(draught: number, gravity: number): number {
  return draught / 2 / (0.71 * Math.sqrt(gravity * BUBBLE));
}

/**
 * The water a hull has gone through, `age` after it did at `speed`. `width`: of the churned band, from `stern`, what was
 * white there, to two and a half beams a length behind it, then ever slower wider; `white`: of the white water in its middle.
 * `calm`, 0..1: the share of the short waves' variance the churned water has taken: what one sees of a wake for minutes.
 */
function band(o: HullOutline, stern: number, speed: number, age: number): { width: number; white: number; calm: number } {
  const lengths = (speed * age) / (o.bow - o.stern);
  const near = Math.min(1, lengths);
  const width = Math.max(stern, 2.5 * o.beam * Math.max(1, lengths) ** 0.15);
  const white = Math.max(stern, 1.5 * o.beam);
  return { width: stern + (width - stern) * near, white: stern + (white - stern) * near, calm: CALM * Math.min(1, speed / 2) * Math.exp(-age / CALM_LIFE) };
}

/**
 * The arms: the waves a hull made at one moment that stand out most. They leave it at an angle to its way (both sides; `cos` and
 * `sin` of it), and what was made `age` ago is now `ahead` and `aside` of where the hull was then, as fast as a group of such
 * waves runs. Seen from a ship that goes straight on that is the angle of 19.5 degrees; behind one that turns the arms bend with
 * its track.
 *
 * A hull much shorter than the waves of its speed cannot make the longest of them: over a Froude number of 0.49 the waves as
 * long as itself stand out, and the wedge narrows (Rabaud and Moisy 2013).
 */
export function arms(speed: number, length: number, gravity: number, age: number): { cos: number; sin: number; wavelength: number; ahead: number; aside: number } {
  const c2 = Math.min(KELVIN_COS2, (gravity * length) / (2 * Math.PI * speed * speed));
  const cos = Math.sqrt(c2);
  const sin = Math.sqrt(1 - c2);
  const group = 0.5 * speed * cos * age;
  return { cos, sin, wavelength: (2 * Math.PI * speed * speed * c2) / gravity, ahead: group * cos, aside: group * sin };
}

/** Height of the wave a hull pushes up where it goes first (Noblesse and others 2008), never over the head of its speed. */
function bowWave(entrance: number, draught: number, speed: number, gravity: number): number {
  const head = (speed * speed) / gravity;
  return Math.min(head / 2, ((2.2 * head) / (1 + speed / Math.sqrt(gravity * Math.max(draught, 0.1)))) * (Math.tan(entrance) / Math.cos(entrance)));
}

/**
 * White water along a hull, `way` behind the end that goes first: how far it reaches out from the plating, m, and how much of
 * it is fresh, 0..1. A roll twice as wide as its wave is high, which a sharp bow throws up behind the stem only and a blunt
 * one in front of itself, then the thin layer the plating drags along (turbulent, on a flat plate).
 */
function sideWater(entrance: number, draught: number, speed: number, gravity: number, way: number): { reach: number; fresh: number } {
  const fresh = Math.exp(-way / (speed * FOAM_LIFE));
  const crest = (1.1 * speed * speed) / gravity / (1 + speed / Math.sqrt(gravity * Math.max(draught, 0.1)));
  const blunt = Math.sin(entrance) ** 2;
  const roll = 2 * bowWave(entrance, draught, speed, gravity) * (blunt + (1 - blunt) * Math.min(1, way / crest));
  return { reach: 0.37 * way * ((Math.max(way, 0.1) * speed) / VISCOSITY) ** -0.2 + roll * fresh, fresh };
}

// ------------------------------------------------------------------------------------------------ strips on the water

/** Numbers of a rib. */
export const RIB_FLOATS = 16;

/**
 * Cross-sections of strips on the plane, RIB_FLOATS numbers each; between two of a strip everything runs straight:
 *   0..3   its middle x, y, and the way from there to one edge x, y (the other edge lies opposite)
 *   4..7   foam 0..1; how many times the foam has faded by 1/e since; how far out from the middle it reaches at most, m; the calm 0..1
 *   8..11  the waves across it: phase in the middle, how much more at the edge; slope x, y at their steepest
 *   12     1 where foam lies on the crests of those waves only
 *   13     the place along a track, in streaks of its foam: fixed to the water, repeats every STREAK_CELLS
 */
export class Ribs {
  data = new Float32Array(RIB_FLOATS * 512);
  count = 0;
  readonly strips: { first: number; count: number }[] = [];

  clear(): void {
    this.count = 0;
    this.strips.length = 0;
  }

  begin(): void {
    this.strips.push({ first: this.count, count: 0 });
  }

  add(x: number, y: number, hx: number, hy: number, foam: number, faded: number, white: number, calm: number, phase = 0, lean = 0, sx = 0, sy = 0, waves = 0, along = 0): void {
    const at = this.count * RIB_FLOATS;
    if (at + RIB_FLOATS > this.data.length) {
      const wider = new Float32Array(this.data.length * 2);
      wider.set(this.data);
      this.data = wider;
    }
    const d = this.data;
    d[at] = x;
    d[at + 1] = y;
    d[at + 2] = hx;
    d[at + 3] = hy;
    d[at + 4] = foam;
    d[at + 5] = faded;
    d[at + 6] = white;
    d[at + 7] = calm;
    d[at + 8] = phase;
    d[at + 9] = lean;
    d[at + 10] = sx;
    d[at + 11] = sy;
    d[at + 12] = waves;
    d[at + 13] = along;
    this.count++;
    this.strips[this.strips.length - 1]!.count++;
  }
}

/** Place on the plane of a point of the turning body; null where the plane does not reach. */
export type Place = (p: Vec3) => { x: number; y: number } | null;

/** A line on the plane with what holds along it. Its columns are numbers per point, newest first. */
class Line {
  n = 0;
  private readonly column = (): Float64Array => new Float64Array(TRACK_POINTS + 2);
  readonly x = this.column();
  readonly y = this.column();
  /** The way along it towards its newer end, unit. */
  readonly tx = this.column();
  readonly ty = this.column();
  readonly half = this.column();
  readonly foam = this.column();
  readonly faded = this.column();
  readonly white = this.column();
  readonly calm = this.column();
  readonly along = this.column();
  readonly phase = this.column();
  /** The waves' way (unit), their number, rad/m, and their steepness: of an arm, 0 along any other line. */
  readonly rx = this.column();
  readonly ry = this.column();
  readonly k = this.column();
  readonly steep = this.column();
  private readonly port = this.column();
  private readonly starboard = this.column();

  /** The tangents. The newest piece grows from nothing to `step`; until then its end points where the piece behind it does. */
  course(hx: number, hy: number, step: number): void {
    const { n, x, y, tx, ty } = this;
    for (let i = 0; i < n; i++) {
      const a = Math.max(i - 1, 0);
      const b = Math.min(i + 1, n - 1);
      let dx = x[a]! - x[b]!;
      let dy = y[a]! - y[b]!;
      if (i === 0 && n > 2) {
        const bx = x[1]! - x[2]!;
        const by = y[1]! - y[2]!;
        const short = Math.max(0, step - Math.hypot(dx, dy)) / Math.max(Math.hypot(bx, by), 1e-6);
        dx += bx * short;
        dy += by * short;
      }
      const l = Math.hypot(dx, dy);
      tx[i] = l > 1e-3 ? dx / l : i > 0 ? tx[i - 1]! : hx;
      ty[i] = l > 1e-3 ? dy / l : i > 0 ? ty[i - 1]! : hy;
    }
  }

  /**
   * The line as a strip `half` wide to both sides, square to its way. Inside a turn tighter than that the ribs would cross:
   * there they end before they meet.
   */
  strip(out: Ribs, waves: boolean): void {
    const { n, x, y, tx, ty, half, port, starboard } = this;
    if (n < 2) return;
    port.set(half);
    starboard.set(half);
    for (let i = 0; i + 1 < n; i++) {
      const dx = x[i]! - x[i + 1]!;
      const dy = y[i]! - y[i + 1]!;
      // How far a metre of either rib reaches along the piece between them, to port (left of the way); starboard the other way.
      const a = tx[i]! * dy - ty[i]! * dx;
      const b = tx[i + 1]! * dy - ty[i + 1]! * dx;
      const room = 0.9 * (dx * dx + dy * dy);
      const left = Math.max(0, -a) + Math.max(0, b);
      const right = Math.max(0, a) + Math.max(0, -b);
      for (const k of [i, i + 1]) {
        if (left > 0) port[k] = Math.min(port[k]!, room / left);
        if (right > 0) starboard[k] = Math.min(starboard[k]!, room / right);
      }
    }
    out.begin();
    for (let i = 0; i < n; i++) {
      const nx = -ty[i]!;
      const ny = tx[i]!;
      const h = (port[i]! + starboard[i]!) / 2;
      const shift = (port[i]! - starboard[i]!) / 2;
      const lean = this.k[i]! * (this.rx[i]! * nx + this.ry[i]! * ny);
      const s = this.steep[i]!;
      out.add(x[i]! + nx * shift, y[i]! + ny * shift, nx * h, ny * h, this.foam[i]!, this.faded[i]!, Math.min(h, this.white[i]!), this.calm[i]!, this.phase[i]! + lean * shift, lean * h, s * this.rx[i]!, s * this.ry[i]!, waves ? 1 : 0, this.along[i]!);
    }
  }
}

const tail = new Line();
const stem = new Line();
const arm = new Line();

/**
 * What a craft does to the water, as strips: along its sides, behind it, and, where `withArms`, its two arms. Nothing for one
 * that lies still and has left nothing.
 */
export function wakeRibs(out: Ribs, track: Track, place: Place, gravity: number, withArms: boolean): void {
  const { outline: o, ut } = track;
  const length = o.bow - o.stern;
  const life = whiteLife(o.draught, gravity);
  /** The streaks before the pattern began anew: the numbers stay small, and nothing shows where it does. */
  const since = Math.floor((track.ways[0]?.points[0]?.come ?? 0) / STREAK_CELLS) * STREAK_CELLS;
  const end = track.live ? track.ways[0]!.points[0]! : null;
  const at = end && place(end.at);
  const lead = end && place(end.lead);
  /** The way she goes, unit. */
  let hx = 0;
  let hy = 1;
  if (at && lead) {
    const l = Math.hypot(lead.x - at.x, lead.y - at.y);
    hx = (lead.x - at.x) / l;
    hy = (lead.y - at.y) / l;
    sides(out, o, track.ways[0]!.astern, lead.x, lead.y, hx, hy, track.stirred, gravity);
  }
  // Over the last quarter of what a track can hold it fades, and so it does over the last quarter of its time.
  const longest = track.spacing * (TRACK_POINTS - 2);
  let gone = 0;
  let laid = 0;
  track.ways.forEach((way, w) => {
    const live = w === 0 && track.live && at !== null;
    const stern = 2 * (way.astern ? o.half[o.half.length - 1]! : o.half[0]!);
    const entrance = way.astern ? o.entrance.stern : o.entrance.bow;
    const { points } = way;
    // (Where the hull lay when it cast off, stopped or turned about, what it left has no edge.)
    const over = live ? 0 : Math.min(1, (ut - points[0]!.ut) / RUN_OUT);
    const whole = points.reduce((sum, p, i) => (i === 0 ? 0 : sum + v3.dist(p.at, points[i - 1]!.at)), 0);
    let along = 0;
    let n = 0;
    let seen = 0;
    for (const p of points) {
      const a = place(p.at);
      const b = withArms ? place(p.lead) : a;
      if (!a || !b) break;
      if (n > 0) {
        const step = Math.hypot(a.x - tail.x[n - 1]!, a.y - tail.y[n - 1]!);
        gone += step;
        along += step;
      }
      const age = ut - p.ut;
      const behind = (whole - along) / track.spacing;
      const left = p.left * (1 - over * Math.max(0, 1 - along / track.spacing)) * saturate(behind) * saturate(4 * Math.min(1 - gone / longest, 1 - age / TRACK_LIFE, 1 - ++laid / TRACK_POINTS));
      const white = whiteness(p.speed, gravity);
      const beside = p.speed < UNDER_WAY ? 0 : sideWater(entrance, o.draught, p.speed, gravity, length).reach;
      const f = band(o, stern + 2 * beside, p.speed, age);
      tail.x[n] = a.x;
      tail.y[n] = a.y;
      tail.half[n] = f.width / 2;
      tail.foam[n] = left * white;
      tail.faded[n] = age / life;
      tail.white[n] = f.white / 2;
      tail.calm[n] = left * f.calm;
      tail.along[n] = p.come - since;
      seen = Math.max(seen, tail.calm[n]!, left * white * Math.exp(-age / life));
      stem.x[n] = b.x;
      stem.y[n] = b.y;
      // (Of an arm: how much of it is left, its hull's speed, its age. A hull that sets off makes waves too short to draw at first.)
      stem.foam[n] = left * saturate(behind - 1);
      stem.k[n] = p.speed;
      stem.faded[n] = age;
      n++;
    }
    if (n < 2 || seen < FAINT) return;
    tail.n = stem.n = n;
    tail.course(hx, hy, track.spacing);
    if (live) underStern(o.beam / 2, hx, hy);
    tail.strip(out, false);
    if (!withArms) return;
    stem.course(hx, hy, track.spacing);
    for (const side of [1, -1]) armOf(out, side, length, entrance, o.draught, gravity, hx, hy, track.spacing);
  });
}

/** The band begins under the hull, or the water's edge would show between them. */
function underStern(overlap: number, hx: number, hy: number): void {
  const t = tail;
  for (const c of [t.x, t.y, t.tx, t.ty, t.half, t.foam, t.faded, t.white, t.calm, t.along]) c.copyWithin(1, 0, t.n);
  t.n++;
  t.x[0] = t.x[1]! + hx * overlap;
  t.y[0] = t.y[1]! + hy * overlap;
  t.tx[0] = hx;
  t.ty[0] = hy;
}

/**
 * One arm. Behind a point that goes straight on every wave stands still, seen from that point, which fixes its phase: at a
 * piece that was made `age` ago it is g age / (2 U cos) behind the crest at the bow. So the crests are laid where they
 * belong, and run on with the ship. An arm widens and flattens as the cube root of the way behind (the edge of a Kelvin wake).
 */
function armOf(out: Ribs, side: number, length: number, entrance: number, draught: number, gravity: number, hx: number, hy: number, step: number): void {
  const { n } = stem;
  let steepest = 0;
  for (let i = 0; i < n; i++) {
    // Where she hardly moved she made no waves to see; those she had made before run on without her.
    const speed = Math.max(stem.k[i]!, UNDER_WAY);
    const made = Math.min(1, speed / UNDER_WAY - 1);
    const age = stem.faded[i]!;
    const a = arms(speed, length, gravity, age);
    const dx = stem.tx[i]!;
    const dy = stem.ty[i]!;
    // Starboard of the way it went.
    const sx = side * dy;
    const sy = -side * dx;
    const waves = (speed * age) / a.wavelength;
    const widen = Math.cbrt(Math.max(1, waves));
    const wave = bowWave(entrance, draught, speed, gravity);
    // (The arm grows out of the bow's own wave over half a length of its waves.)
    const steep = Math.min(BREAKING, (Math.PI * wave) / (widen * a.wavelength)) * Math.min(1, 2 * waves) * made * stem.foam[i]!;
    arm.x[i] = stem.x[i]! + dx * a.ahead + sx * a.aside;
    arm.y[i] = stem.y[i]! + dy * a.ahead + sy * a.aside;
    arm.half[i] = 0.3 * a.wavelength * widen;
    arm.rx[i] = dx * a.cos + sx * a.sin;
    arm.ry[i] = dy * a.cos + sy * a.sin;
    arm.k[i] = (2 * Math.PI) / a.wavelength;
    arm.phase[i] = (-gravity * age) / (2 * speed * a.cos);
    arm.steep[i] = steep;
    // It is white where it is as steep as a wave can be.
    arm.foam[i] = (steep / BREAKING) ** 2 * whiteness(speed, gravity);
    arm.faded[i] = age / FOAM_LIFE;
    arm.white[i] = arm.half[i]!;
    if (i > 0) {
      // Inside a tight turn, or where waves overtake those of a ship that slows down, an arm runs back into itself: none there
      // that one could tell apart.
      const on = (arm.x[i - 1]! - arm.x[i]!) * dx + (arm.y[i - 1]! - arm.y[i]!) * dy;
      const whole = Math.hypot(stem.x[i]! - stem.x[i - 1]!, stem.y[i]! - stem.y[i - 1]!);
      const clear = whole > 1e-3 ? saturate((3 * on) / whole - 0.5) : 1;
      arm.steep[i] = arm.steep[i]! * clear;
      arm.foam[i] = arm.foam[i]! * clear;
    }
    steepest = Math.max(steepest, arm.steep[i]!);
  }
  if (steepest < FAINT / 5) return;
  arm.n = n;
  arm.course(hx, hy, step);
  arm.strip(out, true);
}

/** White water along both sides of a hull that moves through the water, from (x, y), the end that goes first; `h`: its way, unit. */
function sides(out: Ribs, o: HullOutline, astern: boolean, x: number, y: number, hx: number, hy: number, through: number, gravity: number): void {
  const white = whiteness(through, gravity);
  if (white < FAINT) return;
  const entrance = astern ? o.entrance.stern : o.entrance.bow;
  const last = o.half.length - 1;
  for (const side of [1, -1]) {
    // Along one side: to starboard of the way, and ahead.
    const px: number[] = [];
    const py: number[] = [];
    for (let i = 0; i <= last; i++) {
      const k = astern ? i : last - i;
      const yy = ((o.stern - o.bow) * i) / last;
      const middle = astern ? -o.centre[k]! : o.centre[k]!;
      if (i === 0) {
        px.push(middle);
        py.push(yy);
      }
      const xx = middle + side * o.half[k]!;
      if (Math.hypot(xx - px[px.length - 1]!, yy - py[py.length - 1]!) <= 0.01 * o.beam) continue;
      px.push(xx);
      py.push(yy);
    }
    let way = 0;
    let was = [0, 1];
    out.begin();
    for (let i = 0; i < px.length; i++) {
      let next = was;
      if (i + 1 < px.length) {
        const dx = px[i + 1]! - px[i]!;
        const dy = py[i + 1]! - py[i]!;
        const l = Math.hypot(dx, dy);
        next = [(-side * dy) / l, (side * dx) / l];
      }
      if (i > 0) way += Math.hypot(px[i]! - px[i - 1]!, py[i]! - py[i - 1]!);
      // Out of the plating; at a corner as far as keeps the strip as wide as beside it.
      let ox = i === 0 ? 0 : was[0]! + next[0]!;
      let oy = i === 0 ? was[1]! : was[1]! + next[1]!;
      const l = Math.hypot(ox, oy);
      const { reach, fresh } = sideWater(entrance, o.draught, through, gravity, way);
      const wide = reach * (i === 0 ? 1 : Math.min(1.4, 2 / l));
      ox *= wide / l;
      oy *= wide / l;
      was = next;
      out.add(x + hy * px[i]! + hx * py[i]!, y - hx * px[i]! + hy * py[i]!, hy * ox + hx * oy, -hx * ox + hy * oy, white * (0.5 + 0.5 * fresh), 0, wide, 0);
    }
  }
}
