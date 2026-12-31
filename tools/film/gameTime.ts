/**
 * How much of the game's own time goes by in a recording. A ship that coasts under time warp lives hours in a minute of film, and
 * that is not how it was as little as a stretch the editor sped up: the signs on the picture count both.
 */
import type { Recording } from './recording';

interface Sample {
  at: number;
  ut: number;
  /** The clock of a flight, or the one the menus show the world by: the two are not the same to the second. */
  flown: boolean;
}

/** Game seconds in a second of the recording, from `from` to `to`. */
interface Pace {
  from: number;
  to: number;
  rate: number;
}

export interface GameTime {
  /** The game's seconds between two moments of the recording; those the log does not tell count as they were filmed. */
  between(from: number, to: number): number;
  /** The game's clock at a moment, to be compared with another page's; null where the log does not tell it. */
  clock(at: number): { ut: number; flown: boolean } | null;
  /** The stretches in which the game ran faster than the camera, with the highest pace in each. */
  fast(from: number, to: number): (Pace & { most: number })[];
}

/** The page says once a second how it stands: a moment farther than this from any word of it is not known, s. */
const NEAR = 3;
/** A clock that is set right by the server is no time warp: so much faster it has to run, and gain so much, s. */
const FASTER = 1.2;
export const GAINED = 0.75;

export function gameTimeOf(r: Recording, camera: string): GameTime {
  const samples = r.events.flatMap((e): Sample[] => {
    const ut = e.facts?.ut;
    return e.what === 'state' && e.camera === camera && typeof ut === 'number' ? [{ at: e.at, ut, flown: e.facts!.situation !== 'none' }] : [];
  });
  const paces = samples.slice(1).flatMap((b, i): Pace[] => {
    const a = samples[i]!;
    return b.at > a.at ? [{ from: a.at, to: b.at, rate: a.flown === b.flown ? (b.ut - a.ut) / (b.at - a.at) : 1 }] : [];
  });
  const within = (from: number, to: number): Pace[] => paces.flatMap((p) => (p.to > from && p.from < to ? [{ from: Math.max(from, p.from), to: Math.min(to, p.to), rate: p.rate }] : []));
  return {
    between: (from, to) => (to < from ? -1 : 1) * within(Math.min(from, to), Math.max(from, to)).reduce((s, p) => s + (p.to - p.from) * (p.rate - 1), Math.abs(to - from)),
    clock(at) {
      const next = samples.findIndex((s) => s.at >= at);
      const [a, b] = [samples[(next < 0 ? samples.length : next) - 1], samples[next]];
      if (a && b && a.flown === b.flown) return { ut: a.ut + ((b.ut - a.ut) * (at - a.at)) / (b.at - a.at), flown: a.flown };
      const one = [a, b].filter((s) => s !== undefined && Math.abs(s.at - at) <= NEAR)[0];
      return one ? { ut: one.ut + at - one.at, flown: one.flown } : null;
    },
    fast(from, to) {
      const out: (Pace & { most: number })[] = [];
      for (const p of within(from, to)) {
        if (p.rate <= FASTER) continue;
        const last = out.at(-1);
        if (last && last.to === p.from) {
          last.rate = (last.rate * (last.to - last.from) + p.rate * (p.to - p.from)) / (p.to - last.from);
          last.to = p.to;
          last.most = Math.max(last.most, p.rate);
        } else out.push({ ...p, most: p.rate });
      }
      return out.filter((p) => (p.rate - 1) * (p.to - p.from) > GAINED);
    },
  };
}
