/**
 * Fingers on the glass. The page says where its controls lie (slot, kind, middle and size in points); this says what the
 * fingers do with them. It knows families of controls, never what they are for.
 *
 * A finger owns the control it came down on until it lifts, wherever it goes. What it touches beside the controls is the free
 * screen: looking, pinching, tapping things. A finger the browser takes away is `lost`: nothing is fired by it.
 */
import type { PointerState } from '@/core/contracts/controls';
import type { Surface } from '@/core/contracts/control';
import { wrapPi } from '@/core/math/scalar';
import { follow, shapeStick, type Edge } from './signals';

export type TouchKind = Extract<Surface['kind'], string> | 'ring';

/** One control as it lies on the glass: middle and touchable size, points from the scene's corner. */
export interface TouchControl {
  slot: string;
  kind: TouchKind;
  x: number;
  y: number;
  w: number;
  h: number;
  /** A circle of width `w`. */
  round?: boolean;
  /** stick: where a thumb may come down to have it appear there. */
  zone?: { x: number; y: number; w: number; h: number };
  /** ring: how many choices lie around it, the first at the top, clockwise. */
  sectors?: number;
  /** springLever: points from its middle to a whole push. Its ends say what they do, so a thumb that comes down on it pushes by where it is, not by how far it goes. */
  reach?: number;
}

/** A control under a finger, for drawing it. */
export interface TouchGrip {
  slot: string;
  kind: TouchKind;
  /** Middle of the stick where it stands now, which may be close to the edge of the glass; of every other control its own. */
  x: number;
  y: number;
  /** The finger. */
  fingerX: number;
  fingerY: number;
  /** The thumb is at the rim, or was far enough beyond it that this stays until it lifts. */
  rim: boolean;
}

export interface TouchRing {
  slot: string;
  x: number;
  y: number;
  sectors: number;
  /** The choice the finger is on. */
  at: number | null;
}

export interface TouchTake {
  edges: Edge[];
  /** Way of levers and sliders since the last call, in shares of their whole way, up and right. */
  travel: ReadonlyMap<string, number>;
  /** Choices made on rings. */
  picks: { slot: string; index: number }[];
  /** Drag on the free screen in half screen widths, right and down. */
  look: { x: number; y: number };
  /** Distance of two fingers against that of the last call. */
  pinch: number;
  /** Two fingers tapped together. */
  twoTap: boolean;
  /** The free finger as a pointer with one button, for what is drawn in the scene; null when there was none. */
  pointer: Omit<PointerState, 'shift' | 'ctrl' | 'alt'> | null;
}

export interface Touch {
  layout(width: number, height: number, controls: readonly TouchControl[]): void;
  /** `at`: seconds of any steady clock. */
  down(id: number, x: number, y: number, at: number): void;
  move(id: number, x: number, y: number): void;
  up(id: number, x: number, y: number, at: number): void;
  lose(id: number): void;
  loseAll(): void;
  /** What is held on these slots (without them: on all) begins anew: a stick has its middle under the thumb, a button is dead until it is let go. */
  startOver(slots?: ReadonlySet<string>): void;
  held(slot: string): boolean;
  stick(slot: string): { x: number; y: number; rim: boolean } | null;
  /** How far a lever or slider is pulled from where it was taken, or pushed by where the thumb is (`reach`), -1..1: for one that springs back. Null for every other control. */
  pull(slot: string): number | null;
  /** Finger slid sideways from where it took a button, -1..1. */
  slide(slot: string): number | null;
  /** Turn about the middle of a dial, clockwise, -1..1. */
  twist(slot: string): number | null;
  readonly fingers: number;
  readonly grips: readonly TouchGrip[];
  readonly ring: TouchRing | null;
  take(): TouchTake;
}

/** Points within which a still finger trembles. */
const PLAY = 0.9;
const STICK = { radius: 56, dead: 0.08, rim: 0.8, beyond: 40 };
/** The middle of a fingertip does not come nearer than `margin` to the edge of the glass; under `least` points of way nothing can be steered. */
const EDGE = { margin: 4, least: 8 };
/** A lever's way in shares of its length: with its finger beside it five times as long. */
const LEVER = { share: 0.85, fine: 0.2, beside: 12 };
/** So much of a spring lever's reach is nothing yet. */
const MIDDLE = 0.12;
/** A whole twist is a sixth of a turn; near the middle a finger has no direction. */
const TWIST = { full: Math.PI / 3, blind: 16 };
const RING = { from: 36, to: 150 };
const TAP = { way: 12, seconds: 0.3, twice: 0.35 };
/** Lifted this far beside a button, the press is taken back. */
const OFF = 20;
/** One wheel step for this much of a pinch. */
const PINCH_STEP = Math.log(1.18);

interface Finger {
  id: number;
  control: TouchControl | null;
  x: number;
  y: number;
  /** Where it came down, or began anew: a stick's middle. */
  fromX: number;
  fromY: number;
  /** Farthest it went, for telling a tap from a drag. */
  way: number;
  downX: number;
  downY: number;
  at: number;
  pull: number;
  /** It came down on a lever that is pushed by where the thumb is, and that has lain there since. */
  there: boolean;
  /** Net way the stick's middle was dragged. */
  drag: { x: number; y: number };
  rim: boolean;
  angle: number | null;
  turn: number;
  dead: boolean;
}

const upright = (kind: TouchKind): boolean => kind === 'lever' || kind === 'springLever' || kind === 'bells';
/** Kinds a finger may keep hold of when the layout changes under it. */
const family = (kind: TouchKind): string => (upright(kind) ? 'lever' : kind === 'ring' ? 'button' : kind);
const inside = (c: TouchControl, x: number, y: number, by = 0): boolean => (c.round ? Math.hypot(x - c.x, y - c.y) <= c.w / 2 + by : Math.abs(x - c.x) <= c.w / 2 + by && Math.abs(y - c.y) <= c.h / 2 + by);
const clamp1 = (v: number): number => Math.max(-1, Math.min(1, v));
/** Points of a whole throw from `from` to the side of `way`: `whole`, or what room the glass has there. A thumb that lands near the edge must be able to steer that way too. */
const throwOf = (whole: number, from: number, way: number, size: number): number => Math.min(whole, Math.max(EDGE.least, (way < 0 ? from : size - from) - EDGE.margin));

export function createTouch(): Touch {
  let width = 1;
  let height = 1;
  let controls: readonly TouchControl[] = [];
  const fingers: Finger[] = [];
  let edges: Edge[] = [];
  let picks: TouchTake['picks'] = [];
  let travel = new Map<string, number>();
  let ring: (TouchRing & { finger: number | null }) | null = null;
  const look = { x: 0, y: 0 };
  let pinch = 1;
  let spread: number | null = null;
  let twoTap = false;
  /** Free fingers of the present touch that were all short taps, until the last of them lifts. */
  let taps = 0;
  const lastTap = { slot: '', at: -1, x: 0, y: 0 };
  /** The free finger that is told on as a pointer; `id` null: none. `alone`: no other free finger has come down since. */
  const pointer = { id: null as number | null, alone: true, x: 0, y: 0, dx: 0, dy: 0, pressed: false, released: false, double: false, wheel: 0, used: false };
  let pinched = 0;

  const on = (slot: string): Finger | undefined => fingers.find((f) => f.control?.slot === slot && !f.dead);
  const free = (): Finger[] => fingers.filter((f) => f.control === null);

  /** The control under a point: of two that overlap the nearer, and the stick's wide ground last. */
  const under = (x: number, y: number): TouchControl | null => {
    let best: TouchControl | null = null;
    for (const c of controls) {
      if (c.kind === 'stick' || !inside(c, x, y)) continue;
      if (!best || Math.hypot(x - c.x, y - c.y) < Math.hypot(x - best.x, y - best.y)) best = c;
    }
    if (best) return best;
    return controls.find((c) => c.kind === 'stick' && !fingers.some((f) => f.control === c) && (c.zone ? x >= c.zone.x && x <= c.zone.x + c.zone.w && y >= c.zone.y && y <= c.zone.y + c.zone.h : inside(c, x, y))) ?? null;
  };

  /** Where a finger is from the middle of its stick, in throws, right and up. */
  const tilt = (f: Finger): { x: number; y: number } => {
    const dx = f.x - f.fromX;
    const dy = f.y - f.fromY;
    return { x: dx / throwOf(STICK.radius, f.fromX, dx, width), y: -dy / throwOf(STICK.radius, f.fromY, dy, height) };
  };
  const atRim = (f: Finger): boolean => {
    const { x, y } = tilt(f);
    return f.rim || Math.hypot(x, y) > STICK.rim;
  };
  /** How far a lever or slider can be pulled to a side from where it was taken, in shares of its way: half of it, or what room there is. */
  const pullOf = (f: Finger, way: number): number => {
    const c = f.control!;
    const [length, from, size, on] = upright(c.kind) ? [c.h, f.fromY, height, -way] : [c.w, f.fromX, width, way];
    const whole = (length * LEVER.share) / 2;
    return throwOf(whole, from, on, size) / whole / 2;
  };

  const sector = (r: TouchRing, x: number, y: number): number | null => {
    const d = Math.hypot(x - r.x, y - r.y);
    if (d < RING.from || d > RING.to) return null;
    const turn = (Math.atan2(x - r.x, r.y - y) / (2 * Math.PI) + 1) % 1;
    return Math.round(turn * r.sectors) % r.sectors;
  };

  const begin = (f: Finger): void => {
    f.fromX = f.x;
    f.fromY = f.y;
    f.pull = 0;
    f.there = false;
    f.drag.x = f.drag.y = 0;
    f.rim = false;
    f.angle = null;
    f.turn = 0;
  };

  /** Fingers on the free screen changed: the pinch is measured from here. */
  const regroup = (): void => {
    const [a, b] = free();
    spread = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : null;
  };

  const turnDial = (slot: string): void => {
    const [a, b] = fingers.filter((f) => f.control?.slot === slot && !f.dead);
    if (!a) return;
    const c = a.control!;
    const angle = b ? Math.atan2(b.y - a.y, b.x - a.x) : Math.hypot(a.x - c.x, a.y - c.y) > TWIST.blind ? Math.atan2(a.y - c.y, a.x - c.x) : null;
    if (angle !== null && a.angle !== null) a.turn += wrapPi(angle - a.angle);
    a.angle = angle;
  };

  const drop = (f: Finger, to: 'up' | 'lost', at: number): void => {
    fingers.splice(fingers.indexOf(f), 1);
    const c = f.control;
    if (!c) {
      if (pointer.id === f.id) {
        // (A second free finger does not carry the pointer on: it would leap.)
        pointer.id = null;
        pointer.used = true;
        // (What the system took away, and what was one of two fingers, was let go of nowhere: it is no click there.)
        pointer.released = to === 'up' && pointer.alone;
      }
      const tap = to === 'up' && f.way < TAP.way && at - f.at < TAP.seconds;
      taps = tap ? taps + 1 : -9;
      if (free().length === 0) {
        if (taps === 2) twoTap = true;
        if (taps === 1) {
          if (lastTap.slot === '' && at - lastTap.at < TAP.twice && Math.hypot(f.x - lastTap.x, f.y - lastTap.y) < 2 * TAP.way) {
            pointer.double = true;
            lastTap.at = -1;
          } else Object.assign(lastTap, { slot: '', at, x: f.x, y: f.y });
        }
        taps = 0;
      }
      regroup();
      return;
    }
    if (c.kind === 'dial') for (const other of fingers) if (other.control === c) other.angle = null;
    if (f.dead) return;
    edges.push({ code: c.slot, to });
    if (to === 'up' && c.kind === 'slider' && f.way < TAP.way) {
      if (lastTap.slot === c.slot && at - lastTap.at < TAP.twice) {
        edges.push({ code: `${c.slot}.centre`, to: 'down' }, { code: `${c.slot}.centre`, to: 'up' });
        lastTap.at = -1;
      } else Object.assign(lastTap, { slot: c.slot, at, x: f.x, y: f.y });
    }
  };

  const touch: Touch = {
    layout(w, h, next) {
      width = Math.max(1, w);
      height = Math.max(1, h);
      controls = next;
      if (ring && !next.some((c) => c.slot === ring!.slot && c.kind === 'ring')) ring = null;
      for (const f of [...fingers]) {
        if (!f.control) continue;
        const same = next.find((c) => c.slot === f.control!.slot && family(c.kind) === family(f.control!.kind));
        if (same) {
          // (It has gone from under the thumb, which pushes nothing by that.)
          if (f.there && (same.y !== f.control.y || same.reach !== f.control.reach)) begin(f);
          f.control = same;
          continue;
        }
        // Its control is gone: the finger is nobody's until it lifts, not a drag of the view.
        if (!f.dead) edges.push({ code: f.control.slot, to: 'lost' });
        f.dead = true;
      }
    },
    down(id, x, y, at) {
      touch.lose(id);
      const f: Finger = { id, control: null, x, y, fromX: x, fromY: y, way: 0, downX: x, downY: y, at, pull: 0, there: false, drag: { x: 0, y: 0 }, rim: false, angle: null, turn: 0, dead: false };
      if (ring && ring.finger === null) {
        // The ring stands open after a tap: a finger on it chooses, one elsewhere shuts it and does what it came for.
        const mine = Math.hypot(x - ring.x, y - ring.y) <= RING.to ? controls.find((c) => c.slot === ring!.slot) : undefined;
        if (mine) {
          ring.finger = id;
          ring.at = sector(ring, x, y);
          f.control = mine;
          f.dead = true;
          fingers.push(f);
          return;
        }
        ring = null;
      }
      f.control = under(x, y);
      // A second finger on a control that has one adds nothing. (On a dial it turns.)
      f.dead = f.control !== null && f.control.kind !== 'dial' && on(f.control.slot) !== undefined;
      fingers.push(f);
      if (f.dead) return;
      if (f.control) {
        edges.push({ code: f.control.slot, to: 'down' });
        f.there = f.control.reach !== undefined;
        if (f.control.kind === 'ring') ring = { slot: f.control.slot, x: f.control.x, y: f.control.y, sectors: f.control.sectors ?? 1, at: null, finger: id };
        if (f.control.kind === 'dial') {
          for (const other of fingers) if (other.control === f.control) other.angle = null;
          turnDial(f.control.slot);
        }
        return;
      }
      if (free().length === 1) {
        taps = 0;
        Object.assign(pointer, { id, alone: true, x, y, pressed: true, used: true });
      } else pointer.alone = false;
      regroup();
    },
    move(id, x, y) {
      const f = fingers.find((q) => q.id === id);
      if (!f) return;
      const nx = follow(f.x, x, PLAY);
      const ny = follow(f.y, y, PLAY);
      const dx = nx - f.x;
      const dy = ny - f.y;
      if (dx === 0 && dy === 0) return;
      f.x = nx;
      f.y = ny;
      f.way = Math.max(f.way, Math.hypot(nx - f.downX, ny - f.downY));
      if (ring && ring.finger === id) {
        ring.at = sector(ring, nx, ny);
        return;
      }
      if (f.dead) return;
      const c = f.control;
      if (!c) {
        const all = free();
        if (pointer.id === id) {
          pointer.x = nx;
          pointer.y = ny;
          pointer.dx += dx;
          pointer.dy += dy;
          pointer.used = true;
        }
        if (all.length === 1) {
          look.x += dx / (width / 2);
          look.y += dy / (width / 2);
        } else {
          const now = Math.hypot(all[0]!.x - all[1]!.x, all[0]!.y - all[1]!.y);
          if (spread !== null && spread > 1 && now > 1) {
            pinch *= now / spread;
            pinched += Math.log(now / spread);
          }
          spread = now;
        }
        return;
      }
      if (c.kind === 'stick') {
        const ox = nx - f.fromX;
        const oy = ny - f.fromY;
        const r = Math.hypot(ox, oy);
        const over = r - STICK.radius;
        if (over > 0) {
          f.fromX += (ox / r) * over;
          f.fromY += (oy / r) * over;
          f.drag.x += (ox / r) * over;
          f.drag.y += (oy / r) * over;
          if (Math.hypot(f.drag.x, f.drag.y) > STICK.beyond) f.rim = true;
        }
      } else if (upright(c.kind) || c.kind === 'slider') {
        const level = !upright(c.kind);
        const beside = level ? Math.abs(ny - c.y) > c.h / 2 + LEVER.beside : Math.abs(nx - c.x) > c.w / 2 + LEVER.beside;
        const share = ((level ? dx / c.w : -dy / c.h) / LEVER.share) * (beside ? LEVER.fine : 1);
        // Held at the end of its way, it comes back at once when the finger does.
        f.pull = Math.max(-pullOf(f, -1), Math.min(pullOf(f, 1), f.pull + share));
        travel.set(c.slot, (travel.get(c.slot) ?? 0) + share);
      } else if (c.kind === 'dial') turnDial(c.slot);
    },
    up(id, x, y, at) {
      const f = fingers.find((q) => q.id === id);
      if (!f) return;
      if (ring && ring.finger === id) {
        const tapped = !f.dead && ring.at === null && f.way < TAP.way;
        if (ring.at !== null) picks.push({ slot: ring.slot, index: ring.at });
        if (tapped) ring.finger = null;
        else ring = null;
      }
      const slid = f.control !== null && (f.control.kind === 'button' || f.control.kind === 'strip') && !inside(f.control, x, y, OFF);
      drop(f, slid ? 'lost' : 'up', at);
    },
    lose(id) {
      const f = fingers.find((q) => q.id === id);
      if (!f) return;
      if (ring?.finger === id) ring = null;
      drop(f, 'lost', f.at);
    },
    loseAll() {
      ring = null;
      while (fingers.length > 0) drop(fingers[0]!, 'lost', 0);
    },
    startOver(slots) {
      if (ring && (!slots || slots.has(ring.slot))) ring = null;
      for (const f of fingers) {
        const c = f.control;
        if (!c || f.dead || (slots && !slots.has(c.slot))) continue;
        begin(f);
        travel.delete(c.slot);
        if (c.kind === 'button' || c.kind === 'ring' || c.kind === 'strip') f.dead = true;
      }
    },
    held: (slot) => on(slot) !== undefined,
    stick(slot) {
      const f = on(slot);
      if (!f) return null;
      const { x, y } = tilt(f);
      return { ...shapeStick(x, y, STICK.dead, 1), rim: atRim(f) };
    },
    pull(slot) {
      const f = on(slot);
      if (!f || !(upright(f.control!.kind) || f.control!.kind === 'slider')) return null;
      if (!f.there) return clamp1(f.pull / pullOf(f, f.pull));
      const out = (f.control!.y - f.y) / f.control!.reach!;
      return Math.sign(out) * Math.max(0, Math.min(1, (Math.abs(out) - MIDDLE) / (1 - MIDDLE)));
    },
    slide(slot) {
      const f = on(slot);
      return f ? shapeStick(tilt(f).x, 0, STICK.dead, 1).x : null;
    },
    twist(slot) {
      const f = on(slot);
      return f ? shapeStick(clamp1(f.turn / TWIST.full), 0, STICK.dead, 1).x : null;
    },
    get fingers() {
      return fingers.length;
    },
    get grips() {
      return fingers.flatMap((f): TouchGrip[] => {
        const c = f.control;
        if (!c || f.dead) return [];
        const stick = c.kind === 'stick';
        return [{ slot: c.slot, kind: c.kind, x: stick ? f.fromX : c.x, y: stick ? f.fromY : c.y, fingerX: f.x, fingerY: f.y, rim: stick && atRim(f) }];
      });
    },
    get ring() {
      return ring;
    },
    take() {
      const steps = Math.trunc(pinched / PINCH_STEP);
      pinched -= steps * PINCH_STEP;
      const out: TouchTake = {
        edges,
        travel,
        picks,
        look: { ...look },
        pinch,
        twoTap,
        pointer: pointer.used || pointer.id !== null ? { x: pointer.x, y: pointer.y, dx: pointer.dx, dy: pointer.dy, buttons: pointer.id !== null ? 1 : 0, pressed: pointer.pressed, released: pointer.released, doubleClick: pointer.double, wheel: steps, overUi: false } : null,
      };
      edges = [];
      travel = new Map();
      picks = [];
      look.x = look.y = 0;
      pinch = 1;
      twoTap = false;
      Object.assign(pointer, { dx: 0, dy: 0, pressed: false, released: false, double: false, used: false });
      return out;
    },
  };
  return touch;
}

/** Feeds the glass from the page: every finger on the scene. What the page draws above it (buttons, lists) keeps its own fingers. */
export function listenTouch(touch: Touch, scene: HTMLElement): () => void {
  const stop = new AbortController();
  const on = { signal: stop.signal };
  let left = 0;
  let top = 0;
  const mine = new Set<number>();
  const now = (e: Event): number => e.timeStamp / 1000;
  const hear = (type: string, act: (e: PointerEvent) => void): void =>
    window.addEventListener(
      type,
      (e) => {
        const p = e as PointerEvent;
        if (p.pointerType === 'touch' && mine.has(p.pointerId)) act(p);
      },
      on,
    );
  // Else the browser scrolls, zooms and takes the finger away in the middle of a turn.
  const before = scene.style.touchAction;
  scene.style.touchAction = 'none';
  scene.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType !== 'touch') return;
      const r = scene.getBoundingClientRect();
      left = r.left;
      top = r.top;
      mine.add(e.pointerId);
      touch.down(e.pointerId, e.clientX - left, e.clientY - top, now(e));
    },
    on,
  );
  hear('pointermove', (e) => touch.move(e.pointerId, e.clientX - left, e.clientY - top));
  hear('pointerup', (e) => {
    mine.delete(e.pointerId);
    touch.up(e.pointerId, e.clientX - left, e.clientY - top, now(e));
  });
  hear('pointercancel', (e) => {
    mine.delete(e.pointerId);
    touch.lose(e.pointerId);
  });
  const lose = (): void => {
    mine.clear();
    touch.loseAll();
  };
  window.addEventListener('blur', lose, on);
  document.addEventListener('visibilitychange', () => void (document.visibilityState !== 'visible' && lose()), on);
  return () => {
    stop.abort();
    lose();
    scene.style.touchAction = before;
  };
}
