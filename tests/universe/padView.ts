/**
 * WHAT A PLAYER SEES OF A PAD (review 1 of the package, findings 1, 9 and
 * 20 (a)): three invariants on the directory's rows, checked by both lanes of the fuzzer after every
 * operation. The pad invariant the fuzzer had reads the timetable, which stays consistent while two
 * vehicles stand on one pad; these read the vehicles.
 *
 *   twoOnPad         never two vehicles standing on one pad on one clock (`VesselRec.pad`, `clockId`);
 *   unflownPastHold  no seat its session has not flown to is still on its pad after `pads.reservationHold` of
 *                    up-time (it is rolled back, the pad freed and the session told);
 *   stayPastCap      no vehicle its session flew to is still on its pad after `pads.maxStayUpTime` of up-time
 *                    (the cap that only rolls back). One that stands ready with nobody aboard has no such stay.
 *
 * The watch sees a vehicle first at the check after the operation that seated it, and its session's first
 * flight at the check after that: both ages are therefore never over-stated, and a violation is one.
 */
import type { Universe } from '@/universe/universe';

export type PadFault = 'twoOnPad' | 'unflownPastHold' | 'stayPastCap';

export interface PadWatch {
  /** Per vehicle on a pad: the pad, the up-time it was first seen there, the up-time its session was first seen to have flown to it. */
  standing: Map<string, { pad: string; seenUpMs: number; flownUpMs: number | null }>;
  /** Distinct occurrences by fault (a pair of vehicles, or a vehicle), with the first one in words. */
  faults: Map<PadFault, { keys: Set<string>; first: string }>;
}

export const padWatch = (): PadWatch => ({ standing: new Map(), faults: new Map() });
export const padFaults = (w: PadWatch, fault: PadFault): number => w.faults.get(fault)?.keys.size ?? 0;

/** A new universe under the same watch (the next sequence): what stood on the pads of the last one is forgotten, the faults are kept. */
export function padWatchReset(w: PadWatch): void {
  w.standing.clear();
}

/** One look at the pads of `u`. `where` names the sequence for the first fault of each kind; `slackMs` is what a due timer may be late by (a look is made after the timers ran). */
export function lookAtPads(u: Universe, w: PadWatch, where: string, slackMs = 1000): void {
  const up = u.up;
  const note = (fault: PadFault, key: string, text: string): void => {
    let f = w.faults.get(fault);
    if (!f) w.faults.set(fault, (f = { keys: new Set(), first: `${where}: ${text}` }));
    f.keys.add(`${where}|${key}`);
  };
  const flown = new Set<string>();
  // A SEAT is a session's: a vehicle whose pilot has left is no seat any more (it stands ready for the next one).
  const seated = new Set<string>();
  for (const p of u.pilots.values()) {
    if (p.vesselId === null) continue;
    seated.add(p.vesselId);
    if (p.flown) flown.add(p.vesselId);
  }
  const byPadAndClock = new Map<string, string[]>();
  const here = new Set<string>();
  for (const rec of u.vessels.values()) {
    if (rec.pad === null || rec.status === 'tombstone') continue;
    here.add(rec.id);
    let s = w.standing.get(rec.id);
    if (!s || s.pad !== rec.pad) w.standing.set(rec.id, (s = { pad: rec.pad, seenUpMs: up, flownUpMs: null }));
    if (s.flownUpMs === null && flown.has(rec.id)) s.flownUpMs = up;
    // (Nobody aboard: the stay begins anew with the next pilot.)
    if (!seated.has(rec.id) && u.pilotsAboard(rec.id).length === 0 && rec.status === 'passive') Object.assign(s, { seenUpMs: up, flownUpMs: null });
    const key = `${rec.pad}@${rec.clockId ?? u.live.id}`;
    byPadAndClock.set(key, [...(byPadAndClock.get(key) ?? []), rec.id]);
    const hold = u.rules.pads.reservationHold * 1000;
    const cap = u.rules.pads.maxStayUpTime * 1000;
    if (s.flownUpMs === null && seated.has(rec.id) && up - s.seenUpMs > hold + slackMs) note('unflownPastHold', rec.id, `${rec.id} has stood unflown on ${rec.pad} for ${((up - s.seenUpMs) / 1000).toFixed(1)} s of up-time (the hold is ${hold / 1000} s)`);
    if (s.flownUpMs !== null && up - s.flownUpMs > cap + slackMs) note('stayPastCap', rec.id, `${rec.id} has stood on ${rec.pad} for ${((up - s.flownUpMs) / 1000).toFixed(1)} s of up-time since its session flew to it (the cap is ${cap / 1000} s)`);
  }
  for (const id of [...w.standing.keys()]) if (!here.has(id)) w.standing.delete(id);
  for (const [key, ids] of byPadAndClock) {
    if (ids.length < 2) continue;
    ids.sort();
    note('twoOnPad', `${key}|${ids.join('+')}`, `${ids.join(' and ')} both stand on ${key.replace('@', ' on clock ')}`);
  }
}
