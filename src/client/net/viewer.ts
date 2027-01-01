/**
 * WHO ONLY LOOKS ON. Such a session has no person, no seat and no island, and nothing is predicted for it: all it draws is what the
 * server says is near its view. So its picture stands a little behind the server's clock, where every sample has one after it, and
 * what flies is drawn between two of them as what stands on a deck is.
 */
import type { FrameRef, Pose } from '@/core/contracts/frames';
import type { CraftId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { craftOfView, type View } from '@/core/contracts/view';
import type { ViewerSnapshot } from '@/core/contracts/viewer';
import { conicApsides } from '@/core/math/conic';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import type { BodyFrames } from '@/sim/island';
import { makeOrbit, propagate } from '@/sim/orbit';
import type { Vessel } from '@/sim/vessel';
import type { NearSet } from './near';

/** So often names are asked for at most, ms, and so many of either kind in one question. */
const ASKED_EVERY_MS = 1000;
const ASKED_AT_ONCE = 32;
/** To a page that comes back the server says within this, ms, that a craft is there: one it does not name by then is no more. */
const NAMED_WITHIN_MS = 10_000;

export interface OnlookerHost {
  readonly near: NearSet;
  readonly frames: BodyFrames;
  view(): View;
  now(): number;
  /** The clock of what is looked at, where the server has it now; null: it was not told yet, or the line is down. */
  clock(): { id: string; tick: number; rate: number } | null;
}

/** A place, and the frame it is in. */
interface Anchor {
  frame: FrameRef;
  eye: Pose;
}

/** Where whoever looks was when the craft they look from was last drawn: about its body, in axes that do not turn. */
interface Last {
  craft: CraftId;
  /** The vessel it was part of; null: that was in another session, and this one was not told of it yet. */
  vesselId: string | null;
  bodyId: string;
  r: Vec3;
  v: Vec3;
  ut: number;
  /** The craft is no more. */
  ended: boolean;
}

const atRest = (): Pose => ({ p: v3.zero(), q: quat.identity() });

export class Onlooker {
  /** The tick the picture stands at, and how far before its end it is drawn, s. */
  tick = 0;
  lag = 0;
  private clockId: string | null = null;
  private last: Last | null = null;
  private sessionMs = 0;
  /** Vessels and accounts whose names were asked for, and when that was last done. */
  private readonly asked = new Set<string>();
  private askedMs = -Infinity;

  constructor(private readonly h: OnlookerHost) {}

  /** Bring the picture to where the server's word reaches by now. False: nothing is known of the time, and it stands. */
  advance(): boolean {
    const c = this.h.clock();
    if (c === null) return false;
    const goal = c.tick - this.h.near.lateness() * TICKS_PER_SECOND * c.rate;
    const ahead = this.tick - goal;
    // (On one clock the picture never goes back for a better guess of the time; another clock is another time.)
    if (c.id !== this.clockId || ahead <= 0 || ahead > TICKS_PER_SECOND * Math.max(1, c.rate)) {
      this.clockId = c.id;
      this.tick = Math.ceil(goal - 1e-9);
    }
    this.lag = Math.max(0, Math.min(1, this.tick - goal)) / TICKS_PER_SECOND;
    return true;
  }

  /** The vessel that what is followed is part of, among those drawn. */
  subject(drawn: readonly Vessel[]): Vessel | null {
    const view = this.h.view();
    return view.mode === 'follow' ? (drawn.find((v) => v.crafts.some((c) => c.craftId === view.craft)) ?? null) : null;
  }

  /** What of all that is drawn is to be asked the name of now: each once, a few at a time. Null: nothing. */
  unnamed(drawn: readonly Vessel[], nowMs: number): { vessels: string[]; accounts: string[] } | null {
    if (nowMs - this.askedMs < ASKED_EVERY_MS) return null;
    const anew = (ids: Iterable<string>): string[] => [...new Set(ids)].filter((id) => !this.asked.has(id)).slice(0, ASKED_AT_ONCE);
    const vessels = anew(drawn.map((v) => v.id));
    const accounts = anew(drawn.flatMap((v) => v.crafts.flatMap((c) => c.ownerId ?? [])));
    if (vessels.length + accounts.length === 0) return null;
    this.askedMs = nowMs;
    for (const id of [...vessels, ...accounts]) this.asked.add(id);
    return { vessels, accounts };
  }

  /** Another session: what the last one was asked is asked again, and it was told of nothing yet. */
  clear(): void {
    this.asked.clear();
    this.askedMs = -Infinity;
    this.sessionMs = this.h.now();
    if (this.last !== null) this.last.vesselId = null;
  }

  /**
   * Where the server is to look from for what the page asks to see. WHEN THE CRAFT IS NO MORE, WHAT WAS ABOUT IT STILL IS: the
   * wreck, who flew beside it, the pad. The view goes on from where it was, and back to the craft should that be drawn again.
   */
  from(view: View): View {
    if (this.last?.craft !== craftOfView(view)) this.last = null;
    const { last, clockId } = this;
    if (last === null || clockId === null) return view;
    last.ended ||= last.vesselId === null ? this.h.now() - this.sessionMs > NAMED_WITHIN_MS : !this.h.near.isAbout(last.vesselId);
    if (!last.ended) return view;
    const { frame, p, v } = this.after(last, utOfTick(this.tick));
    return { mode: 'free', clock: clockId, frame, pos: v3.toTuple(p), vel: v3.toTuple(v) };
  }

  /** Where a craft that is no more leaves whoever looked from it: on along its way when that clears the ground, else over the ground where it was. */
  private after({ bodyId, r, v, ut }: Last, now: number): { frame: FrameRef; p: Vec3; v: Vec3 } {
    const { mu, radius } = this.h.frames.info(bodyId);
    const way = makeOrbit(bodyId, mu, r, v, ut);
    if (conicApsides(way.conic).rp <= radius) return { frame: { kind: 'body', body: bodyId }, p: quat.rotateInv(this.h.frames.orientAt(bodyId, ut), r), v: v3.zero() };
    const at = propagate(way, now);
    return { frame: { kind: 'orbit', body: bodyId }, p: at.r, v: at.v };
  }

  /** The body the view is about when it follows no vessel that is drawn; null: it says nothing of one. */
  bodyId(): string | null {
    const view = this.h.view();
    if (view.mode === 'free' && view.frame.kind !== 'part') return view.frame.body;
    const drawn = view.mode === 'free' ? this.h.near.places.drawn(view.frame) : null;
    return drawn?.bodyId ?? (this.last !== null && this.last.craft === craftOfView(view) ? this.last.bodyId : null);
  }

  /** The place of a body below whoever looks, lower than `ceiling` over its radius, m, and the one that is below them in `lead` seconds; null: there is none. */
  over(ceiling: number, lead = 0): { bodyId: string; dir: Vec3; ahead: Vec3; height: number } | null {
    const view = this.h.view();
    const free = view.mode === 'free' && view.frame.kind !== 'part' ? { bodyId: view.frame.body, p: v3.fromTuple(view.pos), v: v3.fromTuple(view.vel), turns: view.frame.kind === 'body', ut: utOfTick(this.tick) } : null;
    const { last } = this;
    const at = free ?? (last !== null && last.craft === craftOfView(view) ? { bodyId: last.bodyId, p: last.r, v: last.v, turns: false, ut: last.ut } : null);
    if (at === null) return null;
    const height = v3.len(at.p) - this.h.frames.info(at.bodyId).radius;
    if (height >= ceiling) return null;
    const below = (seconds: number): Vec3 => {
      const up = v3.normalize(v3.addScaled(at.p, at.v, seconds));
      return at.turns ? up : quat.rotateInv(this.h.frames.orientAt(at.bodyId, at.ut + seconds), up);
    };
    return { bodyId: at.bodyId, dir: below(0), ahead: below(lead), height };
  }

  /** Who looks, and from where, in the picture `s`. */
  snapshot(s: SimSnapshot): ViewerSnapshot {
    const view = this.h.view();
    const { frame, eye } = this.anchor(view, s);
    return { mode: view.mode === 'ride' ? 'menu' : view.mode, frame, eye, eyeRoot: this.inRoot(frame, eye, s) ?? atRest(), personId: null, station: null, offers: [], person: null, next: null };
  }

  private anchor(view: View, s: SimSnapshot): Anchor {
    const free = view.mode === 'free' ? { frame: view.frame, eye: { p: v3.fromTuple(view.pos), q: quat.identity() } } : null;
    const craft = craftOfView(view);
    if (craft === null) return free ?? { frame: { kind: 'orbit', body: s.frame.origin.bodyId }, eye: atRest() };
    const vessel = s.vessels.find((v) => v.crafts.some((c) => c.id === craft));
    const part = vessel?.parts.find((p) => p.craftId === craft);
    const at = free ?? (part ? { frame: { kind: 'part', craft, part: part.instanceId } as const, eye: atRest() } : null);
    const inRoot = at && this.inRoot(at.frame, at.eye, s);
    if (vessel && inRoot) {
      const body = s.bodies.find((b) => b.id === vessel.bodyId)!;
      this.last = { craft, vesselId: vessel.id, bodyId: body.id, r: v3.sub(inRoot.p, body.rRoot), v: vessel.v, ut: s.ut, ended: false };
      return at;
    }
    if (this.last?.craft === craft) {
      const { frame, p } = this.after(this.last, s.ut);
      return { frame, eye: { p, q: quat.identity() } };
    }
    return at ?? { frame: { kind: 'orbit', body: s.frame.origin.bodyId }, eye: atRest() };
  }

  /** A place of a frame in the axes of the picture; null: what the frame is part of is not in it. */
  private inRoot(frame: FrameRef, eye: Pose, s: SimSnapshot): Pose | null {
    if (frame.kind === 'part') {
      const vessel = s.vessels.find((v) => v.crafts.some((c) => c.id === frame.craft));
      const part = vessel?.parts.find((p) => p.craftId === frame.craft && p.instanceId === frame.part);
      return vessel && part ? moved(partRoot(vessel, part), eye) : null;
    }
    const body = s.bodies.find((b) => b.id === frame.body);
    return body ? moved({ p: body.rRoot, q: frame.kind === 'body' ? body.qFixedToRoot : quat.identity() }, eye) : null;
  }
}

const moved = (by: Pose, x: Pose): Pose => ({ p: v3.add(by.p, quat.rotate(by.q, x.p)), q: quat.mul(by.q, x.q) });
const partRoot = (v: VesselSnapshot, part: VesselSnapshot['parts'][number]): Pose => moved({ p: v.rRoot, q: v.q }, { p: part.localPos, q: part.localRot });
