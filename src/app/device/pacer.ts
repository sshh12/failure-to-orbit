/**
 * WHICH OF THE DISPLAY'S FRAMES THE GAME DRAWS. A display can only show a picture on one of its own beats, so a renderer that is
 * to draw sixty frames a second at most draws every one, every second, every third: evenly, at a pace that display can give. A
 * display of ninety beats gives ninety or forty-five and never sixty: what is asked of the renderer is what its display can give.
 */

/** More frames a second than wanted by this much are drawn rather than half as many. */
const OVER = 1.3;
/** The display is listened to for so many beats at a time; the beat is that of the quick ones among them. */
const LISTENED = 20;
const QUICK = 0.2;
/** Beats this far apart are a page that was away, ms. */
const AWAY_MS = 100;
/** Beats left out keep the time of the display: so far from a whole number of them, it has another one now. */
const OFF_BEAT = 0.15;
/** A frame may come before its time by this part of a beat. */
const EARLY = 0.6;

export interface Pacer {
  /** The display's next picture is due at `now`: draw into it, at `hz` frames a second (Infinity: into every one)? */
  due(now: number, hz: number): boolean;
  /** Between two frames drawn at `hz` on this display, ms: no renderer can be asked for less. */
  intervalMs(hz: number): number;
}

export function createPacer(): Pacer {
  let beat = 1000 / 60;
  let last: number | null = null;
  let drawnAt = -Infinity;
  let heard: number[] = [];

  const listen = (now: number): void => {
    const ms = last === null ? AWAY_MS : now - last;
    last = now;
    if (ms <= 0 || ms >= AWAY_MS) return;
    heard.push(ms);
    if (heard.length < LISTENED) return;
    const quick = heard.sort((a, b) => a - b)[Math.floor(LISTENED * QUICK)]!;
    heard = [];
    // (A page that is slow hears every second beat of the same display: that is no slower one.)
    const beats = quick / beat;
    if (beats < 1 - OFF_BEAT / 2 || Math.abs(beats - Math.round(beats)) > OFF_BEAT) beat = quick;
  };
  const every = (hz: number): number => Math.max(1, Math.ceil(1000 / beat / (hz * OVER)));

  return {
    due(now, hz) {
      listen(now);
      if (hz !== Infinity && now - drawnAt < (every(hz) - EARLY) * beat) return false;
      drawnAt = now;
      return true;
    },
    intervalMs(hz) {
      const n = every(hz);
      return n === 1 ? 1000 / hz : Math.max(1000 / hz, n * beat);
    },
  };
}
