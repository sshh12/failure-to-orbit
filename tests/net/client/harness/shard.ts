/**
 * THE RIG: THE PRODUCT'S TWO HALVES FLOWN TOGETHER, IN PROCESS (builder 16; the lead's item 3; builder 15's plan in the
 * hand-off). A world's server (`WorldServer`, ./world.ts) that is THE PRODUCT'S SERVER HALF, not the harness's own:
 *   - THE SHARD: `ShardCore` (server/shard/core.ts) in this isolate, as tests/unit/server/rig.ts makes it (the directory's
 *     half with it, a store by the storage contract's reference rules: every batch durable at once), its host SHARED (on the
 *     canonical cut, under the work bound of the rules), its stream THE SHARD'S OWN (`streamOf`: `carryInputs` stated on since
 *     the server's c9a3a855, the host's withheld-pose rule by `withholdPoses`, the compact outcome by `compactOutcomes`), on the
 *     world's clock (up-time and the wall clock are the world's scheduler);
 *   - THE GATEWAY: the product's `Gateway` (server/gate/gateway.ts) built as the game role builds it on the shard's `ready`
 *     (server/roles/game.ts), on the world's clock by request server-persistence-21 (`scheduler`, `wallMs`: ec9112c9): a
 *     `ServerDriver` of src/net per socket with its session's budget, the link's routing both ways, and every link message
 *     through the link's own container (`pack` / `unpack`) as between roles;
 *   - PER CLIENT a loopback socket whose client end is the bot's (behind the harness's link model) and whose server end is a
 *     `WsSocketLike` handed to `Gateway.accept`: every frame goes through the wire's codec both ways, as on a real socket.
 * What is the test's and not the product's: the account check (any key is taken: `ACCOUNTS`), the scenes placed into the
 * shard's host as the harness's server places them (`addScenarioCraft`: a test's hand on the shard's private universe and
 * host, as the record of its islands is: ./record.ts), and the pump's order (the gateway's forwarded frames, then one pass).
 */
import { DEFAULT_CHECKPOINT_CADENCE, type StoredUniverse } from '@/core/contracts/universe';
import type { DefLibrary } from '@/core/contracts/defs';
import type { UniverseRules } from '@/core/contracts/net';
import type { ServerMessage } from '@/core/contracts/wire';
import { decodeFrame, HandleTableIn, isControlFrame, type Transport, type WsSocketLike } from '@/net';
import { tickOfInstant, utOfTick } from '@/sim/clock';
import { awaitStartTerrain, placeStart, scenarioOf, settleLanded, warmStartSurface } from '@/sim/island/start';
import type { Vessel } from '@/sim/vessel';
import type { UniverseHost } from '@/universe/host';
import { islandNumber, type IslandStream } from '@/universe/messages';
import { decodeIslandInput } from '@/sim/island';
import { applyBatch, emptyStored } from '@/universe/stored';
import type { Universe } from '@/universe/universe';
import { Gateway } from '../../../../server/gate/gateway';
import type { Accounts } from '../../../../server/gate/identity';
import type { SessionInput } from '../../../../server/db/store';
import type { FromShard, Seed, SeedAnswer, ToShard } from '../../../../server/link/messages';
import { pack, unpack } from '../../../../server/pack';
import { ShardCore, type ShardSettings } from '../../../../server/shard/core';
import { flatTerrain } from '../../../unit/session/fixtures';
import type { ServerTick } from './compare';
import { IslandRecord } from './record';
import { contactSettings } from './server';
import type { WorldServer, WorldServerContext } from './world';

/** The wall clock at up-time 0 (tests/unit/server/rig.ts's). */
const WALL0 = 1_900_000_000_000;

/** THE TEST'S ACCOUNT CHECK: every key is taken, the account is the one the hello names (the harness's server does the same). */
const ACCOUNTS = { verify: async (req: { accountId: string }) => ({ accountId: req.accountId, callsign: req.accountId.toUpperCase() }) } as unknown as Accounts;

/** A loopback end as a socket of the `ws` package (what `Gateway.accept` takes): binary frames both ways, the close with its code. */
class LoopbackSocket implements WsSocketLike {
  binaryType = 'nodebuffer';
  private readonly messages: ((data: Uint8Array, isBinary: boolean) => void)[] = [];
  private readonly closes: ((code: number, reason: Uint8Array) => void)[] = [];

  constructor(private readonly end: Transport) {
    end.setHandler({
      frame: (bytes) => {
        for (const l of this.messages) l(bytes, true);
      },
      close: (info) => {
        const reason = new TextEncoder().encode(info.reason);
        for (const l of this.closes) l(info.code, reason);
      },
    });
  }

  get readyState(): number {
    return this.end.state === 'connecting' ? 0 : this.end.state === 'open' ? 1 : this.end.state === 'closing' ? 2 : 3;
  }

  get bufferedAmount(): number {
    return this.end.bufferedAmount;
  }

  send(data: Uint8Array): void {
    this.end.send(data);
  }

  close(code?: number, reason?: string): void {
    this.end.close(code, reason);
  }

  terminate(): void {
    this.end.close(1006, 'terminated');
  }

  on(event: 'message' | 'close' | 'error', listener: ((data: Uint8Array | ArrayBuffer | Uint8Array[], isBinary: boolean) => void) | ((code: number, reason: Uint8Array) => void) | ((err: Error) => void)): this {
    if (event === 'message') this.messages.push(listener as (data: Uint8Array, isBinary: boolean) => void);
    else if (event === 'close') this.closes.push(listener as (code: number, reason: Uint8Array) => void);
    return this;
  }
}

export class ShardRig implements WorldServer {
  build = 'build-test';
  /** The rig's shard lands its islands on the canonical cut (its host is shared), and the sessions it serves land by it. */
  readonly cut = true;
  readonly contact = contactSettings();
  core: ShardCore;
  gateway: Gateway | null = null;
  /** What the shard said in its `ready` (the rules and the definitions' hash the gateway states), and every `fatal`. */
  defsHash = '';
  readonly fatal: string[] = [];
  /** Link messages the shard sent by kind, and the batches written. */
  readonly said = new Map<string, number>();
  private record: IslandRecord | null = null;
  /** What is durable: all that a process started again knows. */
  store: StoredUniverse = emptyStored();
  private readonly inputs = new Map<string, SessionInput>();
  private readonly open = new Set<LoopbackSocket>();
  private sockets = 0;
  private asked = 0;
  private wallSkewMs = 0;
  private gone = false;
  /** False: the network between the pilots and the process is down (it runs on): no socket is taken. */
  reachable = true;
  /** Up-time as the process states it, and the scheduler's time it was stated at (it does not run while the process is gone). */
  private up = { ms: 0, at: 0 };
  timeRequests = 0;

  /** `accounts`: who checks a key (the test's own takes every one). */
  constructor(
    private readonly context: WorldServerContext,
    private readonly accounts: Accounts = ACCOUNTS,
  ) {
    this.core = this.makeCore();
    this.tell({ t: 'start', stored: null, buildChanged: false, inputs: [] });
  }

  private wall(): number {
    return WALL0 + this.wallSkewMs + this.context.scheduler.now();
  }

  private makeCore(): ShardCore {
    const { context } = this;
    const settings: ShardSettings = {
      rulesName: 'local',
      rulesDoc: context.rules,
      epochTick: context.epochTick,
      cadence: DEFAULT_CHECKPOINT_CADENCE,
      idleHeartbeatS: 5,
      idleReleaseS: 600,
      readyAheadS: 60,
      trailingBatchTicks: 30,
      shipsEveryS: 10,
      padGroundMarginM: 600,
      ...(this.contact.compact ? { compactOutcomes: true } : {}),
    };
    const core: ShardCore = new ShardCore({
      defs: context.defs,
      terrain: flatTerrain(context.defs, context.heights),
      settings,
      now: () => context.scheduler.now(),
      wall: () => this.wall(),
      log: () => undefined,
      // (A process that is gone says nothing more.)
      send: (batch) => {
        if (this.core === undefined || this.core === core) this.fromShard(batch);
      },
    });
    return core;
  }

  /** THE PROCESS IS KILLED AND STARTED AGAIN `outageS` of wall time later, from what its store holds: every socket is lost, nothing is said. */
  async restart(outageS: number): Promise<void> {
    this.kill();
    this.wallSkewMs += outageS * 1000;
    await this.revive();
  }

  /** The process is gone without a word: no socket is taken and nothing is stepped until `revive`. */
  kill(): void {
    this.gateway = null;
    this.gone = true;
    for (const s of this.open) s.terminate();
    this.open.clear();
  }

  /** The process is stopped as a deployment stops it: the shard freezes and writes, the sessions are told, then it is gone. */
  async drain(): Promise<void> {
    this.tell({ t: 'freeze', reason: 'drain' });
    await this.pump();
    this.gateway?.endAll('drain', 'The server is restarting.');
    this.kill();
  }

  /** The process is started again from what its store holds. */
  async revive(buildChanged = false): Promise<void> {
    this.gone = false;
    this.handles = new HandleTableIn();
    this.core = this.makeCore();
    this.tell({ t: 'start', stored: this.store, buildChanged, inputs: [...this.inputs.values()] });
    await this.start();
  }

  /** The operator's seeding step: craft placed on an orbit at the live tick (server/shard/seed.ts). */
  async seed(...seeds: Seed[]): Promise<SeedAnswer> {
    const id = ++this.asked;
    let answer: SeedAnswer | undefined;
    this.onAnswer = (m) => {
      if (m.id === id) answer = m.data as SeedAnswer;
    };
    this.tell({ t: 'seed', id, seeds });
    await this.core.pass();
    if (!answer) throw new Error('the shard did not answer the seeding step in its pass');
    return answer;
  }

  private onAnswer: (m: Extract<FromShard, { t: 'answer' }>) => void = () => undefined;

  /** The shard's first pass: its `ready`, and the gateway built on it. Called before a bot is added. */
  async start(): Promise<void> {
    await this.core.pass();
    if (this.fatal.length > 0) throw new Error(`the shard failed: ${this.fatal.join('; ')}`);
    if (!this.gateway) throw new Error(`the shard said no 'ready' in its first pass (it said ${JSON.stringify([...this.said])})`);
    this.record = new IslandRecord(this.host, true);
  }

  /** The shard's private host and its directory's universe (a test's read: the record of its islands, the scenes placed). */
  get host(): UniverseHost {
    return (this.core as unknown as { host: UniverseHost }).host;
  }

  get u(): Universe {
    return (this.core as unknown as { dir: { u: Universe } }).dir.u;
  }

  private tell(m: ToShard): void {
    this.core.receive(unpack(pack([m])) as ToShard[]);
  }

  private fromShard(batch: FromShard[]): void {
    for (const m of unpack(pack(batch)) as FromShard[]) {
      this.said.set(m.t, (this.said.get(m.t) ?? 0) + 1);
      switch (m.t) {
        case 'batch':
          applyBatch(this.store, m.batch);
          for (const i of m.inputs ?? []) this.inputs.set(i.accountId, i);
          this.tell({ t: 'durable', seq: m.batch.seq });
          break;
        case 'ready':
          this.defsHash = m.defsHash;
          this.up = { ms: m.upMs, at: this.context.scheduler.now() };
          this.gateway = new Gateway({
            rules: m.rules,
            build: this.build,
            defsHash: m.defsHash,
            serverId: 'lobby',
            accounts: this.accounts,
            toShard: (x) => this.tell(x),
            kick: () => undefined,
            standby: () => false,
            upMs: () => this.up.ms + this.context.scheduler.now() - this.up.at,
            sent: () => undefined,
            log: () => undefined,
            scheduler: this.context.scheduler,
            wallMs: () => this.wall(),
          });
          break;
        case 'fatal':
          this.fatal.push(m.error);
          break;
        case 'server':
          this.noteTake(m.session, m.frame);
          this.gateway?.fromShard(m);
          break;
        case 'answer':
          this.onAnswer(m);
          break;
        case 'metrics':
        case 'frozen':
        case 'setAside':
          break;
        default:
          this.gateway?.fromShard(m);
      }
    }
  }

  /**
   * THE WIRE'S RULE FOR A CARRIED INPUT, AT THE SENDER, ON THE PRODUCT (src/net/codec/messages.ts above `islandOpFault`; the
   * lead's question of 2026-12-08: "say how many takes arrive without such a frame"): every batch the shard hands a session (one
   * link `server` message: a pass's take for it) that carries an `input` operation, and whether the batch goes on, after its last
   * such operation, with A WHOLE FRAME of the island (an `islandKey`, or an `islandDelta` that is not a control frame alone) and
   * with A FRAME THAT STATES A POSE (a key, or a delta with a member's pose or contact state). Read from the shard's own frames,
   * decoded with one handle table (the link's handles are the shard's, not a session's: tests/unit/server/rig.ts decodes so);
   * before the gateway's budget (which may still replace a waiting delta).
   * PROTOCOL 11: EVERY CARRIED INPUT'S STATED ROUTE AGAINST THE RECORD - its `ahead` must be its stamp less
   * the tick the island stood at when it took it (`IslandRecord.takenAt`; 0 for one taken in the call): `routesWrong` counts
   * those that state another (`wrong`: the first few), `routes` the stated ones by route. (`queuedPassed` stays a count of the
   * takes the frame rule of protocol 10 would have read wrong: no receiver reads the frame for the route now.)
   */
  readonly takes = { withInput: 0, whole: 0, posed: 0, unframed: [] as string[], inputs: 0, queued: 0, queuedPassed: 0, passed: [] as string[], routes: { inCall: 0, queued: 0 }, routesWrong: 0, routesUnseen: 0, wrong: [] as string[] };
  private handles = new HandleTableIn();

  private noteTake(session: number, frame: Uint8Array): void {
    const decoded = decodeFrame(frame, { source: 'server', handles: this.handles });
    if (!decoded.ok) throw new Error(`the rig: a frame of the shard to session ${session} does not decode: ${decoded.error.code}`);
    const list = decoded.messages as ServerMessage[];
    let last = -1;
    for (let i = 0; i < list.length; i++) {
      const x = list[i]!;
      if (x.type === 'islandOp' && x.body.op === 'input') last = i;
    }
    if (last < 0) return;
    this.takes.withInput++;
    let whole = false;
    let posed = false;
    for (const x of list.slice(last + 1)) {
      if (x.type === 'islandKey') whole = posed = true;
      else if (x.type === 'islandDelta') {
        if (!isControlFrame(x)) whole = true;
        if (x.vessels.some((v) => v.pose !== null || v.supported !== null)) posed = true;
      }
    }
    if (whole) this.takes.whole++;
    if (posed) this.takes.posed++;
    // EVERY CARRIED INPUT OF THE TAKE AGAINST THE TICK OF THE FRAME AFTER IT: an input the island QUEUED (stamped after the tick
    // it stood at when it took it, the record's `takenAt`) whose stamp the frame's tick has reached was passed by the island
    // before the take - a receiver that reads the frame's tick takes it for one applied in the call (`queuedPassed`).
    let frameTick: number | null = null;
    for (const x of list.slice(last + 1)) {
      if (x.type === 'islandKey' || (x.type === 'islandDelta' && !isControlFrame(x))) {
        frameTick = x.tick;
        break;
      }
    }
    for (const x of list) {
      if (x.type !== 'islandOp' || x.body.op !== 'input') continue;
      this.takes.inputs++;
      const input = decodeIslandInput(x.body.input);
      const at = this.record?.takenAt.get(`${this.islandIdOf(x.island)}|${input.accountId}|${input.seq}|${input.tick}`);
      if (x.body.ahead > 0) this.takes.routes.queued++;
      else this.takes.routes.inCall++;
      // (The record keys an input by its own tick: one taken late, carried restamped at the island's tick, is not found under
      // the stamp it is carried with - counted `routesUnseen`, its route not held here.)
      if (at === undefined) this.takes.routesUnseen++;
      else if (Math.max(0, input.tick - at) !== x.body.ahead) {
        this.takes.routesWrong++;
        if (this.takes.wrong.length < 8) this.takes.wrong.push(`session ${session}: ${input.kind} stamped ${x.tick} states ahead ${x.body.ahead}, the island took it standing at ${at}`);
      }
      if (at === undefined || input.tick <= at) continue;
      this.takes.queued++;
      if (frameTick !== null && frameTick >= input.tick) {
        this.takes.queuedPassed++;
        if (this.takes.passed.length < 8) this.takes.passed.push(`session ${session}: ${input.kind} stamped ${input.tick}, taken with the island at ${at}, the frame after the take at ${frameTick}`);
      }
    }
    if (!whole && this.takes.unframed.length < 8) {
      const input = list[last] as Extract<ServerMessage, { type: 'islandOp' }>;
      this.takes.unframed.push(`session ${session}: an input of tick ${input.tick} (${input.vesselId || 'no vessel'}), then ${list.slice(last + 1).map((x) => x.type).join(', ') || 'nothing'}`);
    }
  }

  /** The host's island of a wire's island number (`islandNumber`); one the host no longer holds by the universe's form of its id. */
  private islandIdOf(n: number): string {
    for (const h of this.host.islands.values()) if (islandNumber(h.id) === n) return h.id;
    return `i${n}`;
  }

  accept(transport: Transport): void {
    if (this.gone || !this.reachable) {
      transport.close(1006, 'nobody answers');
      return;
    }
    if (!this.gateway) throw new Error('the rig takes no socket before its start (`ShardRig.start`)');
    const socket = new LoopbackSocket(transport);
    this.open.add(socket);
    this.gateway.accept(socket, `10.0.${(++this.sockets >> 8) & 255}.${this.sockets & 255}`);
  }

  /** One slice of the shard's work at the world's time: what the gateway's sessions said goes to the shard, then one pass. */
  async pump(): Promise<void> {
    if (this.gone) return;
    this.gateway?.flushForwarded();
    await this.core.pass();
    if (this.fatal.length > 0) throw new Error(`the shard failed: ${this.fatal.join('; ')}`);
  }

  private get rec(): IslandRecord {
    if (!this.record) throw new Error('the rig is read before its start (`ShardRig.start`)');
    return this.record;
  }

  get hashes(): IslandRecord['hashes'] {
    return this.rec.hashes;
  }
  get poses(): IslandRecord['poses'] {
    return this.rec.poses;
  }
  get islandParts(): IslandRecord['islandParts'] {
    return this.rec.islandParts;
  }
  tickRecord(key: string): ServerTick | undefined {
    return this.rec.ticks.get(key);
  }
  get outcomes(): IslandRecord['outcomes'] {
    return this.rec.outcomes;
  }
  get contactTicks(): IslandRecord['contactTicks'] {
    return this.rec.contactTicks;
  }
  get welded(): IslandRecord['welded'] {
    return this.rec.welded;
  }
  get ended(): IslandRecord['ended'] {
    return this.rec.ended;
  }
  get left(): IslandRecord['left'] {
    return this.rec.left;
  }
  get merges(): IslandRecord['merges'] {
    return this.rec.merges;
  }
  get inputsTaken(): IslandRecord['inputsTaken'] {
    return this.rec.inputsTaken;
  }
  get events(): IslandRecord['events'] {
    return this.rec.events;
  }

  /** The shard's own stream (its private `stream`: what it costs each session in islands sent, `entersOf`). */
  get feed(): IslandStream {
    return (this.core as unknown as { stream: IslandStream }).stream;
  }

  pilotIslandTick(accountId: string): number {
    const pilot = this.u.pilots.get(accountId);
    const hosted = pilot?.vesselId ? this.host.islandOfMember(pilot.vesselId) : null;
    return hosted ? hosted.island.tick : -Infinity;
  }

  /** `InProcessServer.addScenarioCraft`, into the shard's universe and host (a test's hand: the directory's craft ids, its live clock). */
  async addScenarioCraft(scenarioId: string, owner: string, options: { name?: string; seated?: boolean; owners?: readonly string[] } = {}): Promise<{ vesselId: string; bodyId: string; vessel: Vessel }> {
    const defs: DefLibrary = this.context.defs;
    const rules: UniverseRules = this.context.rules;
    const u = this.u;
    const host = this.host;
    const { scenario, startPad } = scenarioOf(defs, scenarioId);
    const tick = Math.max(u.liveTick(), tickOfInstant(scenario.startUt, `scenarios/${scenarioId}.json: startUt`));
    const craftId = u.craftIds.next(scenario.vehicle);
    const frames = host.frames;
    let placed = placeStart(defs, frames, scenario, startPad, { craftId, ids: u.craftIds }, tick, false);
    await awaitStartTerrain(defs, frames, host.policy, rules, scenario, startPad, placed.bodyId, placed.vessel, utOfTick(tick));
    const kind = scenario.start.kind;
    if (kind === 'pad' || kind === 'landed') {
      placed = placeStart(defs, frames, scenario, startPad, { craftId, ids: u.craftIds }, tick, true);
      settleLanded(frames, scenario, placed, tick);
    }
    const { vessel, bodyId } = placed;
    if (options.name) vessel.name = options.name;
    vessel.crafts.forEach((c, i) => {
      c.ownerId = options.owners?.[i] ?? owner;
      u.account(c.ownerId);
    });
    u.account(owner);
    host.enter(vessel, bodyId, tick, u.live.id, { seated: options.seated ?? true });
    // A CRAFT ON A PAD IS THAT PAD'S IN THE DIRECTORY'S ROW, as a spawn seats one (src/universe/pads.ts `seatOnPad`: `rec.pad`;
    // not its booking in the pad's timetable, which is the launch queue's): the shard runs the range's duties (the harness's
    // host does not, `padDuties: false`), and they are asked of a craft that its row says stands on the pad.
    if (kind === 'pad') {
      const row = u.vessels.get(vessel.id);
      if (!row) throw new Error(`the rig: the directory holds no row of the craft "${vessel.id}" it entered`);
      row.pad = `${scenario.site}/${startPad}`;
    }
    if (kind === 'pad' || kind === 'landed') warmStartSurface(frames, bodyId, vessel, utOfTick(tick));
    host.settle();
    // (What is parked is the vessel its document makes, not the one that was entered.)
    return { vesselId: vessel.id, bodyId, vessel: host.vesselOf(vessel.id)?.vessel ?? vessel };
  }
}

/** A world's server made as the rig (`World.on(opts, makeShardRig)`; then `await world.server.start()` before a bot is added). */
export function makeShardRig(context: WorldServerContext): ShardRig {
  return new ShardRig(context);
}
