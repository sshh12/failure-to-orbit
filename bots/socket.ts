/**
 * A headless player on a server that runs, behind the page's own link to the universe (`createUniverseLink`): the account,
 * the session, a lost connection, a server that was restarted or replaced are met as a page meets them. A page that is
 * older than the server loads itself anew; this link does the same with the server's definitions and ground, and says so
 * when its program is too old.
 */
import { webcrypto } from 'node:crypto';
import { createUniverseLink, type UniverseLink } from '@/app/universeLink';
import { DeviceIdentity } from '@/client/identity';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FlightSession } from '@/core/contracts/session';
import { hashLibrary } from '@/core/defs/hash';
import { connectWebSocket, RealScheduler } from '@/net';
import { fileIdentity } from './identity';
import { Clock, type AtTheControls, type Page, type PlayerLink } from './player';
import type { GameServer } from './world';

const FRAME_MS = 16;
/** A process that was held up shows the players no more than this of it in one frame, s. */
const LONGEST_FRAME = 0.1;
const LOOK_MS = 50;

export const wallClock = (): Clock & { stop(): void } => {
  const clock = new Clock(() => performance.now() / 1000);
  const timer = setInterval(() => clock.look(), LOOK_MS);
  return Object.assign(clock, { stop: () => clearInterval(timer) });
};

export interface SocketPlayerOptions {
  server: GameServer;
  keyFile: string;
  /** The callsign to ask for when the key has no account yet; `attempt` counts the names that were refused. */
  callsign(attempt: number): string;
  /** The player sits in no ship: no ground is loaded, and nothing is simulated. */
  byGoals?: boolean;
  /** What a page would write to its console. */
  report(message: string): void;
}

/** `isNew`: the account was made now: the first of this key, or because the server does not know the one it had (its universe was wiped). */
export async function connectPlayer(o: SocketPlayerOptions): Promise<PlayerLink & { readonly isNew: 'first' | 'unknown' | null }> {
  const link = new SocketLink(o);
  await link.open();
  return link;
}

const NAMES_TRIED = 5;
const ANSWER_MS = 120_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class SocketLink implements PlayerLink {
  stuck: string | null = null;
  isNew: 'first' | 'unknown' | null = null;
  private inner!: UniverseLink;
  private device!: DeviceIdentity;
  private library!: DefLibrary;
  private by: AtTheControls | null = null;
  private vessel: { vesselId: string; name: string } | null = null;
  private drawn: FlightSession | null = null;
  private readonly tab = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private last = performance.now();
  private failed = false;
  private loading = false;
  private closed = false;
  /** Counts the links: one that is made while the page is closed, or opened anew, comes too late. */
  private turn = 0;

  constructor(private readonly o: SocketPlayerOptions) {}

  async open(): Promise<void> {
    await this.join();
    const { stores, identity } = this.inner;
    const known = this.device.accountId !== null;
    if (known) {
      for (const end = performance.now() + ANSWER_MS; !['online', 'queued'].includes(stores.link.get().state); await sleep(50)) {
        if (performance.now() > end) throw new Error(`no session within ${ANSWER_MS / 1000} s: ${stores.link.get().reason ?? stores.link.get().state}`);
      }
    }
    if (identity.callsign() === null) {
      this.isNew = known ? 'unknown' : 'first';
      for (let attempt = 0; ; attempt++) {
        try {
          await identity.create(this.o.callsign(attempt));
          break;
        } catch (e) {
          if (attempt + 1 >= NAMES_TRIED) throw new Error(`no account: ${(e as Error).message}`, { cause: e });
        }
      }
    }
    this.timer = setInterval(() => this.frame(), FRAME_MS);
  }

  /** False: the page was closed meanwhile. Nothing is left of a link that did not come about. */
  private async join(): Promise<boolean> {
    const { server } = this.o;
    const turn = ++this.turn;
    const ground = this.o.byGoals ? null : await server.ground();
    const defs = ground?.defs ?? (await server.definitions());
    if (turn !== this.turn) return false;
    this.library = defs;
    let opened!: () => void;
    let refused!: (e: unknown) => void;
    const known = new Promise<void>((resolve, reject) => ([opened, refused] = [resolve, reject]));
    const inner = (this.inner = createUniverseLink({
      defs: { hash: hashLibrary(defs), rules: defs.rules ?? {} },
      platform: {
        fetch: server.fetch,
        endpointsUrl: server.endpointsUrl,
        openSocket: connectWebSocket,
        scheduler: new RealScheduler(),
        random: Math.random,
        openIdentity: async (api) => {
          try {
            this.device = await DeviceIdentity.open({ storage: fileIdentity(this.o.keyFile), api, subtle: webcrypto.subtle as SubtleCrypto });
            opened();
            return this.device;
          } catch (e) {
            refused(e);
            throw e;
          }
        },
        tab: { getItem: (k) => this.tab.get(k) ?? null, setItem: (k, v) => void this.tab.set(k, v) },
        reload: () => void this.reload(),
      },
      reportError: (m) => this.o.report(m),
      onFlightEnd: (end) => {
        this.o.report(`the flight of ${end.craftName ?? 'the ship'} ended (${end.cause}): ${end.reason ?? 'no reason given'}`);
        this.vessel = null;
        this.drawn = null;
      },
    }));
    try {
      if (ground) await inner.flightReady({ defs, terrain: ground.terrain, ground: { sets: ground.sets, bakeOf: async (set) => (await ground.tiles.manifest(set)).contentHash } });
      if (turn === this.turn && this.vessel) inner.fly(this.vessel);
      await known;
    } catch (e) {
      inner.dispose();
      throw e;
    }
    if (turn === this.turn) return true;
    inner.dispose();
    return false;
  }

  /** The server has other definitions or other ground than this process: they are read again. (Its program is not: the link says when that is too old.) */
  private async reload(): Promise<void> {
    this.o.report('the server is another one than before: its definitions and its ground are read again');
    const { vessel } = this;
    this.loading = true;
    this.drawn = null;
    this.inner.dispose();
    try {
      if (!(await this.join())) return;
      this.loading = false;
      // (A new link knows of no seat: it is asked for as soon as the server has the player back.)
      if (vessel) await this.resume(vessel);
    } catch (e) {
      if (!this.closed) this.stuck = `cannot go on after the server changed: ${(e as Error).message}`;
    } finally {
      this.loading = false;
    }
  }

  private async resume(vessel: { vesselId: string; name: string }): Promise<void> {
    const { inner } = this;
    for (let tries = 0; tries < 600 && this.inner === inner; tries++) {
      if (this.online) {
        const r = await inner.universe.attach(vessel.vesselId);
        if (r.ok) inner.fly(vessel);
        else this.vessel = null;
        return;
      }
      await sleep(100);
    }
  }

  get accountId(): string {
    return this.device.accountId ?? '';
  }
  get callsign(): string {
    return this.device.callsign() ?? '?';
  }
  get defs(): DefLibrary {
    return this.library;
  }
  get online(): boolean {
    return !this.closed && (this.o.byGoals === true || this.inner.session !== null) && this.inner.stores.link.get().state === 'online' && this.device.accountId !== null;
  }
  get stores() {
    return this.inner.stores;
  }
  get universe() {
    return this.inner.universe;
  }
  get page(): Page {
    const { orders } = this.inner;
    return { orders, close: () => this.closePage(), open: () => this.openPage() };
  }
  get session(): FlightSession | null {
    return this.drawn;
  }

  drive(by: AtTheControls): void {
    this.by = by;
  }

  sits(vessel: { vesselId: string; name: string } | null): void {
    this.vessel = vessel;
    this.drawn = null;
    this.inner.fly(vessel);
    if (vessel === null) this.inner.shown(null);
  }

  private closePage(): void {
    this.turn++;
    if (this.closed) return;
    this.closed = true;
    this.drawn = null;
    this.inner.dispose();
  }

  private async openPage(): Promise<void> {
    if (!this.closed) return;
    this.stuck = null;
    if (await this.join()) this.closed = false;
  }

  private frame(): void {
    const now = performance.now();
    const dt = Math.min(LONGEST_FRAME, (now - this.last) / 1000);
    this.last = now;
    if (this.failed || this.loading || this.closed) return;
    const { state, reason } = this.inner.stores.link.get();
    if (state === 'incompatible') this.stuck ??= `${reason ?? 'The server runs another version'} (this checkout's program is not the server's: run the commit the server was built from, with the same --run)`;
    if (!this.vessel) return;
    try {
      const { inner } = this;
      if (this.drawn === null || inner.session !== this.drawn) {
        inner.advance(dt);
        const s = inner.seatedIn(this.vessel.vesselId);
        if (s !== null) {
          this.drawn = s;
          inner.shown(s);
        }
      }
      const s = this.drawn;
      if (s === null || s.terrainPending?.()) return;
      s.advance(dt, () => {
        const c = this.by?.control(s.peek(), s.commands);
        if (c) s.setControls(c);
      });
      const seen = s.snapshot();
      this.by?.frame(seen);
      // (Two ships that docked are one with another name, and that one is the seat to come back to.)
      const id = seen.activeVesselId;
      if (inner.session === s && inner.session.seated && id && id !== this.vessel.vesselId) {
        this.vessel = { ...this.vessel, vesselId: id };
        inner.fly(this.vessel);
      }
    } catch (e) {
      this.failed = true;
      this.stuck = `a frame threw: ${(e as Error).stack ?? String(e)}`;
    }
  }

  async close(forGood: boolean): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (forGood) {
      const r = await this.device.deleteAccount();
      if (!r.ok) throw new Error(`the account of ${this.callsign} is still there: ${r.reason}`);
    }
    if (!this.closed) this.closePage();
  }
}
