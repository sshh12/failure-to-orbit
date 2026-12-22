/**
 * THE LOBBY'S NEWS: what everybody is told of the others - somebody came online, launched, reached orbit, landed,
 * docked, was lost. Read off the pilot list once a second, so it says what is seen in the list and nothing else.
 * Every kind is said once per ship (and body), and no pilot fills the feed: at most `PER_MINUTE` lines each.
 */
import type { FeedEvent } from '@/core/contracts/net';
import type { RemovalReason } from '@/core/contracts/universe';
import type { PilotFacts } from './pilotList';

/** Somebody who comes back sooner than this was only away for a moment, ms. */
const AWAY_MS = 10 * 60_000;
const PER_MINUTE = 4;
/** The most lines of one look: a server full of launches is read by nobody. */
const PER_LOOK = 6;

export interface NewsLine {
  kind: FeedEvent['kind'];
  text: string;
  vesselIds: string[];
  callsigns: string[];
}

interface Known {
  facts: PilotFacts | null;
  seenUp: number;
  /** What was said of the pilot: up-times of the last minute, and the once-only things of the ship they fly. */
  saidUp: number[];
  ship: string | null;
  told: Set<string>;
}

export class LobbyNews {
  private readonly known = new Map<string, Known>();
  private looked = false;
  private lost: { accountId: string; facts: PilotFacts }[] = [];

  /** `bodyName`: a body as the player reads it. */
  constructor(private readonly bodyName: (bodyId: string) => string) {}

  /** A vessel is gone from the universe. Said at the next look, if somebody flew it. */
  removed(vesselId: string, reason: RemovalReason): void {
    if (reason !== 'destroyed') return;
    for (const [accountId, k] of this.known) if (k.facts?.vesselId === vesselId) this.lost.push({ accountId, facts: k.facts });
  }

  look(all: readonly PilotFacts[], up: number): NewsLine[] {
    const out: NewsLine[] = [];
    const say = (accountId: string, kind: NewsLine['kind'], text: string, facts: PilotFacts): void => {
      const k = this.known.get(accountId)!;
      k.saidUp = k.saidUp.filter((t) => up - t < 60_000);
      // (A loss is always told: it ends the story the other lines began.)
      if (kind !== 'removed' && (k.saidUp.length >= PER_MINUTE || out.length >= PER_LOOK)) return;
      k.saidUp.push(up);
      out.push({ kind, text: `${facts.callsign} ${text}`, vesselIds: facts.vesselId === null ? [] : [facts.vesselId], callsigns: [facts.callsign] });
    };
    for (const { accountId, facts } of this.lost.splice(0)) say(accountId, 'removed', `lost ${facts.shipName}`, facts);
    const joined = new Set<string>();
    for (const f of all) {
      let k = this.known.get(f.accountId);
      const back = !k || up - k.seenUp > AWAY_MS;
      if (!k) this.known.set(f.accountId, (k = { facts: null, seenUp: up, saidUp: [], ship: null, told: new Set() }));
      const was = k.facts;
      k.facts = f;
      k.seenUp = up;
      // (The first look of a server that has just started finds everybody where they were: that is no news.)
      if (!this.looked) continue;
      if (back) say(f.accountId, 'online', 'came online', f);
      if (f.vesselId === null) continue;
      if (k.ship !== f.vesselId) {
        k.ship = f.vesselId;
        // (A dock makes one vessel of two: the pilot flies on, and what was said of the ship stays said.)
        if (f.dockedTo.length <= (was?.dockedTo.length ?? 0)) k.told.clear();
      }
      if (was === null || was.vesselId === null) continue;
      const once = (key: string, kind: NewsLine['kind'], text: string): void => {
        if (k.told.has(key)) return;
        k.told.add(key);
        say(f.accountId, kind, text, f);
      };
      if (f.dockedTo.length > was.dockedTo.length) {
        // (Told once for the two pilots of one dock.)
        if (!joined.has(f.vesselId)) say(f.accountId, 'docked', `docked with ${f.dockedTo.find((x) => !was.dockedTo.includes(x)) ?? f.dockedTo[0]}`, f);
        joined.add(f.vesselId);
      }
      if (was.vesselId !== f.vesselId || was.place === f.place) continue;
      if (was.place === 'pad' && f.place !== 'landed') once('launch', 'launch', `launched ${f.shipName}`);
      if (f.place === 'orbit' && was.place !== 'landed') once(`orbit ${f.bodyId}`, 'orbit', `reached ${this.bodyName(f.bodyId!)} orbit`);
      if (f.place === 'landed' && was.place !== 'pad') once(`landed ${f.bodyId}`, 'landing', `landed on ${this.bodyName(f.bodyId!)}`);
    }
    this.looked = true;
    for (const [accountId, k] of this.known) {
      if (up - k.seenUp > AWAY_MS) this.known.delete(accountId);
      else if (k.seenUp !== up) k.facts = null;
    }
    return out;
  }
}
