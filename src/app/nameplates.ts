/**
 * Nameplates of the other ships in view: which ships get one, what it says and where it stands. Plates keep off the
 * HUD's panels and off each other; a plate without room is left out, except the target's, which becomes an arrow at the
 * edge of the free picture. Screen coordinates are CSS pixels.
 */
import { vesselRadiusAboutCom } from '@/camera';
import { isShip, shipTitle, targetVesselOf } from '@/core/access/snapshotAccess';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { whenText } from '@/core/spans';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { Projector } from '@/map';
import { formatDistance, formatSpeed, type EdgeArrowView, type PlatesView, type PlateView } from '@/ui';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlatesInput {
  snapshot: SimSnapshot;
  camera: CameraState;
  /** The picture, CSS px. */
  width: number;
  height: number;
  /** On a phone: what the HUD measures by, CSS px, and all of the glass inside its margins. Absent: a desk, a hundredth of the frame's height. */
  phone?: { unit: number; glass: { x0: number; y0: number; x1: number; y1: number } } | undefined;
  obstacles: readonly Rect[];
  /** The rectangle the HUD's fixed panels leave free; null: the whole picture. */
  free: { x0: number; y0: number; x1: number; y1: number } | null;
  /** The page's clock, s: what a plate says changes a few times a second, where it stands every frame. */
  now: number;
}

export interface Nameplates {
  place(input: PlatesInput): PlatesView | null;
}

/** Most plates at once, and how far a parked ship is named, m: beyond, the map names it. */
const MOST = 10;
const PARKED_RANGE = 50_000;
/** Below this many pixels a ship is marked with a ring: it cannot be made out. */
const SMALL_PX = 5;
const WORDS_PERIOD = 0.25;
/** A drift slower than this, m/s, is no closing. */
const STILL = 0.05;
/** The share of a body's radius that hides what is behind it: the ground about two ships on it stands above it. */
const HIDES = 0.998;

/** Sizes in units of the HUD (a hundredth of the frame's height), as friendsStyles.ts draws a plate. */
const FONT = 1.56;
const CHAR = 0.56 * FONT;
const PLATE_H = 2 * 1.26 * FONT + 0.4;
const PAD_X = 1.4;
const CLEAR = 1.2;
/** On a phone the arrow stands at least so far from the middle, where the own ship is, to have its words. It says more, or stands nearer, when there has been room for that so long, s, and some to spare. */
const ASIDE = 4;
const ROOM_FOR = 0.3;
/**
 * A ship is seen without a sign when it reaches so much farther than the way from its middle to that of the picture, and than half of
 * that; and nothing lies over so many of nine points about its middle, this share of its reach from it.
 */
const FILLS = { from: 1.4, still: 1.2, free: 4, freeStill: 1, about: 0.2 };
const NINE = [-1, 0, 1].flatMap((x) => [-1, 0, 1].map((y) => [x, y] as const));
const GAP = 0.4;
const TO_SPARE = 3;
/** On a phone no word is smaller, px (phoneStyles.ts). */
const LEAST_PX = 11;

interface Words {
  name: string;
  detail: string;
  /** The detail without whether the ship comes nearer. */
  short: string;
  at: number;
}

const overlaps = (a: Rect, b: Rect, gap: number): boolean => a.x < b.x + b.width + gap && b.x < a.x + a.width + gap && a.y < b.y + b.height + gap && b.y < a.y + a.height + gap;

type Rim = { x: number; y: number; w: number; h: number };
/** A place on the rim of a rectangle, by the way round it from its top left corner, clockwise. */
function rimAt({ x, y, w, h }: Rim, along: number): [number, number] {
  const round = 2 * (w + h);
  const at = ((along % round) + round) % round;
  if (at <= w) return [x + at, y];
  if (at <= w + h) return [x + w, y + at - w];
  return at <= 2 * w + h ? [x + w - (at - w - h), y + h] : [x, y + h - (at - 2 * w - h)];
}
/** Where a line from its middle meets it. */
function onRim({ w, h }: Rim, dx: number, dy: number): number {
  const far = Math.min(dx === 0 ? Infinity : w / 2 / Math.abs(dx), dy === 0 ? Infinity : h / 2 / Math.abs(dy));
  const [px, py] = [w / 2 + dx * far, h / 2 + dy * far];
  if (py <= 1e-6) return px;
  if (px >= w - 1e-6) return w + py;
  return py >= h - 1e-6 ? 2 * w + h - px : 2 * w + 2 * h - py;
}

/** "12.4 km · closing 35.0 m/s": how far a ship is and whether that is getting less. */
export function rangeText(range: number, rate: number): string {
  if (Math.abs(rate) < STILL) return formatDistance(range);
  return `${formatDistance(range)} · ${rate < 0 ? 'closing' : 'opening'} ${formatSpeed(Math.abs(rate))}`;
}

const comRoot = (v: VesselSnapshot): Vec3 => v3.add(v.rRoot, quat.rotate(v.q, v.comLocal));

function hidden(eye: Vec3, to: Vec3, s: SimSnapshot, defs: DefLibrary): boolean {
  const line = v3.sub(to, eye);
  const len = v3.len(line);
  if (len < 1) return false;
  const dir = v3.scale(line, 1 / len);
  return s.bodies.some((b) => {
    const r = (defs.bodies[b.id]?.radius ?? 0) * HIDES;
    const rel = v3.sub(b.rRoot, eye);
    const along = v3.dot(rel, dir);
    if (along <= 0 || along >= len) return false;
    return v3.len(v3.reject(rel, dir)) < r;
  });
}

export function createNameplates(o: { defs: DefLibrary }): Nameplates {
  const words = new Map<string, Words>();
  /** The side of the ship each plate stood on: it stays there while there is room. And whether it had fewer words, on a phone. */
  const sides = new Map<string, number>();
  const brief = new Set<string>();
  /** How the arrow to the target stands on a phone, when it was last there, s, and the better way there has been room for since. */
  let form = { is: 0, seen: -Infinity, better: -1, since: 0 };
  /** The target filled the picture a moment ago. */
  let fills = false;
  /** On which side of a ship in sight it stands, and which way round the rim it keeps off the controls. */
  let next = 0;
  let lean: 1 | -1 = 1;

  const wordsOf = (v: VesselSnapshot, me: VesselSnapshot, now: number): Words => {
    const was = words.get(v.id);
    if (was && now - was.at < WORDS_PERIOD && now >= was.at) return was;
    const rel = v3.sub(v.rRoot, me.rRoot);
    const range = v3.len(rel);
    const rate = range > 0 ? v3.dot(rel, v3.sub(v.vRoot, me.vRoot)) / range : 0;
    const when = v.presence === 'solid' ? null : whenText(false, v.timeOffset);
    const w = { name: shipTitle(v, me.helm.accountId), detail: when ?? rangeText(range, rate), short: when ?? formatDistance(range), at: now };
    words.set(v.id, w);
    return w;
  };

  return {
    place({ snapshot: s, camera, width, height, phone, obstacles, free, now }) {
      const me = s.vessels.find((v) => v.id === (s.activeVesselId ?? s.followedVesselId));
      if (!me || camera.kind === 'map') return null;
      const u = phone === undefined ? Math.min(height, 0.5625 * width) / 100 : Math.max(phone.unit, LEAST_PX / FONT);
      const targetId = targetVesselOf(s.readouts);
      const others = s.vessels
        .filter((v) => v.id !== me.id && isShip(v))
        .map((v) => ({ v, piloted: v.helm.accountId !== null, isTarget: v.id === targetId, range: v3.len(v3.sub(v.rRoot, me.rRoot)) }))
        // In the cabin the windows are small and the displays name the target: only its plate is shown.
        .filter((x) => x.isTarget || (camera.kind !== 'interior' && (x.piloted || x.range < PARKED_RANGE)))
        .sort((a, b) => Number(b.isTarget) - Number(a.isTarget) || Number(b.piloted) - Number(a.piloted) || a.range - b.range)
        .slice(0, MOST);
      for (const id of words.keys()) if (!others.some((x) => x.v.id === id)) (words.delete(id), sides.delete(id), brief.delete(id));

      const view = new Projector(camera, { width, height, pxScale: 1, cssScale: 1 });
      const rectOf = (b: { x0: number; y0: number; x1: number; y1: number }): Rect => ({ x: b.x0, y: b.y0, width: b.x1 - b.x0, height: b.y1 - b.y0 });
      const all = free ?? { x0: 0, y0: 0, x1: width, y1: height };
      const { glass } = phone ?? {};
      const area = rectOf(glass ? { x0: Math.max(all.x0, glass.x0), y0: Math.max(all.y0, glass.y0), x1: Math.min(all.x1, glass.x1), y1: Math.min(all.y1, glass.y1) } : all);
      const frame: Rect = { x: u, y: u, width: width - 2 * u, height: height - 2 * u };
      const inside = (r: Rect): boolean => r.x >= frame.x && r.y >= frame.y && r.x + r.width <= frame.x + frame.width && r.y + r.height <= frame.y + frame.height;
      /** What is taken anew has to have more room than what stands already: at the edge of a control it would come and go with every breath. */
      let gap = GAP;
      const roomy = <T>(look: () => T): T => {
        gap = TO_SPARE;
        const found = look();
        gap = GAP;
        return found;
      };
      const clear = (r: Rect, placed: readonly Rect[]): boolean => !obstacles.some((x) => overlaps(r, x, gap * u)) && !placed.some((x) => overlaps(r, x, gap * u));

      /** How many of nine points about `p` lie on the screen with nothing over them. */
      const shows = (p: { x: number; y: number }, by: number): number =>
        NINE.filter(([x, y]) => {
          const at: Rect = { x: p.x + x * by, y: p.y + y * by, width: 0, height: 0 };
          return inside(at) && !obstacles.some((q) => overlaps(at, q, 0));
        }).length;

      /** The arrow stood there a moment ago. */
      const pointing = now >= form.seen && now - form.seen < ROOM_FOR;
      const placed: Rect[] = [];
      const plates: PlateView[] = [];
      let arrow: EdgeArrowView | null = null;
      for (const { v, piloted, isTarget } of others) {
        const at = comRoot(v);
        const eye = view.toView(at);
        const p = view.projectView(eye);
        const { name, detail, short } = wordsOf(v, me, now);
        const widthOf = (said: string): number => (Math.max(name.length * 1.08, said.length) * CHAR + PAD_X) * u;
        const w = widthOf(detail);
        const h = PLATE_H * u;
        const dot: Rect = { x: p.x, y: p.y, width: 0, height: 0 };
        const seen = p.front && inside(dot) && !obstacles.some((x) => overlaps(dot, x, 0));
        if (seen && (isTarget || !hidden(camera.positionRoot, at, s, o.defs))) {
          const half = (v.boundingRadius * view.focal) / p.depth;
          const off = Math.min(half, 14 * u) + CLEAR * u;
          const spotAt = (side: number, w: number): Rect => ({ x: side === 1 ? p.x + off : side === 2 ? p.x - off - w : p.x - w / 2, y: side === 0 ? p.y - off - h : side === 3 ? p.y + off : p.y - h / 2, width: w, height: h });
          const at = (side: number, said: string): { side: number; spot: Rect; said: string } | null => {
            const spot = spotAt(side, widthOf(said));
            return inside(spot) && clear(spot, placed) ? { side, spot, said } : null;
          };
          // (On a phone a name with fewer words is better than none, and the arrow gives way to it.)
          const on = (side: number): ReturnType<typeof at> => (phone ? ((brief.has(v.id) ? roomy(() => at(side, detail)) : at(side, detail)) ?? at(side, short)) : at(side, detail));
          const any = (): ReturnType<typeof at> => [sides.get(v.id) ?? 0, 0, 1, 2, 3].reduce<ReturnType<typeof at>>((has, side) => has ?? on(side), null);
          const has = phone && isTarget && (pointing || fills) ? roomy(any) : any();
          if (has) {
            if (isTarget) fills = false;
            const { side, spot } = has;
            sides.set(v.id, side);
            if (has.said === detail) brief.delete(v.id);
            else brief.add(v.id);
            placed.push(spot);
            plates.push({ id: v.id, at: { x: p.x, y: p.y }, x: spot.x, y: spot.y, mark: half < SMALL_PX, name, detail: has.said, tone: isTarget ? 'target' : piloted ? 'pilot' : 'parked' });
            continue;
          }
        }
        if (!isTarget || camera.kind === 'interior') continue;
        // From the middle of the free picture toward the target, as far as the arrow and its words have room: `w` wide.
        const cx = area.x + area.width / 2;
        const cy = area.y + area.height / 2;
        let dx = p.front ? p.x - cx : eye.x;
        let dy = p.front ? p.y - cy : -eye.y;
        const len = Math.hypot(dx, dy);
        const half = (v.boundingRadius * view.focal) / p.depth;
        // (Close by, on a small glass, the ship fills the picture while its middle lies under a control: nobody has to be shown where it is.)
        if (phone) {
          const reach = ((vesselRadiusAboutCom(o.defs, v) ?? v.boundingRadius) * view.focal) / p.depth;
          fills = p.front && reach > (fills ? FILLS.still : FILLS.from) * Math.max(len, area.width / 2) && shows(p, reach * FILLS.about) >= (fills ? FILLS.freeStill : FILLS.free);
          if (fills) continue;
        }
        if (len > 0) (dx /= len), (dy /= len);
        else dy = 1;
        const label = (x: number, y: number, w: number, h: number): Rect => ({ x: x - w / 2, y: y - 1.6 * u, width: w, height: h + 3.2 * u });
        const withWords = (w: number): { x: number; y: number; reach: number; spot: Rect } => {
          const reachX = Math.max(0, area.width / 2 - w / 2);
          const reachY = dy < 0 ? area.height / 2 - 1.6 * u : area.height / 2 - h - 1.6 * u;
          let reach = Math.min(dx === 0 ? Infinity : reachX / Math.abs(dx), dy === 0 ? Infinity : Math.max(0, reachY) / Math.abs(dy));
          // (Panels that come and go stand in the free picture too: the arrow comes in until it is clear of them.)
          while (reach > 0 && !clear(label(cx + dx * reach, cy + dy * reach, w, h), placed)) reach -= 2 * u;
          reach = Math.max(0, reach);
          const [x, y] = [cx + dx * reach, cy + dy * reach];
          return { x, y, reach, spot: label(x, y, w, h) };
        };
        if (!phone) {
          const { x, y, spot } = withWords(w);
          placed.push(spot);
          arrow = { x, y, angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI, name, detail };
          continue;
        }
        // On a phone the words have often no room among the controls: there are fewer then, or none, and it stands at the edge of what is free.
        type Stand = { x: number; y: number; name: string; detail: string };
        const alone = (x: number, y: number): Stand => ({ x, y, name: '', detail: '' });
        const bare = (x: number, y: number): Stand | null => (clear(label(x, y, 3.2 * u, 0), placed) ? alone(x, y) : null);
        /** Its head alone, up against what stands there. */
        const tight = (x: number, y: number): Stand | null => (obstacles.some((o) => overlaps({ x: x - 1.2 * u, y: y - 1.2 * u, width: 2.4 * u, height: 2.4 * u }, o, 0)) ? null : alone(x, y));
        const said = (detail: string): Stand | null => {
          const w = widthOf(detail);
          const { x, y, reach, spot } = withWords(w);
          return w <= area.width && reach >= ASIDE * u && clear(spot, placed) ? { x, y, name, detail } : null;
        };
        const rimOf = (b: Rect): Rim => ({ x: b.x + 1.6 * u, y: b.y + 1.6 * u, w: Math.max(1, b.width - 3.2 * u), h: Math.max(1, b.height - 3.2 * u) });
        const rim = rimOf(rectOf(phone.glass));
        const beside = (): Stand | null => {
          if (!seen) return null;
          const off = Math.min(half, 14 * u) + 2.4 * u;
          for (const i of [next, 0, 1, 2, 3, 4, 5, 6, 7]) {
            const stand = bare(p.x + off * Math.sin((i * Math.PI) / 4), p.y - off * Math.cos((i * Math.PI) / 4));
            if (!stand || Math.abs(stand.x - (rim.x + rim.w / 2)) > rim.w / 2 || Math.abs(stand.y - (rim.y + rim.h / 2)) > rim.h / 2) continue;
            next = i;
            return stand;
          }
          return null;
        };
        const along = (rim: Rim, free = bare): Stand | null => {
          // (Always the same places: a gap between two controls is there or not, wherever one looks from.)
          const from = Math.round(onRim(rim, dx, dy) / (0.5 * u)) * 0.5 * u;
          const round = 2 * (rim.w + rim.h);
          const first = (way: 1 | -1): { off: number; stand: Stand } | null => {
            for (let off = 0; off <= round / 2; off += 0.5 * u) {
              const stand = free(...rimAt(rim, from + way * off));
              if (stand) return { off, stand };
            }
            return null;
          };
          const [near, other] = [first(lean), first(lean === 1 ? -1 : 1)];
          if (!near || !other || near.off <= other.off + 6 * u) return (near ?? other)?.stand ?? null;
          lean = lean === 1 ? -1 : 1;
          return other.stand;
        };
        /** With large words the controls leave no place at the edge: the outermost one there is, up against them if need be. */
        const amid = (): Stand | null => {
          for (const free of [bare, tight]) {
            for (let by = 0; by < Math.min(rim.w, rim.h) / 2; by += u) {
              const stand = along({ x: rim.x + by, y: rim.y + by, w: rim.w - 2 * by, h: rim.h - 2 * by }, free);
              if (stand) return stand;
            }
          }
          return null;
        };
        const forms = [beside, () => said(detail), () => said(short), () => along(rimOf(area)), () => along(rim), amid];
        let is = pointing && forms[form.is]!() ? form.is : forms.findIndex((f) => f() !== null);
        const better = is === form.is && pointing ? roomy(() => forms.slice(0, is).findIndex((f) => f() !== null)) : -1;
        if (better !== form.better) (form.better = better), (form.since = now);
        if (better >= 0 && now - form.since >= ROOM_FOR) is = better;
        const stand = forms[is]?.() ?? alone(...rimAt(rim, onRim(rim, dx, dy)));
        form.seen = now;
        if (is >= 0) form.is = is;
        placed.push(stand.name === '' ? label(stand.x, stand.y, 3.2 * u, 0) : label(stand.x, stand.y, widthOf(stand.detail), h));
        arrow = { ...stand, angleDeg: (Math.atan2(p.front ? p.y - stand.y : dy, p.front ? p.x - stand.x : dx) * 180) / Math.PI };
      }
      return { plates, arrow };
    },
  };
}
