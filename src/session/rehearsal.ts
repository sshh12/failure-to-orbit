/**
 * THE REHEARSAL (the lead's order of 2026-12-03). The single large frames of a launch
 * are mostly THE FIRST RUN OF THEIR CODE: the same ascent flown three times in one process has its ignition at
 * 12.0, 2.0 and 1.5 ms. A rehearsal runs that code once before the flight needs it: A SECOND SESSION, on the same
 * terrain authority, whose craft is launched as the flight's will be, whose stages are pressed at once with the
 * levers open, flown in frames until each press has done its work, and THROWN AWAY.
 *
 * IT IS OFFERED IN SLICES COUNTED IN WORK. The session reads no clock and sets no timer: the
 * caller takes one `slice()` when it has room for one (a frame of a camera flight, a turn behind a title) and
 * the rehearsal does a counted amount in it. THE SLICES, IN ORDER (`Rehearsal.phase`):
 * A SLICE NEVER WAITS: nothing is awaited inside one. Where the scratch session is not ready yet, or the ground it
 * needs is being read, the slice does nothing, answers false ("not yet"; counted apart, `Rehearsal.waits`) and
 * the caller's turn goes on; the next slice asks again. The promise `slice()` returns is resolved when the call
 * returns.
 *   'making'     ONE slice: the scratch session is made (`open()`).
 *   'opening'    ONE slice, once the scratch session is ready (its `ready` has resolved). With `launch` this is an
 *                EMPTY universe; without it the scenario's own craft was launched on its pad by the session
 *                itself, IN ONE TASK OF ITS OWN (a third of a second on real ground: for a tool and a test, not
 *                for a page).
 *   'launching'  only with `launch`: THE SCRATCH CRAFT IS LAUNCHED BY THE SESSION'S OWN SLICED LAUNCH
 *                (`SessionOptions.launchSliceVertices`): the request is made, and
 *                EVERY SLICE OF THE REHEARSAL IS ONE `advance` OF THE SCRATCH SESSION, WHICH LETS ONE SLICE OF THE
 *                LAUNCH GO ON (the vehicle's analysis; the bound by place; the list of tiles; the pad's collision
 *                surface, `launchSliceVertices` vertices each; the seat). So NO SLICE OF A REHEARSAL IS LARGER
 *                THAN A SLICE OF A LAUNCH. A launch's slice runs when its caller's turn ends: in the same task
 *                as the `slice()` that let it go on, after that call has returned.
 *   'flying'     every slice flies `frames` FRAMES (`advance(frameSeconds)` and a `snapshot()`, as a frame loop
 *                does; one by default) when the terrain the scratch session asks for is in (the session's own
 *                protocol: `terrainPending` / `terrainRefusal`), pressing the next stage where the script says.
 *                The first of them opens the levers and presses the first stage.
 *   'done'       the slice that ends the script has disposed of the scratch session and answered true.
 * THE SCRIPT: the levers open, the first stage pressed in the first frame; after the clamps have let go (or, for
 * a press that releases none, at once) `settleFrames` frames more; then the next press, to `presses` presses.
 *
 * WHAT A REHEARSAL SHARES WITH THE FLIGHT, AND WHY THAT IS RIGHT: the terrain authority. The collision surface
 * under the pad is a memo of the authority; the scratch craft stands on the flight's pad, so what its launch
 * evaluates of that surface the flight's launch finds made (the flight's craft is the same to the bit: a memo;
 * tests/unit/session/spawnSlices.test.ts). The analysis of the vehicle is the caller's to hand to both
 * (`SessionOptions.vehicleFacts`). Nothing else is shared: another universe, other ids, another clock.
 *
 * WHAT IT WARMS, by what it has seen happen (`Rehearsal.warmed`: the kinds of event of the scratch flight):
 * with one press the ignition, the clamps' release and their split (the pieces' structure and colliders, their
 * clearance, the host's row, the plan's first prediction off the pad, a snapshot with a second vessel); with
 * more presses each later stage's firing (a separation, the fairing's jettison when its stage is among them).
 * WHAT IT CANNOT: the collector's pauses (they fall where memory was allocated, not where code is new); code
 * only a later phase runs and the script does not reach (a sphere-of-influence hand-over, the entry's heating,
 * the canopies); and whatever is first run outside the session (a renderer's pipelines for a second vessel).
 *
 * IT NEVER TOUCHES THE FLIGHT'S STATE. The flight flown after a rehearsal is the same flight to the hash
 * (tests/unit/session/rehearsal.test.ts; `tools/sim/stepCost.ts --rehearse` over the whole mission). One thing
 * a caller whose clock runs through a sliced launch must know: after a rehearsal the flight's own launch has
 * fewer slices to make (the pad's surface is made), so its craft is seated some frames EARLIER - the same craft
 * at an earlier tick, as after any earlier launch from that pad.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { LocalSession, SeatResult, SpawnRequest } from '@/core/contracts/session';
import { terrainRefusalText } from '@/core/contracts/terrain';

export interface RehearsalOptions {
  /**
   * THE SCRATCH CRAFT IS LAUNCHED BY THIS REQUEST, in the scratch session's own slices (the phase 'launching'):
   * the session `open()` makes is then a universe without a craft (the scenario the flight's own session is
   * made of before its launch), opened with the `launchSliceVertices` the flight's is. Absent: the scratch
   * session's scenario has its own craft, placed and launched in the one slice of the phase 'opening'.
   */
  launch?: SpawnRequest;
  /** How many stage presses are rehearsed (1: the ignition and the clamps' release). Default 1. */
  presses?: number;
  /** Frames flown after a press has done its work, before the next press or the end. Default 120 (two seconds). */
  settleFrames?: number;
  /** The frame the scratch session is flown in, s. Default 1/60. */
  frameSeconds?: number;
  /** The script is given up after this many frames in all (a scenario whose clamps never let go). Default 3,600. */
  maxFrames?: number;
}

export interface Rehearsal {
  /**
   * The next slice of work (the head of this file has them in order). Resolves TRUE WHEN THE REHEARSAL IS OVER
   * (the scratch session is gone); after that it does nothing and answers true. `frames`: how many frames a
   * slice of the phase 'flying' flies (default 1; no other phase reads it). NOTHING IS AWAITED INSIDE IT (the
   * promise is resolved when the call returns): a slice that finds the scratch session or its ground not in
   * yet does nothing and answers false. Rejects when the scratch session's terrain is refused or its launch is.
   */
  slice(frames?: number): Promise<boolean>;
  readonly phase: 'making' | 'opening' | 'launching' | 'flying' | 'done';
  readonly done: boolean;
  /** Slices that did their work, those of them that let a slice of the launch go on, and frames flown (counts of work, for a caller's budget and for a test). */
  readonly slices: number;
  readonly launchSlices: number;
  readonly frames: number;
  /** Slices that answered "not yet" and did nothing (the scratch session was not ready, or its ground was being read). */
  readonly waits: number;
  /** The stage presses made so far, each with the frame it was made in and what the session answered. */
  readonly presses: readonly { frame: number; ok: boolean; reason: string | null }[];
  /** The kinds of event the scratch flight has had, in the order they first happened: what has run once. */
  readonly warmed: readonly string[];
  /** Give the rehearsal up: the scratch session is disposed of (also by the last slice). */
  dispose(): void;
}

const OPEN: ControlInputs = { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 1 };

/** A rehearsal over the session `open()` makes (`rehearse` of ./index.ts). */
export function rehearsalOf(open: () => LocalSession, options: RehearsalOptions = {}): Rehearsal {
  const wanted = Math.max(1, Math.floor(options.presses ?? 1));
  const settle = Math.max(0, Math.floor(options.settleFrames ?? 120));
  const frameSeconds = options.frameSeconds ?? 1 / 60;
  const maxFrames = Math.max(1, Math.floor(options.maxFrames ?? 3600));
  let scratch: LocalSession | null = null;
  let phase: Rehearsal['phase'] = 'making';
  let slices = 0;
  let launchSlices = 0;
  let frames = 0;
  /** The launch's answer, once it has one (the phase 'launching'). */
  let seat: SeatResult | null = null;
  let seatFailed: unknown = null;
  /** Slices that found the scratch session or its ground not in yet and did nothing. */
  let waits = 0;
  /** The scratch session's `ready` has resolved; or what it rejected with. */
  let isReady = false;
  let readyFailed: unknown = null;
  /** The frame at which the press under way had done its work (-1: not yet). */
  let worked = -1;
  const presses: { frame: number; ok: boolean; reason: string | null }[] = [];
  const warmed: string[] = [];

  const end = (): void => {
    phase = 'done';
    scratch?.dispose();
    scratch = null;
  };
  /** The phase as it stands now (asked again after every wait and every call that may have ended the rehearsal). */
  const at = (): Rehearsal['phase'] => phase;
  const press = (sim: LocalSession): void => {
    const r = sim.commands.stage();
    presses.push({ frame: frames, ok: r.ok, reason: r.ok ? null : (r.reason ?? null) });
    // (A press the session refuses has no work to wait for: the script goes on from here.)
    worked = r.ok && presses.length === 1 ? -1 : frames;
  };
  /**
   * The scratch session's ground is in (the session's own protocol: the question asks the authority for what the
   * session needs now; a refusal ends the rehearsal). False: it is being read - NOTHING IS AWAITED HERE, the slice
   * answers "not yet" and the caller's turn goes on.
   */
  const ground = (sim: LocalSession): boolean => {
    const pending = sim.terrainPending();
    const refused = sim.terrainRefusal();
    if (refused !== null) {
      end();
      throw new Error(`rehearsal: ${terrainRefusalText(refused)}`);
    }
    return pending === null;
  };

  /** One slice. True: it did its counted work. False: NOT YET - the scratch session or its ground is not in, and nothing was done. */
  const work = (count: number): boolean => {
    if (at() === 'making') {
      const made = open();
      scratch = made;
      made.ready.then(
        () => (isReady = true),
        (e: unknown) => (readyFailed = e ?? new Error('rehearsal: the scratch session did not become ready')),
      );
      phase = 'opening';
      return true;
    }
    const sim = scratch!;
    if (at() === 'opening') {
      if (readyFailed !== null) {
        const e = readyFailed;
        end();
        throw e instanceof Error ? e : new Error(`rehearsal: ${String(e)}`);
      }
      if (!isReady) return false;
      if (options.launch === undefined) phase = 'flying';
      else {
        const universe = sim.universe;
        if (universe === undefined) {
          end();
          throw new Error('rehearsal: the scratch session has no universe to launch a craft into');
        }
        phase = 'launching';
        universe.spawn(options.launch).then(
          (answer) => (seat = answer),
          (e: unknown) => (seatFailed = e ?? new Error('rehearsal: the launch failed')),
        );
      }
      return true;
    }
    if (at() === 'launching') {
      if (seatFailed !== null) {
        end();
        throw seatFailed instanceof Error ? seatFailed : new Error(`rehearsal: ${String(seatFailed)}`);
      }
      if (seat !== null) {
        if (!seat.ok) {
          const reason = seat.reason;
          end();
          throw new Error(`rehearsal: the launch was refused: ${reason}`);
        }
        phase = 'flying';
      } else {
        // ONE `advance` OF THE SCRATCH SESSION: one slice of its launch goes on when this turn ends.
        if (!ground(sim)) return false;
        launchSlices++;
        sim.advance(frameSeconds);
        return true;
      }
    }
    // 'flying'.
    if (!ground(sim)) return false;
    if (presses.length === 0) {
      sim.setControls(OPEN);
      press(sim);
    }
    let first = true;
    for (let k = Math.max(1, Math.floor(count)); k > 0 && at() === 'flying'; k--) {
      // (The ground a frame needs is asked for before it; where it is being read the slice ends with the frames it has flown.)
      if (!first && !ground(sim)) break;
      first = false;
      sim.advance(frameSeconds);
      const shot = sim.snapshot();
      frames++;
      for (const e of shot.events) {
        if (!warmed.includes(e.type)) warmed.push(e.type);
        // (The first press has done its work when the clamps have let go.)
        if (worked < 0 && e.type === 'clampsReleased') worked = frames;
      }
      if (frames >= maxFrames) end();
      else if (worked >= 0 && frames >= worked + settle) {
        if (presses.length >= wanted) end();
        else press(sim);
      }
    }
    return true;
  };

  return {
    // (Nothing is awaited: the promise is resolved when the call returns. A slice that finds the scratch session or
    // its ground not in yet does nothing and is counted apart.)
    async slice(count = 1): Promise<boolean> {
      if (at() === 'done') return true;
      if (work(count)) slices++;
      else waits++;
      return at() === 'done';
    },
    get phase() {
      return phase;
    },
    get done() {
      return at() === 'done';
    },
    get slices() {
      return slices;
    },
    get waits() {
      return waits;
    },
    get launchSlices() {
      return launchSlices;
    },
    get frames() {
      return frames;
    },
    presses,
    warmed,
    dispose: end,
  };
}
