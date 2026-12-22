/**
 * THE ADMISSION QUEUE (server/gate/admission.ts; ARCHITECTURE 13.2, 16.2: the cap is 20 at stage 0): a new session
 * beyond the cap is refused with ITS PLACE AND AN ESTIMATE, a freed place is the head's, an account that stops
 * asking loses its place, and with the cap lifted nothing is kept.
 */
import { describe, expect, it } from 'vitest';
import { AdmissionQueue } from '../../../server/gate/admission';

const SETTINGS = { retryMs: 5000, fallbackPlaceS: 300, maxWaiting: 4, perAddress: 8 };

describe('the admission queue', () => {
  it('under the cap everybody is let in; at the cap an account is refused with its place, the estimate and when to ask again, and keeps its place while it asks', () => {
    const q = new AdmissionQueue(SETTINGS);
    for (let k = 0; k < 20; k++) expect(q.ask(`in-${k}`, k, 20, 1000 + k)).toEqual({ admit: true });
    expect(q.ask('a', 20, 20, 2000)).toEqual({ admit: false, position: 1, etaSeconds: 300, retryAfterMs: 5000 });
    expect(q.ask('b', 20, 20, 2100)).toEqual({ admit: false, position: 2, etaSeconds: 600, retryAfterMs: 5000 });
    // Asking again changes nobody's place.
    expect(q.ask('b', 20, 20, 7100)).toMatchObject({ admit: false, position: 2 });
    expect(q.ask('a', 20, 20, 7000)).toMatchObject({ admit: false, position: 1 });
    expect(q.length(7200)).toBe(2);
    expect(q.counts).toMatchObject({ admitted: 20, refused: 4 });
  });

  it('A FREED PLACE IS THE HEAD\'S: the second in the queue and a newcomer are refused under the cap until the head has taken it or lapsed', () => {
    const q = new AdmissionQueue(SETTINGS);
    q.ask('a', 20, 20, 0);
    q.ask('b', 20, 20, 100);
    // One place frees (19 of 20 online).
    q.freed(3000);
    expect(q.ask('newcomer', 19, 20, 3100)).toMatchObject({ admit: false, position: 2 });
    expect(q.ask('b', 19, 20, 3200)).toMatchObject({ admit: false, position: 1 });
    expect(q.counts.heldForTheQueue).toBe(2);
    expect(q.ask('a', 19, 20, 4000)).toEqual({ admit: true });
    expect(q.counts.admittedFromQueue).toBe(1);
    // The lobby is full again: b is the head now, the newcomer behind it.
    expect(q.ask('b', 20, 20, 8000)).toMatchObject({ admit: false, position: 1 });
    expect(q.ask('newcomer', 20, 20, 8050)).toMatchObject({ admit: false, position: 2 });
    // Two places free at once: both are let in, in any order of asking.
    q.freed(9000);
    q.freed(9500);
    expect(q.ask('newcomer', 18, 20, 9600)).toEqual({ admit: true });
    expect(q.ask('b', 19, 20, 9700)).toEqual({ admit: true });
    expect(q.length(9800)).toBe(0);
  });

  it('an account that stops asking loses its place after three retry intervals, and the hold on a freed place ends with it', () => {
    const q = new AdmissionQueue(SETTINGS);
    q.ask('gone', 20, 20, 0);
    q.ask('stays', 20, 20, 100);
    // `stays` keeps asking; `gone` does not. Fifteen seconds and a little later `gone` is forgotten.
    q.ask('stays', 20, 20, 5100);
    q.ask('stays', 20, 20, 10_100);
    expect(q.ask('stays', 20, 20, 15_100)).toMatchObject({ admit: false, position: 1 });
    expect(q.counts.lapsed).toBe(1);
    q.freed(16_000);
    expect(q.ask('stays', 19, 20, 16_100)).toEqual({ admit: true });
  });

  it('THE ESTIMATE IS WHAT WAS MEASURED: the mean time between the last places that freed, times the position; the setting until two have freed', () => {
    const q = new AdmissionQueue(SETTINGS);
    expect(q.placeSeconds()).toBe(300);
    q.freed(0);
    expect(q.placeSeconds()).toBe(300);
    q.freed(40_000);
    q.freed(80_000);
    expect(q.placeSeconds()).toBe(40);
    q.ask('a', 20, 20, 81_000);
    expect(q.ask('b', 20, 20, 81_100)).toEqual({ admit: false, position: 2, etaSeconds: 80, retryAfterMs: 5000 });
  });

  it('the queue is bounded: an account beyond its longest length is told the place behind it and is not remembered; with the cap lifted everybody is in and nothing is kept', () => {
    const q = new AdmissionQueue(SETTINGS);
    for (let k = 0; k < 4; k++) q.ask(`w-${k}`, 20, 20, k);
    expect(q.ask('late', 20, 20, 10)).toMatchObject({ admit: false, position: 5 });
    expect(q.length(20)).toBe(4);
    expect(q.ask('anybody', 500, null, 30)).toEqual({ admit: true });
    expect(q.length(40)).toBe(0);
  });
});
