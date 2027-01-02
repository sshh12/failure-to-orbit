/**
 * WHOEVER ONLY LOOKS ON, and is nobody in the universe: where their camera goes. It flies by itself (camera/freeRig.ts) or goes round
 * something (camera/orbitRig.ts); here is what the hands' words mean - Focus, Next, Follow, Keep, Back - and what the session is asked to
 * show for it. Nothing here is a command: the world is not touched by being looked at.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraRig, CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { View } from '@/core/contracts/view';
import { createFreeRig, createOrbitRig, padFrameFixed, sightOf, sightsIn, viewForward, type Aim, type Sight, type ViewManager } from '@/camera';
import { padLocationOf } from '@/core/defs/sites';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { HandsFrame } from '@/input/hands';
import type { WatchedFrom } from '@/shell';

/** What is so near to the middle of the picture is meant. */
const MEANT = 12 * DEG;
/** What is not in the middle of the picture is only gone along with from so near, m: further off it is no company, and flies away with the camera. */
const BESIDE = 20_000;
/** A line of sight that goes this much of its radius below the surface of a body ends at it. */
const DEPTH = 0.01;
/** A push that grows by so much, of 1, is a new one. */
const ANEW = 0.3;
/** Something that was sent for is given up after this long, s. */
const SOUGHT = 8;
/** Where the lever stands at first, 0..1: at a few hundred metres a second. */
export const FIRST_SPEED = 0.35;

export interface LookingOnOptions {
  defs: DefLibrary;
  terrain?: TerrainProvider;
  /** Ask the session for what is to be seen. */
  look(view: View): void;
  notify(text: string, tone?: 'caution' | 'info'): void;
}

/** What the camera reads: how it goes in its frame, m/s, how high it is, m (NaN: not known yet), and the room it is in. */
export interface CameraReading {
  speed: number;
  height: number;
  zone: string | null;
}

export interface LookingOn {
  readonly rigs: readonly CameraRig[];
  readonly reading: CameraReading;
  /** From where another camera stands, off to something. */
  begin(from: CameraState, to: WatchedFrom | null, name: string, s: SimSnapshot, views: ViewManager): void;
  /** Off to what was chosen on the map, which stays open: the way begins when it is shut. */
  choose(aim: Aim, name: string, s: SimSnapshot, views: ViewManager): void;
  /** Before the views move: what the hands say. `picture`: what is on the screen. */
  hands(h: Pick<HandsFrame, 'view' | 'page'>, picture: CameraState | null, s: SimSnapshot, views: ViewManager): void;
  /** After: the session is told. */
  tell(s: SimSnapshot, views: ViewManager, realDt: number): void;
}

const keyOf = (a: Aim): string => (a.kind === 'craft' ? `craft ${a.craft}` : a.kind === 'body' ? `body ${a.body}` : `place ${a.body} ${a.name}`);

export function createLookingOn(o: LookingOnOptions): LookingOn {
  const { defs, notify } = o;
  const free = createFreeRig(o);
  const orbit = createOrbitRig(o);
  /** What Next has been to. */
  const been = new Set<string>();
  /** Something that is not in the picture yet: the session is asked for it first. `back`: to where the camera was beside it. `again`: what was sought before did not come. */
  let sought: { craft: string; name: string; for: number; back?: boolean; again?: boolean } | null = null;
  /** What is gone round once the camera is there. */
  let after: Aim | null = null;
  /** The camera goes round something, as of the last picture: it stands still beside that, and outside. */
  let rounds = false;
  /** What the hands still pushed when a word sent the camera off, the least of it since: that does not call it back, nor does a stick on its way to rest. */
  let still: Vec3 | null = null;
  const pushes = (push: Vec3): Vec3 => {
    if (!still) return push;
    const less = (now: number, was: number): number => (now * was <= 0 ? 0 : Math.sign(was) * Math.min(Math.abs(now), Math.abs(was)));
    const least = { x: less(push.x, still.x), y: less(push.y, still.y), z: less(push.z, still.z) };
    still = v3.dist(push, least) > ANEW || v3.len(push) === 0 ? null : least;
    return still ? v3.zero() : push;
  };

  const aimOf = (to: WatchedFrom, name: string): Aim => {
    if ('craft' in to) return { kind: 'craft', craft: to.craft };
    const site = defs.sites[to.site]!;
    const at = padLocationOf(site, to.pad);
    const { u } = padFrameFixed(1, at.latDeg, at.lonDeg, 0);
    const ground = (): number => (o.terrain?.bodyLoaded(site.bodyId, u) ? o.terrain.heightAt(site.bodyId, u) : 0);
    return { kind: 'place', body: site.bodyId, dir: u, height: typeof at.padElevation === 'number' ? at.padElevation : ground(), name };
  };
  const called = (x: Sight): string => x.name || 'this';
  /** Whether a body stands between two places. */
  const hidden = (s: SimSnapshot, a: Vec3, b: Vec3): boolean => {
    const way = v3.sub(b, a);
    const length2 = v3.dot(way, way);
    return s.bodies.some(({ id, rRoot }) => {
      const to = v3.sub(rRoot, a);
      const t = length2 > 0 ? clamp(v3.dot(to, way) / length2, 0, 1) : 0;
      return v3.dist(to, v3.scale(way, t)) < (1 - DEPTH) * (defs.bodies[id]?.radius ?? 0);
    });
  };
  /** The thing in the middle of the picture, else the nearest that is no further off than `most`; else the body below. */
  const meant = (s: SimSnapshot, { positionRoot: eye, qViewToRoot }: CameraState, most = Infinity): Sight | null => {
    const ahead = viewForward(qViewToRoot);
    const all = sightsIn(s).map((x) => {
      const way = v3.sub(x.centre, eye);
      const far = v3.len(way);
      return { x, far, off: far <= x.radius ? 0 : v3.angle(way, ahead) - Math.asin(x.radius / far) };
    });
    const near = (a: (typeof all)[number], b: (typeof all)[number]): number => a.far - b.far;
    const seen = all.filter(({ x, off }) => off < MEANT && !hidden(s, eye, x.centre));
    const through = seen.filter(({ off }) => off <= 0).sort(near)[0] ?? seen.sort((a, b) => a.off - b.off)[0] ?? all.filter(({ far }) => far <= most).sort(near)[0];
    return through?.x ?? sightOf(defs, s, { kind: 'body', body: s.frame.origin.bodyId });
  };
  const go = (aim: Aim, name: string, s: SimSnapshot, views: ViewManager, round: boolean): void => {
    after = null;
    const onMap = views.camera?.kind === 'map';
    if (onMap) orbit.round(aim);
    else if (views.mode !== 'free') views.setMode('free', s);
    if (free.goTo(aim, s)) {
      sought = null;
      been.add(keyOf(aim));
      after = round ? aim : null;
    } else if (aim.kind === 'craft') sought = { craft: aim.craft, name, for: 0 };
  };

  return {
    rigs: [free, orbit],
    get reading() {
      return rounds ? { speed: 0, height: orbit.height, zone: null } : { speed: free.speed, height: free.height, zone: free.zone };
    },
    begin(from, to, name, s, views) {
      been.clear();
      sought = after = still = null;
      orbit.round(null);
      views.setMode('free', s);
      free.put({ p: from.positionRoot, q: from.qViewToRoot }, s);
      if (to) go(aimOf(to, name), name, s, views, 'craft' in to);
    },
    choose: (aim, name, s, views) => go(aim, name, s, views, false),
    hands({ view, page }, picture, s, views) {
      const push = { x: view['x'] ?? 0, y: view['y'] ?? 0, z: view['z'] ?? 0 };
      if (page.some((word) => word === 'view.focus' || word === 'view.follow' || word === 'view.target' || word === 'view.back')) still = push;
      const { x, y, z } = pushes(push);
      const pushed = x !== 0 || y !== 0 || z !== 0;
      const onMap = picture?.kind === 'map';
      if (pushed && !onMap) {
        sought = after = null;
        if (views.mode !== 'free') views.setMode('free', s);
      }
      free.fly(x, y, z, view['speed'] ?? 0);
      if (!picture || onMap) return;
      for (const word of page) {
        if (word === 'view.focus' || word === 'view.follow') {
          if (word === 'view.follow' && views.mode === 'orbit') {
            still = null;
            views.setMode('free', s);
            continue;
          }
          const to = meant(s, picture);
          if (to) go(to.aim, to.name, s, views, word === 'view.follow');
        } else if (word === 'view.target') {
          const near = (list: Sight[]): Sight | undefined => list.sort((a, b) => v3.dist(a.centre, picture.positionRoot) - v3.dist(b.centre, picture.positionRoot))[0];
          const all = sightsIn(s);
          let next = near(all.filter((a) => !been.has(keyOf(a.aim))));
          if (!next) {
            been.clear();
            next = near(all);
          }
          if (next) go(next.aim, next.name, s, views, false);
          else {
            still = null;
            notify('There is nothing else near.', 'info');
          }
        } else if (word === 'view.keep' && views.mode !== 'free') {
          notify('The view goes round it already. Follow lets go of it.', 'info');
        } else if (word === 'view.keep') {
          const on = free.keeping ? null : meant(s, picture, BESIDE);
          free.keep(on?.aim ?? null, s);
          notify(on ? `You go with ${called(on)} now.` : 'You go with what is near again.', 'info');
        } else if (word === 'view.back') {
          sought = after = null;
          if (views.mode !== 'free') views.setMode('free', s);
          if (free.back(s)) continue;
          const beside = free.behind(s);
          if (beside) sought = { ...beside, for: 0, back: true };
          else {
            still = null;
            notify('There is nowhere to go back to yet.', 'info');
          }
        }
      }
    },
    tell(s, views, realDt) {
      for (const rig of [free, orbit]) rig.saw(s);
      rounds = views.mode === 'orbit';
      // (Also in the picture in which it is found: from the next one on the camera says where it goes.)
      const seeks: View | null = sought && { mode: 'follow', craft: sought.craft };
      if (sought) {
        const { craft, name, back, again } = sought;
        sought.for += realDt;
        if (sightOf(defs, s, { kind: 'craft', craft })) {
          // (Of what one was beside that piece may be gone: then to the rest of it.)
          if (back && free.back(s)) sought = null;
          else go({ kind: 'craft', craft }, name, s, views, !back);
        } else if (sought.for > SOUGHT) {
          notify(`${name || 'What you were at'} cannot be seen now.`, 'caution');
          free.missed(s);
          // (For it the session let go of what the camera was beside.)
          const beside = again ? null : free.behind(s);
          sought = beside && { ...beside, for: 0, back: true, again: true };
        }
      }
      if (after && !free.going) {
        orbit.round(after);
        if (views.mode === 'free') views.setMode('orbit', s);
        after = null;
      }
      const view = seeks ?? (views.mode === 'free' ? free.view : views.mode === 'orbit' ? orbit.view : null);
      if (view) o.look(view);
    },
  };
}
