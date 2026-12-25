/**
 * WHO ONLY LOOKS ON. Such a session has no person, no seat and no island, and nothing is predicted for it: all it draws is what the
 * server says is near its view. So its picture stands a little behind the server's clock, where every sample has one after it, and
 * what flies is drawn between two of them as what stands on a deck is.
 */
import type { FrameRef, Pose } from '@/core/contracts/frames';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { SessionRates, View } from '@/core/contracts/view';
import type { ViewerSnapshot } from '@/core/contracts/viewer';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import type { Vessel } from '@/sim/vessel';
import type { NearSet } from './near';

/** What a device that only watches asks for: nothing is stepped for it, and what it sees comes twice as often. */
export const WATCH_RATES: SessionRates = { kind: 'watch', budget: 30_000, islandHz: 10, nearHz: 20, peopleHz: 10 };

/** So often names are asked for at most, ms, and so many of either kind in one question. */
const ASKED_EVERY_MS = 1000;
const ASKED_AT_ONCE = 32;

export interface OnlookerHost {
  readonly near: NearSet;
  view(): View;
  /** The clock of what is looked at, where the server has it now; null: it was not told yet, or the line is down. */
  clock(): { id: string; tick: number; rate: number } | null;
}

/** A place, and the frame it is in. */
interface Anchor {
  frame: FrameRef;
  eye: Pose;
}

const atRest = (): Pose => ({ p: v3.zero(), q: quat.identity() });

export class Onlooker {
  /** The tick the picture stands at, and how far before its end it is drawn, s. */
  tick = 0;
  lag = 0;
  private clockId: string | null = null;
  /** Over the ground, where what is followed was last seen: there the view stays when it is no more. */
  private last: Anchor | null = null;
  private lastOf: string | null = null;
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

  /** Another session: what the last one was asked is asked again. */
  clear(): void {
    this.asked.clear();
    this.askedMs = -Infinity;
  }

  /** The body the view is about when it follows no vessel that is drawn; null: it says nothing of one. */
  bodyId(): string | null {
    const view = this.h.view();
    if (view.mode === 'free') return this.h.near.places.drawn(view.frame)?.bodyId ?? (view.frame.kind === 'part' ? null : view.frame.body);
    return view.mode === 'follow' && this.lastOf === view.craft && this.last?.frame.kind === 'body' ? this.last.frame.body : null;
  }

  /** Who looks, and from where, in the picture `s`. */
  snapshot(s: SimSnapshot): ViewerSnapshot {
    const view = this.h.view();
    const { frame, eye } = this.anchor(view, s);
    return { mode: view.mode === 'ride' ? 'menu' : view.mode, frame, eye, eyeRoot: this.inRoot(frame, eye, s) ?? atRest(), personId: null, station: null, offers: [], person: null, next: null };
  }

  private anchor(view: View, s: SimSnapshot): Anchor {
    if (view.mode === 'free') return { frame: view.frame, eye: { p: v3.fromTuple(view.pos), q: quat.identity() } };
    const vessel = view.mode === 'follow' ? s.vessels.find((v) => v.crafts.some((c) => c.id === view.craft)) : undefined;
    const part = vessel?.parts.find((p) => view.mode === 'follow' && p.craftId === view.craft);
    if (view.mode === 'follow' && vessel && part) {
      const body = s.bodies.find((b) => b.id === vessel.bodyId)!;
      this.lastOf = view.craft;
      this.last = { frame: { kind: 'body', body: body.id }, eye: { p: quat.rotateInv(body.qFixedToRoot, v3.sub(partRoot(vessel, part).p, body.rRoot)), q: quat.identity() } };
      return { frame: { kind: 'part', craft: view.craft, part: part.instanceId }, eye: atRest() };
    }
    if (view.mode === 'follow' && this.last !== null && this.lastOf === view.craft) return this.last;
    return { frame: { kind: 'orbit', body: s.frame.origin.bodyId }, eye: atRest() };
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
