/**
 * The ONE OWNER of a launch request, and the VISIBLE LAUNCH QUEUE (user decision of 2026-11-13;
 * session.ts `LaunchQueueEntry`; lead decision 2 of the fix round).
 *
 * `UniverseCommands.spawn` is one promise that resolves once. While the request waits for a pad of its class,
 * the promise is pending and `ClientStores.launchQueue` holds the entry: the player's place (1 = next) and an
 * estimate of the wait that can grow as well as shrink. A session has at most one spawn in flight, and this
 * flow is where the menu holds it: one flow per session for the whole life of the shell, never swapped under a
 * waiting request.
 *
 *   spawn(request)     ask for a launch. While another request is pending the answer is a refusal that says so:
 *                      the old request's answer is never handed to a new one.
 *   cancel()           withdraw the pending request, QUEUED OR NOT YET ANSWERED (`cancelSpawn` of the session
 *                      cancels any pending request: lead decision 2; request shell-menu-6 asks for the contract's
 *                      words). Never throws: a command that fails says why.
 *   replace(request)   another offer while one is pending: cancel, wait for the old answer, then spawn. A seat
 *                      that lands during the cancel STANDS and the new request is not sent. BOUNDED: a cancel the
 *                      universe does not take, with the old request still waiting, is answered with that refusal
 *                      at once; the old request stays as it was and the new one is never sent later by itself.
 *   acknowledge()      back to idle after a seat was taken or a refusal was read.
 *
 * A flow that finds an entry in the store it did not ask for ADOPTS it (a shell created over a session whose
 * request already waits): the place is shown and can be left; its end is read from the store.
 *
 * The link decides how much the entry is worth: while it is anything but online the store keeps the last entry
 * and the flow marks it STALE with the link's state (the place may have moved); a resumed session keeps its
 * place. A session lost past the grace, or taken over by another tab, has lost it: the spawn resolves refused
 * and the cause says 'lost'. A promise that REJECTS (a transport error) ends the request as 'failed' with its
 * message: the flow is never left waiting for an answer that cannot come. A LocalSession (Practice) never
 * queues: its store stays null.
 */
import type { CommandResult } from '@/core/contracts/controls';
import type { LinkState } from '@/core/contracts/net';
import type { ClientStores, LaunchQueueEntry, SeatResult, SpawnRequest, UniverseCommands } from '@/core/contracts/session';

/**
 * Why a request ended without a seat: 'left' (the player withdrew it), 'lost' (the session lost its place: taken
 * over by another tab, or lost past the reconnect grace), 'refused' (the directory refused it), 'failed' (the
 * request itself failed: its promise rejected), 'ended' (an adopted entry left the store with no answer to read).
 */
export type RefusalCause = 'left' | 'lost' | 'refused' | 'failed' | 'ended';

export type SpawnPhase =
  | { kind: 'idle' }
  /** The request is out and no answer or queue entry has come back yet. */
  | { kind: 'requesting'; request: SpawnRequest }
  /**
   * The request waits in the launch queue of its class. `stale` while the link is not online (`staleBy` says
   * which state: the place is the last one known); `adopted` when this flow found the entry in the store.
   */
  | { kind: 'queued'; request: SpawnRequest; entry: LaunchQueueEntry; stale: boolean; staleBy: LinkState['state'] | null; adopted: boolean }
  /** Seated: the pad is the player's and the seat leads to it. */
  | { kind: 'seated'; request: SpawnRequest; vesselId: string; clockId: string | null }
  | { kind: 'refused'; request: SpawnRequest; reason: string; cause: RefusalCause; alternative: Extract<SeatResult, { ok: false }>['alternative'] };

/**
 * True while a queued request has a pad of its own and only the ground under it is being made ready: the directory then
 * states the first place, no wait and no reason. Nobody is waited for, so the flight to the pad goes on.
 */
export const padIsBooked = (e: LaunchQueueEntry): boolean => e.position === 1 && e.etaSeconds <= 0 && !e.reason;

export interface SpawnFlow {
  phase(): SpawnPhase;
  /** The request that is pending (out or queued), or null. */
  pending(): SpawnRequest | null;
  spawn(request: SpawnRequest): Promise<SeatResult>;
  cancel(): Promise<CommandResult>;
  /** `sent` is called once, when the NEW request is out (never when the old one stood, or could not be withdrawn). */
  replace(request: SpawnRequest, sent?: () => void): Promise<SeatResult>;
  acknowledge(): void;
  subscribe(listener: (phase: SpawnPhase) => void): () => void;
  dispose(): void;
}

/** True when two requests ask for the same launch (craft, pad and slot; the craft's name is free to differ). */
export function sameRequest(a: SpawnRequest, b: SpawnRequest): boolean {
  if (a.vehicleId !== b.vehicleId || a.site !== b.site || a.pad !== b.pad || a.slot.kind !== b.slot.kind) return false;
  if (a.slot.kind === 'cohort' && b.slot.kind === 'cohort') return a.slot.tick === b.slot.tick;
  if (a.slot.kind === 'clock' && b.slot.kind === 'clock') return a.slot.clockId === b.slot.clockId;
  return true;
}

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createSpawnFlow(universe: UniverseCommands, stores: Pick<ClientStores, 'launchQueue' | 'link'>): SpawnFlow {
  let phase: SpawnPhase = { kind: 'idle' };
  let pending: Promise<SeatResult> | null = null;
  /** True once `cancelSpawn` has answered ok for the pending request: its refusal is the player's own leaving. */
  let left = false;
  /** The cancel that is on its way, or null: a refusal that arrives meanwhile waits for its answer to be named. */
  let cancelling: Promise<CommandResult> | null = null;
  /** True while `replace` withdraws the old request: its refusal is not a phase of its own. */
  let replacing = false;
  /** The worst link state seen while the request was out: what explains a refusal the player did not ask for. */
  let lostBy: 'takenOver' | 'offline' | 'reconnecting' | null = null;
  const listeners = new Set<(p: SpawnPhase) => void>();
  const set = (p: SpawnPhase): void => {
    phase = p;
    for (const l of [...listeners]) l(p);
  };
  const isPending = (): boolean => phase.kind === 'requesting' || phase.kind === 'queued';

  const fromStores = (): void => {
    const entry = stores.launchQueue.get();
    const link = stores.link.get().state;
    if (isPending()) {
      if (link === 'takenOver') lostBy = 'takenOver';
      else if (link === 'offline' && lostBy !== 'takenOver') lostBy = 'offline';
      else if (link === 'reconnecting' && lostBy === null) lostBy = 'reconnecting';
      else if (link === 'online' || link === 'local') lostBy = null;
    }
    const stale = link !== 'online' && link !== 'local';
    const staleBy = stale ? link : null;
    if (phase.kind === 'idle') {
      // An entry this flow did not ask for: the session's request waits already. Adopt it.
      if (entry) set({ kind: 'queued', request: entry.request, entry, stale, staleBy, adopted: true });
      return;
    }
    if (phase.kind === 'requesting') {
      if (entry) set({ kind: 'queued', request: phase.request, entry, stale, staleBy, adopted: false });
      return;
    }
    if (phase.kind !== 'queued') return;
    if (entry) {
      if (entry !== phase.entry || stale !== phase.stale || staleBy !== phase.staleBy) set({ ...phase, entry, stale, staleBy });
      return;
    }
    // The entry is gone. With the link down the store may only lag: keep the last place, marked stale.
    if (stale) {
      if (!phase.stale || staleBy !== phase.staleBy) set({ ...phase, stale, staleBy });
      return;
    }
    if (phase.adopted) {
      // No promise to read the end from: the player's own leaving is known (a cancel that answered ok, or one
      // still on its way, whose answer decides), anything else is only "ended".
      const request = phase.request;
      const end = (byPlayer: boolean): void => {
        if (phase.kind !== 'queued' || phase.request !== request) return;
        refuse(request, byPlayer ? 'You left the launch queue.' : 'That launch request has ended.', null, byPlayer ? 'left' : 'ended');
      };
      if (cancelling) void cancelling.then((c) => end(c.ok));
      else end(left);
      return;
    }
    // Our own request left the queue: its promise is about to answer (seated or refused).
    set({ kind: 'requesting', request: phase.request });
  };

  /** End the request without a seat. `cause` null = read it from the link (lost) or call it refused. */
  const refuse = (request: SpawnRequest, reason: string, alternative: Extract<SeatResult, { ok: false }>['alternative'], given: RefusalCause | null): void => {
    const link = stores.link.get().state;
    const cause: RefusalCause = given ?? (link === 'takenOver' || lostBy === 'takenOver' ? 'lost' : link === 'offline' || lostBy === 'offline' || (lostBy === 'reconnecting' && link !== 'online') ? 'lost' : 'refused');
    left = false;
    lostBy = null;
    if (replacing && cause === 'left') {
      // The old request of a `replace`: the new one follows at once, so this is no "you left" of its own.
      phase = { kind: 'idle' };
      return;
    }
    set({ kind: 'refused', request, reason, cause, alternative });
  };
  const offQueue = stores.launchQueue.subscribe(fromStores);
  const offLink = stores.link.subscribe(fromStores);
  fromStores();

  const settle = (request: SpawnRequest, result: SeatResult): SeatResult => {
    pending = null;
    if (result.ok) {
      left = false;
      set({ kind: 'seated', request, vesselId: result.vesselId, clockId: result.clockId });
      return result;
    }
    // A refusal that arrives while a cancel is on its way is the player's own leaving only if that cancel is
    // taken: its answer decides the cause (a cancel the universe did not take leaves the refusal its own cause).
    if (left) refuse(request, result.reason, result.alternative, 'left');
    else if (cancelling) void cancelling.then((c) => refuse(request, result.reason, result.alternative, c.ok ? 'left' : null));
    else refuse(request, result.reason, result.alternative, null);
    return result;
  };

  const spawn = (request: SpawnRequest): Promise<SeatResult> => {
    if (isPending()) {
      const waiting = (phase as Extract<SpawnPhase, { kind: 'requesting' | 'queued' }>).request;
      if (pending && sameRequest(waiting, request)) return pending;
      return Promise.resolve({ ok: false, reason: 'Another launch request of this session is still waiting. Leave it first.', alternative: null });
    }
    left = false;
    lostBy = null;
    set({ kind: 'requesting', request });
    let asked: Promise<SeatResult>;
    try {
      asked = universe.spawn(request);
    } catch (e) {
      asked = Promise.reject(e);
    }
    const p = asked.then(
      (result) => settle(request, result),
      (e: unknown): SeatResult => {
        // A request that failed is over: say why and be ready for the next (never a flow stuck on 'requesting').
        pending = null;
        left = false;
        lostBy = null;
        const result: SeatResult = { ok: false, reason: `The launch request failed: ${words(e)}`, alternative: null };
        set({ kind: 'refused', request, reason: result.reason, cause: 'failed', alternative: null });
        return result;
      },
    );
    pending = p;
    // The entry may be in the store already (a spawn answered synchronously with a place).
    if (phase.kind === 'requesting') fromStores();
    return p;
  };

  const cancel = async (): Promise<CommandResult> => {
    if (!isPending()) return { ok: false, reason: 'No launch request is waiting.' };
    // `cancelling` stands BEFORE the command is sent: a universe may end the request inside the call itself.
    let answer: (r: CommandResult) => void = () => undefined;
    const asked = new Promise<CommandResult>((resolve) => (answer = resolve));
    cancelling = asked;
    try {
      universe.cancelSpawn().then(answer, (e: unknown) => answer({ ok: false, reason: `The request could not be withdrawn: ${words(e)}` }));
    } catch (e) {
      answer({ ok: false, reason: `The request could not be withdrawn: ${words(e)}` });
    }
    const result = await asked;
    if (cancelling === asked) cancelling = null;
    // Taken, and the request still stands (its end has not arrived yet): that end is the player's own leaving.
    if (result.ok && isPending()) {
      left = true;
      // An adopted entry has no promise: the store's null ends it (it may be null already).
      if (!pending && phase.kind === 'queued' && phase.adopted) fromStores();
    }
    return result;
  };

  return {
    phase: () => phase,
    pending: () => (phase.kind === 'requesting' || phase.kind === 'queued' ? phase.request : null),
    spawn,
    cancel,
    async replace(request, sent) {
      if (isPending()) {
        const old = pending;
        replacing = true;
        try {
          const withdrawn = await cancel();
          // Not taken, and the old request still waits: that refusal, AT ONCE. The old request is as it was and
          // nothing new is asked for, now or when the old one ends (review 2, N3: waiting here for the old answer
          // had no bound, and the new request then went out by itself, long after the player had asked).
          if (!withdrawn.ok && isPending()) return { ok: false, reason: withdrawn.reason ?? 'The waiting request could not be withdrawn.', alternative: null };
          if (old) {
            const answer = await old;
            // The seat landed while the request was being withdrawn: it stands, and nothing new is asked for.
            if (answer.ok) return answer;
          }
          if (isPending()) return { ok: false, reason: withdrawn.ok ? 'The waiting request has not ended yet.' : (withdrawn.reason ?? 'The waiting request could not be withdrawn.'), alternative: null };
        } finally {
          replacing = false;
        }
      }
      if (phase.kind !== 'idle') phase = { kind: 'idle' };
      const asked = spawn(request);
      // The new request is out: only now may the flight to its pad begin.
      sent?.();
      return asked;
    },
    acknowledge() {
      if (phase.kind === 'refused' || phase.kind === 'seated') set({ kind: 'idle' });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      offQueue();
      offLink();
      listeners.clear();
    },
  };
}

/**
 * The wait as an estimate in words (it can grow as well as shrink: never a countdown that promises):
 * "under a minute", "about 4 min", "about 1 h 20 min".
 */
export function formatEstimate(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return 'unknown';
  if (seconds < 60) return 'under a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `about ${h} h` : `about ${h} h ${m} min`;
}

/** "1st", "2nd", "3rd", "214th": the player's place. `group` writes the number (the game's one number rule). */
export function ordinal(n: number, group: (x: number) => string = String): string {
  const tens = n % 100;
  const digits = group(n);
  if (tens >= 11 && tens <= 13) return `${digits}th`;
  switch (n % 10) {
    case 1:
      return `${digits}st`;
    case 2:
      return `${digits}nd`;
    case 3:
      return `${digits}rd`;
    default:
      return `${digits}th`;
  }
}
