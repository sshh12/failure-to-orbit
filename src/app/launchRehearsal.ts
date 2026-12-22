/**
 * THE LAUNCH'S REHEARSAL, A SLICE A FRAME WHERE A FRAME HAS THE ROOM (src/session
 * `rehearse`): before the first flight of a page a scratch session launches a craft from the flight's pad on the
 * page's own height authority, fires its first stage and flies it past the clamps' release, so that the flight's
 * own launch and ignition are not the first run of their code (the ignition's frame 2.2 ms where it was 10.9 to
 * 12.0; the flight's launch 4 slices and 2.4 ms where it was 116 slices and 275 ms: contact-docking's numbers).
 *
 * The session offers it as slices that never wait; THIS MODULE DECIDES WHICH FRAME TAKES ONE (the lead's
 * conditions of 2026-12-03):
 *
 *  - ONE SLICE A FRAME AT MOST, asked for when the frame's own work is over, and not before the promise jobs of
 *    the slice before it have run (a launch's slice runs when its caller's turn ends).
 *  - ONLY IN A FRAME THAT HAS THE ROOM. The phases 'making', 'opening' and 'launching' have slices of up to
 *    10.6 ms (the scratch session's making; the launch's bound by place, 9.7 ms; its seat, 10.1 and 9.6 ms): one
 *    is taken only when the frame function itself took HEAVY_SLICE_ROOM_MS or less, so that frame and slice are
 *    inside the display's 16.7 ms. The phase 'flying' has slices of 0.4 ms at the median and 7.4 ms at the most
 *    (the scratch clamps' release): LIGHT_SLICE_ROOM_MS.
 *  - THE HEAVY PHASES ONLY WHILE THE MENU HAS THE VIEW AT REST - the title behind its key, the hub and its
 *    screens - and NEVER DURING A TRANSIT'S CAMERA FLIGHT; the phase 'flying' also in a transit's frames.
 *  - NOTHING in a flight, under a calibration's shot or under the boot.
 *
 * It ends when the rehearsal is over, when the flight it rehearsed for begins (`end()`: a rehearsal that did not
 * get there is given up - the flight then runs its code for the first time itself, as before), or when a slice
 * rejects (the scratch session's ground or launch was refused: said once, never tried again). One rehearsal a
 * page: the code it runs once has run for the page's life.
 */
import type { Rehearsal } from '@/session';

/** A frame function of at most this many ms takes a slice of the phases 'making', 'opening', 'launching' (10.6 ms at the most: 14.6 ms of the display's 16.7 with it). */
export const HEAVY_SLICE_ROOM_MS = 4;
/** A frame function of at most this many ms takes a slice of the phase 'flying' (7.4 ms at the most: 14.4 ms with it). */
export const LIGHT_SLICE_ROOM_MS = 7;
/** A slice is listed with its frame when it took this long, ms. */
const LISTED_SLICE_MS = 5;
/** Slices listed (the longest). */
const LISTED = 16;

/** Where the frame is: the menu's camera at rest (the title behind its key, the hub, its screens), a transit's camera flight, or anywhere else (a flight, the boot, a calibration's shot). */
export type RehearsalPlace = 'menu' | 'transit' | 'elsewhere';

export interface PhaseCount {
  /** Slices asked for in the phase, their time in all and the longest, ms (a slice that answered "not yet" is counted with its own short time). */
  slices: number;
  ms: number;
  longestMs: number;
}

export interface LaunchRehearsalReport {
  /** 'waiting': nothing begun yet; 'running'; 'done': the rehearsal ran to its end; 'ended': given up (the flight began first, or the page went); 'failed': a slice rejected. */
  state: 'waiting' | 'running' | 'done' | 'ended' | 'failed';
  /** The rehearsal's own phase when last asked; null before it was begun. */
  phase: Rehearsal['phase'] | null;
  /** The session's counts: slices that did work, those of the launch, frames flown, slices that answered "not yet", what has run once. */
  slices: number;
  launchSlices: number;
  frames: number;
  waits: number;
  warmed: string[];
  /** This module's: per phase, the slices it asked for and their time. */
  phases: Partial<Record<Rehearsal['phase'], PhaseCount>>;
  /** Frames that took no slice because the frame's own work left no room, and because of where the frame was. */
  noRoom: number;
  notHere: number;
  /** The longest main-thread time of a frame function and the slice taken after it, together, ms (the display's interval is 16.7). */
  longestFrameWithSliceMs: number;
  /** The slices of LISTED_SLICE_MS or more, the longest first: the phase, the slice's time and the frame function's before it, ms. */
  listed: { phase: Rehearsal['phase']; sliceMs: number; frameMs: number }[];
  error: string | null;
}

export interface LaunchRehearsalDeps {
  /** Make the rehearsal, once what it needs is there (the launch it rehearses is known, its pad's body is held); null = not yet, asked again in a later frame. */
  begin(): Rehearsal | null;
  /** The page's clock, ms. */
  now(): number;
  /** Call `then` when the promise jobs that are due now have run (a chain of microtasks): where a slice's work has ended. */
  afterJobs(then: () => void): void;
  /** A slice rejected: said once. */
  onError(message: string): void;
}

export interface LaunchRehearsal {
  /** At the end of a frame's own work: `frameMs` is what the frame function took. Takes one slice, or none. */
  frame(place: RehearsalPlace, frameMs: number): void;
  /** The flight the rehearsal was for begins, or the page goes: a rehearsal that is not over is given up. */
  end(): void;
  /** The slice taken since the last call, if one was and its work has ended: its phase and its time, ms (a late frame is noted with the slice before it). */
  takeLast(): { phase: Rehearsal['phase']; sliceMs: number } | null;
  report(): LaunchRehearsalReport;
}

export function createLaunchRehearsal(deps: LaunchRehearsalDeps): LaunchRehearsal {
  let rehearsal: Rehearsal | null = null;
  let state: LaunchRehearsalReport['state'] = 'waiting';
  /** A slice was asked for and the promise jobs behind it have not run yet. */
  let busy = false;
  let noRoom = 0;
  let notHere = 0;
  let longestFrameWithSliceMs = 0;
  let error: string | null = null;
  const phases: Partial<Record<Rehearsal['phase'], PhaseCount>> = {};
  let listed: LaunchRehearsalReport['listed'] = [];
  let last: { phase: Rehearsal['phase']; sliceMs: number } | null = null;

  const over = (): boolean => state === 'done' || state === 'ended' || state === 'failed';

  return {
    frame(place, frameMs) {
      if (over() || busy) return;
      if (!rehearsal) {
        // It begins where its heavy phases may run: with the menu's view at rest.
        if (place !== 'menu') return;
        rehearsal = deps.begin();
        if (!rehearsal) return;
        state = 'running';
      }
      const r = rehearsal;
      if (r.done) {
        state = 'done';
        return;
      }
      const phase = r.phase;
      const heavy = phase !== 'flying';
      if (place === 'elsewhere' || (heavy && place !== 'menu')) {
        notHere++;
        return;
      }
      if (frameMs > (heavy ? HEAVY_SLICE_ROOM_MS : LIGHT_SLICE_ROOM_MS)) {
        noRoom++;
        return;
      }
      const from = deps.now();
      busy = true;
      r.slice().then(
        (ended) => {
          if (ended && state === 'running') state = 'done';
        },
        (e: unknown) => {
          if (over()) return;
          state = 'failed';
          error = e instanceof Error ? e.message : String(e);
          r.dispose();
          deps.onError(`rehearsal: ${error}`);
        },
      );
      deps.afterJobs(() => {
        busy = false;
        const sliceMs = deps.now() - from;
        const count = (phases[phase] ??= { slices: 0, ms: 0, longestMs: 0 });
        count.slices++;
        count.ms += sliceMs;
        count.longestMs = Math.max(count.longestMs, sliceMs);
        longestFrameWithSliceMs = Math.max(longestFrameWithSliceMs, frameMs + sliceMs);
        last = { phase, sliceMs };
        if (sliceMs >= LISTED_SLICE_MS) {
          listed.push({ phase, sliceMs, frameMs });
          listed.sort((a, b) => b.sliceMs - a.sliceMs);
          if (listed.length > LISTED) listed = listed.slice(0, LISTED);
        }
      });
    },
    end() {
      if (over()) return;
      const begun = rehearsal !== null;
      state = begun && rehearsal!.done ? 'done' : 'ended';
      if (state === 'ended') rehearsal?.dispose();
    },
    takeLast() {
      const taken = last;
      last = null;
      return taken;
    },
    report: () => ({
      state,
      phase: rehearsal?.phase ?? null,
      slices: rehearsal?.slices ?? 0,
      launchSlices: rehearsal?.launchSlices ?? 0,
      frames: rehearsal?.frames ?? 0,
      waits: rehearsal?.waits ?? 0,
      warmed: [...(rehearsal?.warmed ?? [])],
      phases: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, { ...v }])),
      noRoom,
      notHere,
      longestFrameWithSliceMs,
      listed: listed.map((l) => ({ ...l })),
      error,
    }),
  };
}
