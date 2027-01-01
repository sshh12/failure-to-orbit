/**
 * A PLAYER WITHOUT A PAGE: an account, the session a page flies with, and a hand at the controls. It does what a player can
 * do and knows what a player is told. What carries it is a `PlayerLink`: a socket to a server that runs (./socket.ts), or
 * a session on a virtual clock in a test. The missions do not see which.
 */
import type { FlightSession, ClientStores, SeatResult, SpawnRequest, UniverseCommands } from '@/core/contracts/session';
import type { ControlInputs, PlayerCommands } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Orders } from '@/client/link';
import type { GoalRecord } from '@/core/contracts/plan';
import type { ShipRecord } from '@/core/contracts/net';
import type { SimEvent, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { GoalMessage } from '@/core/contracts/wire';
import { own, still, type Hand } from './pilots';

/** What the link asks of its player: the levers of every control tick, and a look at every frame. */
export interface AtTheControls {
  control(s: SimSnapshot, commands: PlayerCommands): ControlInputs | null;
  frame(s: SimSnapshot): void;
}

/** The page a player gives orders from. Closed, the player's session is over, and what was ordered goes on without. */
export interface Page {
  readonly orders: Orders;
  close(): void;
  open(): Promise<void>;
}

export interface PlayerLink {
  readonly accountId: string;
  readonly callsign: string;
  readonly defs: DefLibrary;
  readonly stores: Pick<ClientStores, 'link' | 'ships' | 'assembly' | 'feed'>;
  readonly universe: Pick<UniverseCommands, 'spawn' | 'attach' | 'detach' | 'abandon'>;
  /** The session of the ship it sits in; null while it sits in none, or its ship is on the way. */
  readonly session: FlightSession | null;
  /** The server has the player: its session stands, and it can be asked for a seat. */
  readonly online: boolean;
  /** Why this player will not go on without help; null while all is well, or will be. */
  readonly stuck: string | null;
  /** The player sits in this vessel from now on, and takes the seat again whenever the link was lost; null: in none. */
  sits(vessel: { vesselId: string; name: string } | null): void;
  drive(by: AtTheControls): void;
  /** What a player can have done without them; absent: this link carries only who flies. */
  readonly page?: Page;
  /** The connection ends. `forGood`: the account too. */
  close(forGood: boolean): Promise<void>;
}

/** Waits of the players, by the clock their frames run on. Whoever moves that clock calls `look`. */
export class Clock {
  private readonly waits = new Set<{ what: () => string; test: () => boolean; until: number; done: () => void; fail: (e: unknown) => void }>();

  /** `now`: seconds. */
  constructor(readonly now: () => number) {}

  /** Until `test` holds; rejects with `what` after `timeoutS`, or with what the test throws. */
  until(what: string | (() => string), test: () => boolean, timeoutS: number): Promise<void> {
    return new Promise((done, fail) => {
      this.waits.add({ what: typeof what === 'string' ? () => what : what, test, until: this.now() + timeoutS, done, fail });
    });
  }

  pause(seconds: number): Promise<void> {
    const end = this.now() + seconds;
    return this.until('a pause', () => this.now() >= end, seconds + 60);
  }

  look(): void {
    const now = this.now();
    for (const w of [...this.waits]) {
      try {
        if (w.test()) {
          this.waits.delete(w);
          w.done();
        } else if (now >= w.until) throw new Error(`${w.what()}: not in time`);
      } catch (e) {
        this.waits.delete(w);
        w.fail(e);
      }
    }
  }
}

/** How long a seat, a pad that has to be waited for, and a link that was lost may take, s. */
const SEAT_S = 60;
const PAD_S = 900;
const BACK_S = 600;

export class Player implements AtTheControls {
  /** What flies the ship. */
  hand: Hand = still;
  /** Everything that happened as the player was shown it, but for the puffs of the thrusters. */
  readonly events: SimEvent[] = [];
  /** The newest picture; null before the first. */
  seen: SimSnapshot | null = null;

  constructor(
    readonly link: PlayerLink,
    readonly clock: Clock,
  ) {
    link.drive(this);
  }

  get callsign(): string {
    return this.link.callsign;
  }
  get defs(): DefLibrary {
    return this.link.defs;
  }
  get online(): boolean {
    return this.link.online;
  }
  /** The ship the player sits in, as it is shown now. */
  get ship(): VesselSnapshot | undefined {
    const s = this.link.session;
    return s && this.seen ? own(s.peek()) : undefined;
  }
  /** The player's ships as the server states them. */
  get fleet(): readonly ShipRecord[] {
    return this.link.stores.ships.get();
  }
  /** What the player has the server do, in the order it was asked for. */
  get goals(): readonly GoalRecord[] {
    return this.page.orders.goals.get();
  }
  get page(): Page {
    const { page } = this.link;
    if (!page) throw new Error(`${this.callsign} can give no orders`);
    return page;
  }
  shipOf(craftId: string): ShipRecord | undefined {
    return this.fleet.find((s) => s.craftId === craftId);
  }

  control(s: SimSnapshot, commands: PlayerCommands): ControlInputs | null {
    return this.hand(s, commands);
  }
  frame(s: SimSnapshot): void {
    this.seen = s;
    for (const e of s.events) if (e.type !== 'rcsPulse') this.events.push(e);
  }

  /** Until it is so; the wait ends at once when this player is stuck, and says how the player stands when it was in vain. */
  until(what: string, test: () => boolean, timeoutS: number): Promise<void> {
    return this.clock.until(
      () => `${this.callsign}: ${what} (${JSON.stringify(this.stands())})`,
      () => {
        if (this.link.stuck !== null) throw new Error(`${this.callsign}: ${this.link.stuck}`);
        return test();
      },
      timeoutS,
    );
  }

  arrived(): Promise<void> {
    return this.until('online', () => this.online, BACK_S);
  }

  /** The server's first word: true once the player is in, false when there is no room for it now (the link's `reason` says why). */
  async admitted(): Promise<boolean> {
    await this.until('let in', () => this.online || this.link.stores.link.get().state === 'queued', BACK_S);
    return this.online;
  }

  /** A goal is given, or changed; rejects with the server's reason. */
  async order(ask: GoalMessage['ask']): Promise<void> {
    const r = await this.page.orders.goal(ask);
    if (!r.ok) throw new Error(`${this.callsign}: ${r.reason}`);
  }

  /** A new ship on a pad, with the player in it. Returns its craft id. */
  async launch(request: SpawnRequest): Promise<string> {
    const r = await this.seat(() => this.link.universe.spawn(request), request.name, PAD_S);
    await this.until('the new ship among the own', () => this.fleet.some((s) => s.vesselId === r.vesselId), SEAT_S);
    return this.fleet.find((s) => s.vesselId === r.vesselId)!.craftId;
  }

  /** Into the ship that holds the craft, unless the player sits there. */
  async board(craftId: string): Promise<void> {
    if (this.ship?.crafts.some((c) => c.id === craftId)) return;
    const ship = this.shipOf(craftId);
    if (!ship) throw new Error(`${this.callsign} has no ship ${craftId}`);
    await this.seat(() => this.link.universe.attach(ship.vesselId), ship.name, SEAT_S);
  }

  private async seat(ask: () => Promise<SeatResult>, name: string, timeoutS: number): Promise<{ vesselId: string }> {
    await this.arrived();
    this.seen = null;
    this.hand = still;
    let answer: SeatResult | null = null;
    let failed: unknown = null;
    ask().then(
      (r) => (answer = r),
      (e: unknown) => (failed = e ?? 'no answer'),
    );
    await this.until('the answer to a seat', () => answer !== null || failed !== null, timeoutS);
    if (failed !== null) throw failed as Error;
    const r = answer as unknown as SeatResult;
    if (!r.ok) throw new Error(`${this.callsign}: ${r.reason}`);
    this.link.sits({ vesselId: r.vesselId, name });
    await this.until('in the seat', () => this.ship?.id === r.vesselId, SEAT_S);
    return r;
  }

  async leaveSeat(): Promise<void> {
    this.hand = still;
    this.link.sits(null);
    const r = await this.link.universe.detach();
    if (!r.ok) throw new Error(`${this.callsign}: ${r.reason}`);
  }

  /** Out of the seat, and every ship of the player is gone. One that is docked to another's goes with the last owner who scraps his part. */
  async scrapShips(): Promise<void> {
    // (Whose ship is gone has no seat to leave.)
    await this.leaveSeat().catch(() => undefined);
    for (const ship of [...this.fleet]) {
      const r = await this.link.universe.abandon(ship.craftId);
      if (!r.ok) throw new Error(`${this.callsign} cannot scrap ${ship.name}: ${r.reason}`);
    }
    await this.until('told that no ship is left', () => this.fleet.length === 0, SEAT_S);
  }

  told(type: SimEvent['type']): number {
    return this.events.filter((e) => e.type === type).length;
  }

  /** How the player stands: for a wait that ran out. */
  stands(): Record<string, unknown> {
    const r = this.seen?.readouts;
    return {
      link: this.link.stores.link.get().state,
      ship: this.ship?.id ?? null,
      helm: this.ship?.helm.callsign ?? null,
      groundAwaited: this.link.session?.terrainPending?.() != null,
      flies: r ? { altitudeKm: Math.round(r.altitudeAsl / 1000), periapsisKm: Math.round(r.periapsisAltitudeAsl / 1000), stage: this.seen!.staging.nextStage } : null,
      target: r?.target ? { range: Math.round(r.target.range), relSpeed: r.target.relSpeed } : null,
      refused: this.events.flatMap((e) => (e.type === 'commandResult' && !e.ok ? [e.reason] : [])).slice(-3),
      heard: this.events.map((e) => e.type).slice(-6),
    };
  }

  /** The player goes, its ships and its account with it, unless it is told to leave things standing. */
  async retire(leaveStanding: boolean): Promise<void> {
    this.hand = still;
    if (!leaveStanding) {
      await this.arrived();
      await this.scrapShips();
    }
    await this.link.close(!leaveStanding);
  }
}
