/**
 * THE TIME-REQUEST WINDOW OF THE TWO SESSION LAYERS COUNTS WHAT THE DIRECTORY COUNTS (request server-persistence-27; the
 * lead's law F2 of request universe-directory-55: WHAT SLOWS OR STOPS TIME IS NEVER REFUSED FOR RATE, and stepping the warp
 * ladder key by key is ordinary play). src/net/session/limits.ts `TimeWindow`, used by the server's session
 * (`AccountLimits.time`) and the client's (`pace.time`). Independent review 3 of the universe found the seventh time request
 * in ten seconds refused whatever it was, a STOP and a HOLD included (the clock ran 7 s more at 50x in its probe). The
 * directory's own case: tests/universe/review3-time.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, wireLimits, type TimeRequest } from '@/core/contracts/net';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { RateWindow, TimeWindow } from '@/net/session/limits';
import { NO_LOAN, TestGateway } from './helpers/gateway';
import { NARROW } from './helpers/narrow';

const L = wireLimits(DEFAULT_UNIVERSE_RULES);
const fresh = (): TimeWindow => new TimeWindow(L.timeMessages, L.timeMessageWindow * 1000);
const rate = (warpIndex: number): TimeRequest => ({ kind: 'setRate', warpIndex });

describe('the time-request window counts what the directory counts (request server-persistence-27)', () => {
  it('THE REVIEW\'s PROBE: SEVEN PRESSES UP THE LADDER IN THREE AND A HALF SECONDS, THEN A STOP AND A HOLD - ALL TAKEN; the whole ladder from 1x to its top a key every 0.3 s - every key taken; the old window refused the seventh press and the stop', () => {
    const w = fresh();
    const old = new RateWindow(L.timeMessages, L.timeMessageWindow * 1000);
    const taken: boolean[] = [];
    const oldTaken: boolean[] = [];
    let t = 0;
    for (let i = 1; i <= 7; i++, t += 500) {
      taken.push(w.admit(rate(i), t));
      oldTaken.push(old.admit(t));
    }
    taken.push(w.admit(rate(0), t), w.admit({ kind: 'hold', on: true }, t + 10));
    oldTaken.push(old.admit(t), old.admit(t + 10));
    expect(taken).toEqual(Array(9).fill(true));
    // (THE TWIN, the window as it was: every time request counted.)
    expect(oldTaken.filter((x) => !x).length).toBeGreaterThan(0);
    expect(oldTaken.slice(-2)).toEqual([false, false]);
    // The ladder from 1x to its top, a key every 0.3 s.
    const ladder = fresh();
    expect(WARP_LEVELS.map((_, i) => ladder.admit(rate(i), i * 300))).toEqual(WARP_LEVELS.map(() => true));
  });

  it('EIGHT RAISES BACK TO A RATE ALREADY REACHED IN ONE WINDOW, EACH FOLLOWED BY A STOP: every stop taken; the raises are one walk and then counted - the limit\'s worth taken, the rest refused; a new window walks again', () => {
    const w = fresh();
    let t = 0;
    const raises: boolean[] = [];
    const stops: boolean[] = [];
    for (let k = 0; k < 8; k++, t += 400) {
      raises.push(w.admit(rate(6), t));
      stops.push(w.admit(rate(0), t + 200));
    }
    expect(stops).toEqual(Array(8).fill(true));
    // The first raise began the walk (not counted); the next `timeMessages` are counted and taken; the rest refused.
    expect(raises.filter((x) => x).length).toBe(Math.min(8, 1 + L.timeMessages));
    expect(raises.slice(0, Math.min(8, 1 + L.timeMessages))).toEqual(Array(Math.min(8, 1 + L.timeMessages)).fill(true));
    // A window later: the walk begins again.
    expect(w.admit(rate(6), t + L.timeMessageWindow * 1000 + 1)).toBe(true);
  });

  it('WHAT ASKS ANOTHER PILOT OR JUMPS IS COUNTED (link, meet, askAdvance, jumpToTick, jumpToClock, warpTo); WHAT ANSWERS OR LETS GO IS NEVER (reply, unlink, follow, hold on); leaving a hold is a climb', () => {
    const w = fresh();
    const counted: TimeRequest[] = [{ kind: 'link', accountId: 'a' }, { kind: 'meet', accountId: 'a', atTick: 1 }, { kind: 'askAdvance', vesselId: 'v' }, { kind: 'jumpToTick', tick: 1 }, { kind: 'jumpToClock', clockId: 'c' }, { kind: 'warpTo', tick: 1 }];
    const results = Array.from({ length: L.timeMessages + 2 }, (_, i) => w.admit(counted[i % counted.length]!, i));
    expect(results.filter((x) => x).length).toBe(L.timeMessages);
    // The window is full of counted requests: what answers, lets go or stops still passes.
    for (const free of [{ kind: 'reply', proposalId: 'p', accept: true }, { kind: 'unlink', accountId: 'a' }, { kind: 'follow', accountId: null }, { kind: 'hold', on: true }, rate(0)] as TimeRequest[]) expect(w.admit(free, 100), free.kind).toBe(true);
    // Leaving the hold begins a walk (a climb from 0 to 1x): taken; leaving it again at once is at the walk's top - counted, and the window is full.
    expect(w.admit({ kind: 'hold', on: false }, 101)).toBe(true);
    expect(w.admit({ kind: 'hold', on: false }, 102)).toBe(false);
  });

  it('THROUGH THE SERVER\'s SESSION (the gateway\'s `ServerSession`): seven presses up the ladder and a STOP in four seconds are none of them dropped for rate', () => {
    const gw = new TestGateway({ ...NARROW, ...NO_LOAN }, () => undefined);
    gw.at(1000);
    for (let i = 1; i <= 8; i++) {
      gw.session.messages([{ type: 'time', cmdId: i, tick: 0, request: rate(i <= 7 ? i : 0) }]);
      gw.at(1000 + i * 450);
    }
    expect(gw.session.dropped.time).toBe(0);
  });
});
