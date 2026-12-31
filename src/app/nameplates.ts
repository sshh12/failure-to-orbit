/**
 * Nameplates of the other ships in view: which ships get one, what it says and where it stands. Plates keep off the
 * HUD's panels and off each other; a plate without room is left out, except the target's, which becomes an arrow at the
 * edge of the free picture. Screen coordinates are CSS pixels.
 */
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
  /** The side of the ship each plate stood on: it stays there while there is room. */
  const sides = new Map<string, number>();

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
      for (const id of words.keys()) if (!others.some((x) => x.v.id === id)) (words.delete(id), sides.delete(id));

      const view = new Projector(camera, { width, height, pxScale: 1, cssScale: 1 });
      const rectOf = (b: { x0: number; y0: number; x1: number; y1: number }): Rect => ({ x: b.x0, y: b.y0, width: b.x1 - b.x0, height: b.y1 - b.y0 });
      const area: Rect = free ? rectOf(free) : { x: 0, y: 0, width, height };
      const frame: Rect = { x: u, y: u, width: width - 2 * u, height: height - 2 * u };
      const inside = (r: Rect): boolean => r.x >= frame.x && r.y >= frame.y && r.x + r.width <= frame.x + frame.width && r.y + r.height <= frame.y + frame.height;
      const clear = (r: Rect, placed: readonly Rect[]): boolean => !obstacles.some((x) => overlaps(r, x, 0.4 * u)) && !placed.some((x) => overlaps(r, x, 0.4 * u));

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
          const spots: readonly Rect[] = [
            { x: p.x - w / 2, y: p.y - off - h, width: w, height: h },
            { x: p.x + off, y: p.y - h / 2, width: w, height: h },
            { x: p.x - off - w, y: p.y - h / 2, width: w, height: h },
            { x: p.x - w / 2, y: p.y + off, width: w, height: h },
          ];
          const first = sides.get(v.id) ?? 0;
          const side = [first, 0, 1, 2, 3].find((i) => inside(spots[i]!) && clear(spots[i]!, placed));
          if (side !== undefined) {
            const spot = spots[side]!;
            sides.set(v.id, side);
            placed.push(spot);
            plates.push({ id: v.id, at: { x: p.x, y: p.y }, x: spot.x, y: spot.y, mark: half < SMALL_PX, name, detail, tone: isTarget ? 'target' : piloted ? 'pilot' : 'parked' });
            continue;
          }
        }
        if (!isTarget || camera.kind === 'interior') continue;
        /** From the middle of `area` toward the target, as far as the arrow and its words have room: `w` wide and `h` high, or none. */
        const pointIn = (area: Rect, w: number, h: number): { spot: Rect; x: number; y: number; angleDeg: number } => {
          const cx = area.x + area.width / 2;
          const cy = area.y + area.height / 2;
          let dx = p.front ? p.x - cx : eye.x;
          let dy = p.front ? p.y - cy : -eye.y;
          const len = Math.hypot(dx, dy);
          if (len > 0) (dx /= len), (dy /= len);
          else dy = 1;
          const label = (x: number, y: number): Rect => ({ x: x - w / 2, y: y - 1.6 * u, width: w, height: h + 3.2 * u });
          const reachX = Math.max(0, area.width / 2 - w / 2);
          const reachY = dy < 0 ? area.height / 2 - 1.6 * u : area.height / 2 - h - 1.6 * u;
          let reach = Math.min(dx === 0 ? Infinity : reachX / Math.abs(dx), dy === 0 ? Infinity : Math.max(0, reachY) / Math.abs(dy));
          // (Panels that come and go stand in the free picture too: the arrow comes in until it is clear of them.)
          while (reach > 0 && !clear(label(cx + dx * reach, cy + dy * reach), placed)) reach -= 2 * u;
          reach = Math.max(0, reach);
          const [x, y] = [cx + dx * reach, cy + dy * reach];
          return { spot: label(x, y), x, y, angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI };
        };
        let stands = { ...pointIn(area, w, h), name, detail };
        // (On a phone the words would lie on a control: there are fewer then, or none, and the arrow goes to the edge of the glass.)
        if (phone && !clear(stands.spot, placed)) {
          const bare = { name: '', detail: '' };
          const less = [() => ({ ...pointIn(area, widthOf(short), h), name, detail: short }), () => ({ ...pointIn(area, 3.2 * u, 0), ...bare }), () => ({ ...pointIn(rectOf(phone.glass), 3.2 * u, 0), ...bare })];
          for (const next of less) if (clear((stands = next()).spot, placed)) break;
        }
        const { spot, ...pointed } = stands;
        placed.push(spot);
        arrow = pointed;
      }
      return { plates, arrow };
    },
  };
}
