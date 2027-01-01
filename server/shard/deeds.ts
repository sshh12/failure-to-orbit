/**
 * WHAT IS DONE IN THE UNIVERSE THAT ITS OPERATOR MAY BE ASKED ABOUT LATER: who came home and who could not, what was towed off a pad,
 * what the range destroyed, what changed hands, which of the world's things are out. Each is a line of the log, and is said to the
 * process, which counts them and outlives this isolate (server/ledger.ts).
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Effect } from '@/universe/records';
import type { Universe } from '@/universe/universe';

/** How often it is looked which of the world's things are out, ms of up-time. */
const THINGS_EVERY_MS = 5000;
const DEGREES = 180 / Math.PI;

export class Deeds {
  private readonly out = new Map<string, string>();
  private lookedUp = -Infinity;

  constructor(
    private readonly u: Universe,
    private readonly say: (event: string, fields: Record<string, unknown>) => void,
  ) {
    for (const [place, name] of this.away()) this.out.set(place, name);
  }

  heard(e: Effect): void {
    switch (e.kind) {
      case 'home':
        // (The same word moves what waited behind for somebody on to the present: nobody came home there.)
        if (e.from > e.to) this.say('home', { vessels: e.vesselIds, people: e.personIds.length, aheadS: Math.round((e.from - e.to) / TICKS_PER_SECOND) });
        return;
      case 'towed': {
        const place = ({ latitude, longitude }: typeof e.from): [number, number] => [latitude * DEGREES, longitude * DEGREES];
        this.say('tow', { vessel: e.vesselId, from: place(e.from), to: place(e.to) });
        return;
      }
      case 'notice':
        if (e.notice === 'range') this.say('range-warning', { to: e.accountIds, vessels: e.vesselIds, text: e.text });
        return;
      case 'log':
        if (e.what === 'rangeSafety') this.say('range-destroyed', { what: e.detail });
        return;
      default:
    }
  }

  /** Once a pass. */
  look(upMs: number): void {
    if (upMs - this.lookedUp < THINGS_EVERY_MS) return;
    this.lookedUp = upMs;
    const now = new Map(this.away());
    for (const [place, name] of now) if (!this.out.has(place)) this.say('roster-out', { thing: name });
    for (const [place, name] of this.out) if (!now.has(place)) this.say('roster-home', { thing: name });
    this.out.clear();
    for (const [place, name] of now) this.out.set(place, name);
  }

  /** The world's things that are not where its data has them. */
  private away(): [place: string, name: string][] {
    return [...this.u.slots].flatMap(([place, s]) => (s.state === 'home' ? [] : [[place, `${s.entry}#${s.n}`]]));
  }
}
