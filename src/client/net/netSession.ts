/**
 * NetSession: the network replica with prediction (`FlightSession` of
 * src/core/contracts/session.ts). The same contract the game flies on in process (`LocalSession`), over a
 * gateway: the session layer of src/net (`ClientSession` + `ClientDriver`), the predicting replica
 * (./replica.ts), the view of src/sim/view over the replica's island, the client stores.
 *
 * TIME. The session is told nothing but the server's clock schedule (`ClockState`) and the time-sync estimate
 * of the directory's up-time. It evaluates the closed form at its own scheduler's time and stands AHEAD of
 * it by the lead (half the round trip plus the jitter buffer, adapted from the input margin the server
 * reports; `leadParams` of src/net): `advance` brings the replica to that tick whatever `realDt` says, so a
 * frame that came late catches up and the clock never drifts. The rest of a tick is the presentation lag.
 *
 * INPUTS. `setControls` latches; at every control tick of the replica's own tick grid the latched levers are
 * put on the wire's grid, applied to the replica at that tick and sent stamped with it (only when they
 * changed). A command is stamped with the tick the replica stands at.
 *
 * WHAT IS SHOWN BEFORE THE SERVER. Levers, switches and the velocity reference at once.
 * A structural command of the pilot's own craft (stage, abort, legs) at once ONLY in a single-owner island
 * and while the measured input margin is positive; otherwise it is applied where the server's answer says.
 * Events: those of the pilot's own commands and of the replica's own deterministic steps when predicted
 * (flagged `provisional`), under the same condition; every threshold outcome and everything else when the
 * server's event arrives. A predicted event the server never tells of is a REVERSAL and is counted.
 */
import { NEUTRAL_CONTROLS, SAS_MODES, SAS_TARGET_MODES, type CommandResult, type ControlInputs, type NavballMode, type NodeEdit, type PlayerCommands, type SasMode } from '@/core/contracts/controls';
import { MAX_PHYSICS_WARP_INDEX, WARP_LEVELS, type DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, WIRE_CONSTANTS, type ClockMessage, type ClockState, type FeedEvent, type InputAckMessage, type IslandEnterMessage, type LinkState, type TargetRef, type TimeRequest, type TimeView, type UniverseRules } from '@/core/contracts/net';
import type { ClientStores, FlightSession, UniverseCommands } from '@/core/contracts/session';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import { CONTROL_TICK_STEPS, type SimEvent, type SimSnapshot, type SurfaceTarget } from '@/core/contracts/sim';
import { TERRAIN_LOADING, terrainRefusalText, type TerrainProvider, type TerrainRefusal } from '@/core/contracts/terrain';
import type { ActionArg, Controls } from '@/core/contracts/control';
import type { FrameRef } from '@/core/contracts/frames';
import type { View } from '@/core/contracts/view';
import type { ClientMessage, EnteredMessage, InputDroppedMessage, IslandDeltaMessage, IslandOpMessage, ManageMessage, PersonKeyMessage, RateLimitedMessage, ServerMessage } from '@/core/contracts/wire';
import { MAX_CONTROLS_BYTES, packControls } from '@/core/controls/pack';
import { flyableShips } from '@/core/crews';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { deltaMatchesKey, dequantizePose, encodeMessage, initialLead, isControlFrame, leadParams, makePose, nextLead, type ClientDriver, type ClientSession, type LeadParams, type Scheduler, type TimerHandle } from '@/net';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { lookAheadWarpIndex, type WarpEvent } from '@/sim/orbit/warp';
import { actOf, commandOf, BodyFrames, FarSet, TerrainPolicy, type Departure, type InputReceipt, type Island, type IslandDeps, type IslandInput, needsHelm, type SeatCommand, type SeatWord } from '@/sim/island';
import { GROUND_LEAD } from '@/sim/island/terrainPolicy';
import { controlProfiles } from '@/sim/control/stations';
import { makersFor } from '@/sim/settlement/makers';
import type { Vessel } from '@/sim/vessel';
import { PATCH_REFRESH_STEPS, Planning } from '@/sim/view/planning';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { Presenter, type HostBlocks, type PresentedHost } from '@/sim/view/presenter';
import { PilotSeat, type SeatHost } from '@/sim/view/seat';
import { comOf } from '@/sim/view/snapshot';
import { padLocationOf } from '@/core/defs/sites';
import { createClientPlanning, inProcessProvider, type ClientPlanning, type PlanningProvider, type PlanningSource } from '../planning';
import { inForce, tickAt, type ClientLink, type FlightSink } from '../link';
import type { ClientCensus } from '../link/census';
import { GroundRegions, REGION_CEILING } from './groundRegions';
import { Standing } from '@/sim/world/standing';
import { Offsets } from './offsets';
import { NearSet, type NearStats } from './near';
import { Towns } from './towns';
import { PeopleSeen } from './people';
import { PredictingReplica, type Correction, type IslandCopier, type OwnInput } from './replica';
import { FEED_LINES, type NetStores } from '../link/stores';
import { seatOf } from '../link/enter';
import { handOver } from '../link/handlers';
import { Documents } from './documents';
import { partFrame, type Drawn } from './frames';
import { PageHomes } from './homes';
import { Oneself } from './oneself';
import { OthersOnFoot } from './others';
import { ownBodyFor, type PersonRing } from './personRing';
import { Onlooker } from './viewer';

export interface NetSessionOptions {
  /** The page's link to the server (src/client/link): it lives on when the session is disposed. */
  link: ClientLink;
  defs: DefLibrary;
  terrain: TerrainProvider;
  cpuScore?: number | null;
  /** The device has little memory: half as many documents are kept. */
  small?: boolean;
  renderRoot?: 'soiBody' | 'rootBody';
  /** How far back the replica holds every tick, s (one second), and how far its sparse tail reaches (for an outcome that arrives seconds late; default 6 s). */
  ringSeconds?: number;
  tailSeconds?: number;
  /** One state of the ring in this many ticks while the island is integrated (`ReplicaOptions.ringStride`; default 1: every tick. `RING_STRIDE` is measured and NOT proven: one flight of 18 does not hold on it). */
  ringStride?: number;
  /**
   * THE CANONICAL CUT (`ReplicaOptions.canonicalCut`): the replica lands where a host of a shared
   * universe lands its islands (`landingsBetween` of src/sim/island/schedule.ts). Default true; false: the stamps' cut, for a
   * server that does not land on the cut (the two switch together).
   */
  canonicalCut?: boolean;
  /**
   * The ring's copier (`IslandCopier` of ./replica.ts), made from the deps the replica makes its islands with
   * (the session's, their terrain policy behind the replica's slot guard: ./slots.ts). Absent: the island's
   * state copy (`stateCopier`: what a session runs on). `codecCopier` is the proof's (the same replica to the
   * bit, at the codec's cost); the cost line wraps either to time the copies (tests/net/client/cost.test.ts).
   */
  copier?: (deps: IslandDeps) => IslandCopier;
  /** Count the bytes of every message by tier (`netStats().bytes`): costs an encode per message. */
  countBytes?: boolean;
  /** Let the picture fall back to the server's outcomes while a threshold watch is armed (`NetSession.drain`; default true). False: the picture keeps its lead and a craft that breaks stands whole for the lead and the way back. */
  drainUnderWatch?: boolean;
  /**
   * Let the picture STAND before a foreseen outcome of the pilot's own craft until the server has spoken
   * (`NetSession.stand`, `PredictingReplica.standsBefore`; default true). False: the craft is flown through its
   * own break for what is left of the lead and the way back (with `drainUnderWatch: false`, the picture as it
   * was before either: the lab's comparison page).
   */
  holdForeseen?: boolean;
  /**
   * The providers of `planning` (src/client/planning): `local` is the planning worker in a browser
   * (`workerProvider`), absent: the in-process provider (Node, bots); `endpoint` is the API's
   * (`endpointProvider`), absent or null: every request runs locally; `now`: the clock the service's own time
   * on the caller's thread is measured with (default: the scheduler's). The session disposes both providers.
   */
  planning?: { local?: PlanningProvider; endpoint?: PlanningProvider | null; now?: () => number };
}

/** What `window.__test.net()` reports (and what the bots assert on). */
export interface NetStats {
  rttMs: number | null;
  inputMarginMs: number | null;
  leadMs: number;
  /** How far the picture stands back from the lead under a threshold watch, ms (`NetSession.drain`): the picture is `leadMs - drainMs` ahead of the server's clock. */
  drainMs: number;
  /** The durable tick the link store states: the newest `durable` heard, never at or past the tick of an event that is still provisional (`NetSession.durablePresented`). */
  durableTick: number | null;
  /**
   * The server's events that said `provisional`: those still open (no `durable` that
   * arrived after them names their tick), all that were told, those a `durable` cleared, those a fresh island
   * that stood before them took back, and of these the ones that had been SHOWN and were said as taken back
   * (`resynced` with the cause 'island' and a line of the feed).
   */
  provisional: { open: number; told: number; cleared: number; takenBack: number; saidTakenBack: number };
  /** Corrections of what was drawn: count, the largest of all and the sizes of the newest 512, m (`ReplicaStats.correctionSizes`: bounded); those above 5 m ("RESYNCED") and the scheduler's time of the last, ms. */
  corrections: { count: number; maxSize: number; sizes: readonly number[]; resynced: number; resyncedAtMs: number | null };
  /** Own inputs the server applied at another tick (each a correction, never a reversal). */
  retimed: number;
  /** Lever samples the server never acknowledged (taken out of the replica and stated again). */
  inputsLost: number;
  /** Lever samples the server said it dropped (`inputDropped`, protocol 7: taken out of the replica at once and stated again). */
  inputsDropped: number;
  /** Commands of the seat the server answered "applied" and then answered once more, not ok (never applied: the craft left its island before the stamp); judged at the settled stamp (`PredictingReplica.ownDropped`): taken out of the replica where its island did not apply them either or where the island's stream ended for her before it, counted in `ownInputs.differs` where it did. */
  commandsDropped: number;
  /** Presses of a stage, an abort or the legs given while the same command was on its way and not shown (`NetSession.wayOf`): answered as that one, not sent (builder 22: the entry at rtt300-stalls lost its capsule to a second stage nobody meant). */
  structuralFolded: number;
  /**
   * RULING 3(c) OF REQUEST netcode-client-17 - WHAT HER REPLICA's ISLAND DID WITH THE INPUTS (`PredictingReplica.islandInputs`, the
   * island's own counters of request contact-docking-23 over every island object the replica ran): `rebound` applications of an
   * input to another member than the vessel it states (her command, lever or reference addressed to the member her seat is in:
   * the measure of how often the law of an input's address mattered; every replay counts again), `refusedAtStamp` queued inputs
   * refused when they came due (the server's island refuses them alike, and neither says so). And `differs`: commands of hers the
   * server said it never applied that her replica's island applied (`ReplicaStats.ownDiffers`): each a fault, counted and
   * answered by asking for the island; with its newest words.
   */
  ownInputs: { rebound: number; refusedAtStamp: number; differs: number; differWords: readonly string[] };
  /** Predicted events and commands that the server never confirmed: must be 0. */
  reversals: number;
  reversalKeys: readonly string[];
  rollbacks: number;
  replayTicks: number;
  deepestRollback: number;
  poseCorrections: number;
  /** Operations after which the replica's vessel was not the one the server's checksum states; `islandSlow` messages compared with the replica at their tick, and the values that differed beyond the grid. */
  checksumMismatches: number;
  slowChecked: number;
  slowDiffered: number;
  enters: number;
  /** Times the server was asked for its island again (the replica could not be reconciled from what it held), with the first reasons. */
  resyncsAsked: number;
  resyncReasons: readonly string[];
  /**
   * A NEED IS ASKED UNTIL IT IS ANSWERED (`NetSession.askResync`): the needs raised, those folded into a request that stood,
   * those kept while the link was down, the requests sent again after their deadline, those held until the gateway's seat
   * window had room, and whether one stands now. `resyncsAsked` counts every request sent (a request sent again included).
   */
  resync: { needs: number; folded: number; kept: number; reasked: number; windowed: number; standing: boolean };
  /** Bytes received by tier ('island', 'near', 'relevant', 'other'); zeros unless `countBytes`. */
  bytes: Record<'island' | 'near' | 'relevant' | 'other', number>;
  messages: Readonly<Record<string, number>>;
  predictedTick: number;
  serverTick: number;
  /** The near tier (`NearSet.stats`): vessels tracked and drawn, samples taken, staging events shown, vessels no sample names any more. */
  near: NearStats;
  /** Relevant-set deltas whose base the session did not hold (not applied; a full set follows a resume). */
  relevantGaps: number;
  /** A socket lost in a cruise (`standBack`): how often the display went back to the tick the server held its clock at, and by how many ticks it stayed ahead the last time the ring did not reach (0: never). */
  cruise: { stoodBack: number; leftAheadTicks: number };
  /**
   * THE STANDS BEFORE A FORESEEN OUTCOME OF THE PILOT'S OWN CRAFT (`NetSession.stand`): how often the picture
   * stood, for how long in all and at the longest, ms of the scheduler's time; the twin's looks; and how the
   * replica's stands ended (`ReplicaStats.foresight`: the server's frame heard, let go as overdue, looked at
   * again after a replay). `standing`: the picture stands now.
   */
  foreseen: { stands: number; stoodMs: number; longestMs: number; looks: number; heard: number; letGo: number; replayed: number; standing: boolean };
  /** The session has ended and says so (`NetSession.endedWith`): taken over, or an island of the server it cannot read; null while it flies. */
  ended: { state: 'takenOver' | 'incompatible'; reason: string } | null;
  /** THE SEAT (`SeatState`), and the seats the server answered that the island refused at their stamp (settled: the server's frames had passed it), each said once. */
  seat: SeatState;
  seatsRefused: number;
}

/**
 * THE SEAT AS THE SESSION HOLDS IT (the lead's ruling 1 on review 2's finding 1: a seat whose vessel is not in the replica's
 * island at the tick the seat is applied is A STATE OF THE SEAT WITH A NAME, and every reader of the seat's vessel takes it).
 * A seat the server answered (an attach, a spawn) is an INPUT of the island that holds the craft, stamped where the universe
 * gave it; the island makes the seat when it comes to the stamp, IF THE VESSEL IT NAMES IS A MEMBER THERE (another pilot's
 * undock or a hard dock a frame or two away gives the craft another vessel id, and the island refuses the seat 'No vessel').
 *   'none'      nothing was answered and the island holds no seat of hers: NOTHING IS IN VIEW (`active` null).
 *   'awaiting'  answered for `vesselId`, NOT YET APPLIED: the island holds no seat of hers and has not come past the seat's
 *               stamp (`stamp`; null: no seat input of hers has reached the replica yet - the island that holds the craft
 *               is still to be sent). The view shows the vessel answered while the island holds it, and nothing otherwise
 *               (never "lost": no craft of hers ended).
 *   'seated'    the island holds her seat, in `vesselId`.
 *   'refused'   answered for `vesselId`, and the island came past the seat's stamp without making it: the vessel was no
 *               member there. SHE SITS IN NO VESSEL (`seated` false, nothing in view, no command or lever is given), said
 *               once by a line of the feed when the server's frames have passed the stamp (it is then settled); a spawn or
 *               an attach that the island applies seats her again.
 *   'gone'      her craft ended (the view keeps what is left of it: `NetSession.syncRoster`, review 1's finding 6).
 *   'detached'  she left her seat and the server answered (between ships).
 *   'onFoot'    they stand, walk or float in the island, and sit in nothing.
 *   'ended'     the session ended (taken over, an island it cannot read).
 */
export type SeatState =
  | { kind: 'none' }
  | { kind: 'awaiting'; vesselId: string; stamp: number | null }
  | { kind: 'seated'; vesselId: string }
  | { kind: 'refused'; vesselId: string; stamp: number }
  | { kind: 'gone'; vesselId: string }
  | { kind: 'detached' }
  | { kind: 'onFoot' }
  | { kind: 'ended' };

/** A server whose up-time and wall time are further apart than before by more than this, ms, is another process. */
const SERVER_ANEW_MS = 1000;

/** Events a predicting replica may show before the server's (none is a threshold outcome). */
const PREDICTABLE: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['stageFired', 'engineIgnition', 'engineShutdown', 'clampsReleased', 'decoupled', 'fairingJettisoned', 'lesFired', 'legsToggled', 'chuteDeployed', 'chuteInflated', 'chuteCut', 'rcsPulse', 'soiChange']);
/** A predicted event is a reversal when the server has not told of it this long after it was shown, s of wall time, beside the round trip. */
const CONFIRM_SECONDS = 3;
/**
 * The drain under a threshold watch (`NetSession.drain`): the largest change of the picture's rate on the way
 * back from the lead and on the way up to it again, how long after the last watch the picture stays back, s,
 * and the time over which what is left of a change is taken when nothing says how long there is, ms (a rate
 * that ends in a ramp and not in a step). The longest a drain is spread over the time to the ground is the
 * rules' `time.watchGroundTime` (the island arms its ground watch that long before contact).
 */
const DRAIN_RATE = 0.2;
const DRAIN_BACK_RATE = 0.1;
const DRAIN_HOLD_SECONDS = 1;
const DRAIN_TAIL_MS = 250;
/** The rate at which the last of a change is taken (a ramp ends in finite time; two parts in a hundred are not seen). */
const DRAIN_END_RATE = 0.02;
/**
 * A stand before a foreseen outcome (`NetSession.stand`) is given up when the picture has stood this long past
 * the point at which the server's frame of the tick is due on a link that keeps its time (the whole drain: one
 * way and a control tick behind the server's clock), ms: two control ticks. Beyond it the frame is stalled or
 * lost, and the picture runs on as it did before the rule (inside a stall's second no line is held).
 */
const STAND_SLACK_MS = (2 * CONTROL_TICK_STEPS * 1000) / TICKS_PER_SECOND;
/**
 * The longest an event of the server waits for the picture to reach its tick (`NetSession.showDue`), ms. A picture
 * that keeps its time comes to the tick within a control tick or two of the frame that brought the event, and
 * one that STANDS before a foreseen outcome within its stand (`NetSession.stand`: at most the whole drain and
 * its slack, under half a second at 300 ms). The bound is for a picture that does not come to the tick at all
 * (it waits for ground, or for an island it asked for): the event is then shown all the same.
 */
const EVENT_WAIT_MS = 1000;

/** How many provisional events of the server the session keeps until a `durable` clears them (`NetSession.provisionalOpen`): the server says `durable` once a second, a break-up tells some hundreds of events in one. */
const PROVISIONAL_KEPT = 4096;
/**
 * A lever sample not acknowledged this long (beside the round trip) with the link up is taken for lost, ms. Longer than
 * the server flies on through a slow commit (`DURABLE_BOUND_MS`, 3 s), which holds acknowledgements back.
 */
const INPUT_LOST_MS = 4000;
/** How many answered commands of the seat are kept for a second answer (`NetSession.commandAnswered`). */
const ANSWERED_KEPT = 64;
/** How long the picture runs on after the link is lost, ms: a break shorter than this is flown through; past it the picture holds. */
const LOST_RUN_ON_MS = 1500;
/** How long after the session is back the picture still holds, waiting for the server's island and the pilot's clock, ms. */
const LOST_HOLD_AFTER_MS = 1000;
/** No frame for this long is a tab that was hidden: the island is asked for instead of replaying the gap, ms (twice the frames one `advance` may step). */
const HIDDEN_MS = 4000;
/** How many corrections `NetSession.correctionLog` keeps. */
const CORRECTION_LOG = 512;
/**
 * A REQUEST FOR THE ISLAND THAT STANDS IS SENT AGAIN WHEN NO ISLAND HAS COME this long after it (and a round trip), ms; the
 * wait doubles at every try, to the largest (`NetSession.resyncDue`). The answer is the island of the shard's next pass,
 * deflated, behind the downstream budget: a second is ample on every link the lines fly but a narrow one, and one request a
 * second at most keeps inside the gateway's seat window (`limits.seatRequestsPerSecond`, two a second).
 */
const RESYNC_DEADLINE_MS = 1000;
const RESYNC_DEADLINE_MAX_MS = 8000;

/** Why the island was asked for, as the wire says it (`ClientMessage` 'resync'). */
type ResyncReason = Extract<ClientMessage, { type: 'resync' }>['reason'];
/** The highest rate at which a vessel is still integrated in an island (above it: rails, held by the directory). */
const PHYSICS_WARP_RATE = WARP_LEVELS[MAX_PHYSICS_WARP_INDEX]!;
/** The stop of a warp before a planned burn is asked for when it is so far ahead at the rate of now: time enough for the way to the server. */
const BURN_STOP_MS = 2000;
const BURN_AHEAD = 'Maneuver node ahead';
/** A burn that ends by itself is flown on when no frame has come for so long: a tab that is hidden has none. */
const UNSEEN_MS = 250;
/** How far inside the server's allowance an input is stamped, ms of its clock and ticks: the way there is not known better. */
const STAMP_SPARE_MS = 10;
const STAMP_SPARE_TICKS = 2;
/** Most ticks one `advance` steps (a frame that came very late catches up over several). */
const MAX_TICKS_PER_ADVANCE = 2 * TICKS_PER_SECOND;

/** A time request on its way: its command id; the tick the server applied it at, when its answer came and how many clock messages of the pilot's own clock had arrived by then (null, null, Infinity: not answered). */
interface Asked {
  cmdId: number;
  appliedTick: number | null;
  answeredAtMs: number | null;
  clocksThen: number;
}

/** Why the pilot's flight is over, as `mission.failureReason` words it. */
export const ROLLED_BACK = 'Your craft was rolled back from its pad';
const LOST = 'Your craft was destroyed';
const OWN_END_WORDS: Partial<Record<Extract<SimEvent, { type: 'vesselRemoved' }>['reason'], string>> = {
  rolledBack: ROLLED_BACK,
  burnedUp: 'Your craft burned up',
  impact: 'Your craft was destroyed on impact',
  pressure: 'Your craft was crushed by the air',
  lost: 'Your craft flew out of the charted universe',
  recovered: 'Your craft was recovered',
};

/** What the link keeps of the world itself (src/client/link): the picture is made anew with it. */
const SEEN: ReadonlySet<ServerMessage['type']> = new Set<ServerMessage['type']>(['frames', 'worldThings', 'relevantFull', 'relevantDelta', 'nameInfo']);

/** What every call of a session that was disposed throws. */
const DISPOSED = 'the session was disposed';
/** What whoever only looks on holds of the terrain: the body below them, and near the ground all there is of that. How high they are is read at this band, m. */
const [BODY_BELOW, GROUND_BELOW] = ['view', 'view:ground'];
const BELOW_BAND = 1000;

/** What the link store says of the picture while the link is being made again (`NetSession.linkChanged`; the cause follows in brackets). */
const LEVERS_WAIT = 'The picture is held where the ship was last seen; your controls act when the link is back';
/** The same for one who has no controls. */
const PICTURE_WAITS = 'The picture is held where everything was last seen; it goes on when the link is back';

/** A command that was sent: its input in the replica (null: none), whether it was shown before the answer, and what it sets, in words, when it sets a state. */
interface SentCommand {
  own: string | null;
  shown: boolean;
  structural: boolean;
  kind: string;
  setting: string | null;
  /** The seat's own duty, which nobody pressed: nobody is told when nothing comes of it. */
  unasked?: boolean;
}

/** The buttons that part the craft or move its legs: shown before the server's answer only where nothing else could have changed the craft. */
const STRUCTURAL: ReadonlySet<SeatCommand['kind']> = new Set(['stage', 'abort', 'legs', 'undock']);
/** The buttons that turn something over, whatever it was. Every other sets a state, and one that is on its way is not sent again. */
const TURNS: ReadonlySet<SeatCommand['kind']> = new Set([...STRUCTURAL, 'lights']);

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** What a command of the seat is answered with while the vessel is on the directory's rails (`NetSession.cruising`). */
const CRUISING = `Not above ${PHYSICS_WARP_RATE}x warp: the vessel is on rails`;

const refused = (reason: string): CommandResult => ({ ok: false, reason });

/** How people move is no part of the word of the server: both ends have it in their definitions. */
function withPeople(rules: UniverseRules, defs: DefLibrary): UniverseRules {
  const person = Object.values(defs.rules ?? {}).find((r) => r.person)?.person;
  return person === undefined ? rules : { ...rules, person };
}

/** The key of an event without its instant: a predicted event and the server's copy of it share it. */
export function eventKey(e: SimEvent): string {
  const x = e as SimEvent & { partId?: string; stageIndex?: number; deployed?: boolean; mode?: string; toBodyId?: string; flameout?: boolean };
  return `${e.type}|${e.vesselId}|${x.partId ?? ''}|${x.stageIndex ?? ''}|${x.deployed ?? ''}|${x.mode ?? ''}|${x.toBodyId ?? ''}|${x.flameout ?? ''}`;
}

export class NetSession implements FlightSession, PresentedHost, SeatHost, FlightSink {
  readonly defs: DefLibrary;
  readonly commands: PlayerCommands;
  readonly universe: UniverseCommands;
  readonly stores: ClientStores;
  /** Patch prediction, closest approaches, the proximity plot, launch windows and a conic's markers, by the chooser's provider (src/client/planning). */
  readonly planning: ClientPlanning;
  /** Resolves when the session holds its first island (a snapshot before that throws, as a `LocalSession`'s before `ready`). */
  readonly ready: Promise<void>;

  readonly system: BodySystem;
  readonly frames: BodyFrames;
  readonly policy: TerrainPolicy;
  readonly plan: Planning;
  readonly view: Presenter;
  readonly seat: PilotSeat;
  /** The vessels outside the pilot's island as the view reads them: the near tier (`NearSet`). */
  readonly far: FarSet;
  readonly near: NearSet;
  /** The towns about: their walls for the island, and what there is to draw of them. */
  readonly towns: Towns;
  /** Whoever else is about, on foot or in a seat (./people.ts). */
  private readonly people: PeopleSeen;
  /** The relevant set and the public census, merged (`stores.census`), and the solid/echo rule (`classify` of ./census). */
  readonly census: ClientCensus;
  readonly replica: PredictingReplica;
  /** The player's own body on foot, and what is drawn beside its place while a correction fades (`offset`). */
  readonly ownBody: PersonRing;
  /** Whoever else is on foot in the player's island, where the server has them (./others.ts). */
  private readonly others: OthersOnFoot;
  /** The place the player has, on foot or in a seat, and their own body (./oneself.ts). */
  readonly oneself: Oneself;
  private readonly homes: PageHomes;
  /** They are on their feet, as the island was seen last. */
  onFoot = false;
  /** The link the session flies on, and its session layer. */
  readonly link: ClientLink;
  readonly client: ClientSession;
  readonly driver: ClientDriver;
  private readonly comeOff: () => void;
  /** What the seat's own inputs go through (`SeatHost.inputs`): the wire and the replica. */
  readonly inputs: Pick<Island, 'applyInput'>;

  roster: Vessel[] = [];
  /** How many of the roster's first entries are members of the pilot's island (the rest are the near tier's). */
  private rosterMembers = 0;
  readonly gone = new Set<Vessel>();
  /**
   * The pilot's vessel as the view reads it (`PresentedHost.active`). NULL WHILE NOTHING OF HERS IS IN VIEW: before her first
   * seat is in the island, and while a seat the server answered is not applied there and the vessel it names is no member
   * (`SeatState` 'awaiting', 'refused'). Never "undefined": the view's `present` reads null as "no vessel" (review 2, finding
   * 1: unset, it read a vessel that was not there, and every frame threw).
   */
  active: Vessel | null = null;
  revision = 0;
  stepCount = 0;
  stateSerial = 0;

  private readonly net: NetStores;
  /** The ground this page holds round its craft, on a body it does not hold whole. */
  private readonly regions: GroundRegions;
  private readonly standing: Standing;
  private disposed = false;
  private readonly scheduler: Scheduler;
  private readonly deps: IslandDeps;
  private readonly accountId: string;
  private rules: UniverseRules;
  private lead: LeadParams;
  private leadMs = 0;
  private leadSet = false;
  /** The pilot's clock and the live clock as the server last stated them. */
  private ownClock: ClockMessage | null = null;
  private liveClock: ClockState | null = null;
  /** The wall time at which the server's up-time was 0, ms. Up-time stands still while the server is down: another one is a server started anew. */
  private serverSince: number | null = null;
  private lag = 0;
  private activeId: string | null = null;
  /**
   * The vessel the view was last told the pilot sits in (`syncRoster`: `activeVesselChanged` is told when she is in
   * another); the vessels the server's `docked` events named as absorbed; the pieces the server's `undocked` events
   * named as NEW, each with the vessel it came off (`<vessel>\n<piece>`: the vessel object goes on with the other
   * piece, and a pilot seated in a new one is in another vessel); a seat that was answered since (an attach, a
   * spawn); and when a change of the id was first seen that nothing has explained yet.
   */
  private toldActive: string | null = null;
  private readonly absorbed = new Set<string>();
  private readonly undockedInto = new Set<string>();
  private seatTaken = false;
  /**
   * THE SEAT THE SERVER ANSWERED THAT IS NOT SETTLED YET (`SeatState`): the vessel the answer named, and the stamp of its seat
   * input once the replica holds it (`PredictingReplica.seatInput`). Let go when the server's frames have passed the stamp
   * (`syncSeat`): what the island made of it then is the server's word.
   */
  private seatAsked: { vesselId: string; craftId: string | null; stamp: number | null; fromIsland: string | null; entersAtAsk: number } | null = null;
  /** When the last attach or spawn was sent: the island held then and how many islands had entered (`seatInFreshIsland`). */
  private seatRequestedFrom: { island: string | null; enters: number } | null = null;
  /** A seat the island refused, settled (`SeatState` 'refused'), until another is asked or the island seats her. */
  private seatRefused: { vesselId: string; stamp: number } | null = null;
  private seatsRefused = 0;
  private activeChangedAtMs: number | null = null;
  /** The revision of the pilot's vessel as the island last stated it (`syncRoster`: what is kept in view of a craft that is gone carries it). */
  private activeRevision = 0;
  /** The pilot's own craft is gone from her island (`syncRoster`): the view lost it, and the island's stream has ended or ends within a control tick. False again when she sits in a vessel. */
  private ownGone = false;
  /** When the last frame of the island arrived. */
  private heardAtMs = -Infinity;
  /** Why the server removed the craft the pilot last sat in; null while it has not said so. */
  private ownEnd: Extract<SimEvent, { type: 'vesselRemoved' }>['reason'] | null = null;
  /** The line was cut or nobody looked: what was said of the island meanwhile was not sent, and nothing of it has come since. */
  private missed = false;
  private resolveReady!: () => void;
  private isReady = false;
  private latched: ControlInputs = { ...NEUTRAL_CONTROLS, translate: { ...NEUTRAL_CONTROLS.translate } };
  private sentHand: { station: number; bytes: Uint8Array } | null = null;
  /**
   * The first levers of a seat go out even where they change nothing: by them the server knows that the pilot has come
   * to the craft (a pad is held for one who has not only for a while, and the craft then rolled back).
   */
  private firstLevers: 'awaited' | 'due' | 'said' = 'awaited';
  /**
   * The page is looked at again and its lever stands open: the server may have shut the engines meanwhile, and a hand that was not there
   * does not light them. Until the island that is sent for it is here ('awaits') no lever goes out; with the first one in it ('came') they agree.
   */
  private lookedAt: 'awaits' | 'came' | null = null;
  private holdWanted: Vec3 | null = null;
  private lastControlTick = -1;
  /** When the hand was last looked at while the picture stood (`handWhileStanding`). */
  private handStatedAtMs = -Infinity;
  /** The tick at which the pilot's last input was queued in the replica (the island executes it at the next). */
  private queuedAt = -1;
  private ownSeq = 0;
  /**
   * The lever samples on their way, by the wire's number: the replica's own id of each and when it was sent.
   * `ackedAtMs`: the server has acknowledged it (non-null) and it is kept a while longer, because AN
   * ACKNOWLEDGED SAMPLE CAN STILL BE DROPPED: one the island held in its queue for a stamp ahead when its vessel
   * left the island (a rate above the physics warp hands the craft to the directory) is never applied, and the
   * server says so once more (`inputDropped` after `inputAck`: the later one is the truth; request
   * universe-directory-17 item 1 as built, request server-persistence-5 B).
   */
  private readonly inputOwn = new Map<number, { own: string; atMs: number; ackedAtMs: number | null }>();
  /** The server has reported an input margin on this socket: the clock estimate the stamps are made with is confirmed. */
  private marginSeen = false;
  private inputsLost = 0;
  private inputsDropped = 0;
  private commandsDropped = 0;
  private readonly commandOwn = new Map<number, SentCommand>();
  /**
   * The seat's commands the server answered "applied", by id, the newest `ANSWERED_KEPT`: A COMMAND THAT WAS
   * ANSWERED CAN STILL BE DROPPED (it waited in the island's queue for its stamp when the vessel left the
   * island), and the server then answers the same id ONCE MORE, not ok (request universe-directory-17 item 1
   * as built; request server-persistence-5 B). The later answer is the truth.
   */
  private readonly commandAnswered = new Map<number, SentCommand>();
  /** Commands the server answered once more, not ok, that the replica judges at their settled stamp (`PredictingReplica.ownDropped`), by own id: what the session counts of each when it is judged (`judged`). */
  private readonly droppedMarked = new Map<string, { kind: string; structural: boolean; shown: boolean; reason: string | null }>();
  /** The command whose send is in progress (an answer inside the send is its own). */
  private sending: SentCommand | null = null;
  /** The settings on their way, by their wire form: the command, its stamp, and whether the server has answered it. */
  private readonly settings = new Map<string, { cmdId: number; stamp: number; answered: boolean }>();
  /** THE STRUCTURAL COMMANDS ON THEIR WAY (`wayOf`), by kind: one given not shown before the server that the picture does not show yet - its id and the replica's entry. */
  private readonly onItsWay = new Map<string, { cmdId: number; own: string }>();
  /** Presses of a structural command given while the same command was on its way and not shown: answered as that one, not sent (`wayOf`). */
  private structuralFolded = 0;
  /** Predicted events shown and not yet confirmed by the server: key -> the wall times they were shown at. */
  private readonly predicted = new Map<string, number[]>();
  /** Server events shown that a later prediction of the same event must not show again: key -> count. */
  private readonly told = new Map<string, number[]>();
  private readonly offsets = new Offsets();
  /** Null in the session of a player. */
  private readonly onlooker: Onlooker | null;
  readonly documents: Documents;
  private reversals = 0;
  private readonly reversalKeys: string[] = [];
  private resynced = 0;
  private resyncedAtMs: number | null = null;
  /** The last tick at which a member of the replica was under a threshold watch. */
  private lastWatchTick = -Infinity;
  /**
   * THE GROUND AHEAD (`drain`): the shortest time to the ground of a watched member that is coming down on it,
   * s of the island's time, as the island's own watch measures it (the clearance of its lowest probe over its
   * speed, at least 1 m/s); null when no watched member is closing on the ground within the rules' `time.watchGroundTime`.
   * And the clearance of every member at the last advance (a member is closing when it has less now).
   */
  private groundAhead: number | null = null;
  private clearances = new Map<string, number>();
  private clearancesBefore = new Map<string, number>();
  /** Vessels the server told were removed, each with the tick it said so at (the server's stream tells an owner aboard the island twice; a vessel born after that tick under the same id is another: `wasRemoved`). */
  private readonly removed = new Map<string, number>();
  private resyncsAsked = 0;
  /**
   * A REQUEST FOR THE ISLAND THAT STANDS (the lead's ruling 2 on review 2's finding 3: a need is asked until it is answered):
   * the island it was asked of, its reason, when it was last sent and by when an island must have come (`deadlineMs`), and how
   * many times it was sent. AT MOST ONE STANDS; an island that enters answers it (`entered`); its deadline passed, it is sent
   * again with a back-off that doubles to `RESYNC_DEADLINE_MAX_MS` (`resyncDue`); a `rateLimited` of the gateway's seat window
   * moves the deadline to when the window lets it be sent again. Null: none stands.
   */
  private resyncStanding: { reason: ResyncReason; why: string; atMs: number; deadlineMs: number; tries: number } | null = null;
  /** A NEED OF THE ISLAND NOT YET SENT: one that arose while the link was not up (asked when it is, `resyncDue`). Needs that arise while a request stands are folded into it (its answer is a fresh island: it serves them). */
  private resyncKept: { reason: ResyncReason; why: string } | null = null;
  /** Needs of the island (every one the replica or the session raised), those folded into a request that stood, those kept while the link was down, the requests sent again after their deadline, and those held for the seat window (`seatSends`). */
  private readonly resyncCounts = { needs: 0, folded: 0, kept: 0, reasked: 0, windowed: 0 };
  private readonly resyncReasons: string[] = [];
  private readonly bytes: NetStats['bytes'] = { island: 0, near: 0, relevant: 0, other: 0 };
  private readonly messageCounts: Record<string, number> = {};
  private readonly countBytes: boolean;
  private readonly countHandles = {
    ids: new Map<string, number>(),
    handleOf(s: string): number {
      let h = this.ids.get(s);
      if (h === undefined) this.ids.set(s, (h = this.ids.size + 1));
      return h;
    },
  };
  /** Events of the server of a tick the picture has not reached yet, in the order they came (`showDue`). */
  private readonly eventsWaiting: { tick: number; atMs: number; event: SimEvent }[] = [];
  /**
   * WHAT THE SERVER SAID PROVISIONALLY, AND WHAT CLEARS IT (the universe's 39fdadd1). An
   * event of the server says `provisional` until the call that made it is durable. AN EVENT IS DURABLE ONCE A
   * `durable` MESSAGE THAT ARRIVES AFTER IT NAMES ITS TICK OR A LATER ONE: by the order of arrival, not by
   * comparing its tick with the largest durable tick heard (an event of a command applied where the island
   * stood carries a tick the session was told durable BEFORE the event; and the server says `durable` again
   * with the same tick when that call's row is durable: a `durable` whose tick is not larger is news).
   * `provisionalOpen`: the events that said it, in the order they arrived, until such a `durable` clears them or
   * a fresh island takes them back (`takeBack`); `shown`: the view was given it. `durableHeard`: the tick of the
   * newest `durable`. What the link store states as the durable tick is `durablePresented`.
   */
  private provisionalOpen: { tick: number; event: SimEvent; shown: boolean }[] = [];
  private durableHeard: number | null = null;
  private readonly provisionalCounts = { told: 0, cleared: 0, takenBack: 0, saidTakenBack: 0 };
  private feedSeq = 0;
  /** Islands of the server that could not be read, in a row (`unreadable`: the first is asked for again, the second ends the session). */
  private unreadEnters = 0;
  /** The session has ended and says so (`end`): how, and the word the shell shows; null: it flies. */
  private ended: { state: 'takenOver' | 'incompatible'; reason: string } | null = null;
  private heldFlag = false;
  /**
   * The last corrections of what was drawn, oldest first: the scheduler's time, the tick drawn, the largest
   * move of a member and the move of the pilot's own vessel, m, and what arrived (`Correction.causes`).
   */
  readonly correctionLog: { atMs: number; tick: number; size: number; allowed: number; own: number; causes: readonly string[]; wreck: boolean }[] = [];
  /** A request for a lower rate whose clock has not come: the display holds at the tick it was stamped with (U7). */
  private stopAt: (Asked & { tick: number }) | null = null;
  /** A rate request on its way (the same one is not sent again). */
  private rateAsked: (Asked & { warpIndex: number }) | null = null;
  /** A request that takes the pilot's vessel out of its island onto the directory's rails (a rate above the physics warp, a warp to a tick, a jump), until its clock has come or it was refused. */
  private railsAsked: Asked | null = null;
  /** How many `clock` messages of the pilot's own clock have arrived. */
  private ownClocks = 0;
  /** THE DRAIN (`drain`): how far the picture has been let fall back from the lead, ms of up-time, and the scheduler's time it was last moved at. */
  private drainMs = 0;
  private drainAtMs: number | null = null;
  private readonly drainUnderWatch: boolean;
  /** The lead the last goal was made with, before the drain, ms (`goalTick`). */
  private leadNowMs = 0;
  /** THE STAND (`stand`): the option; the tick the picture stands at before a foreseen outcome (null: it does not), when that stand began, and the count, the time in all and the longest, ms. */
  private readonly holdForeseen: boolean;
  private standTick: number | null = null;
  private standSinceMs = 0;
  /** When a command the server answered was first seen waiting for the server's frame of its tick (`answeredOverdue`); null: none waits. */
  private answeredSinceMs: number | null = null;
  private readonly stands = { count: 0, totalMs: 0, longestMs: 0 };
  /** The scheduler's time of the last `advance` (null: none yet), and whether the frames wait for the island a returning hidden tab asked for. */
  private lastAdvanceMs: number | null = null;
  private awaitingIsland = false;
  /** The directory up-time at which the link was last lost (null: it is up and the pilot's clock was stated since), and the scheduler's time at which the session was online again. */
  private lostAtUpMs: number | null = null;
  /** The server said goodbye before the link went, and how long the picture runs on after this loss, ms. */
  private goodbye = false;
  private runOnMs = 0;
  private backAtMs: number | null = null;
  /**
   * The link was lost while the pilot's clock ran above the physics warp ('lost'), and the pilot's clock has
   * been stated again since, or was slowed there by somebody else ('stated'): the display then goes back to the tick that clock stands at
   * (`standBack`). The replica keeps its ring meanwhile (`PredictingReplica.holdRing`).
   */
  private cruiseLost: 'lost' | 'stated' | null = null;
  /** The server answered a detach and no seat was taken since: the pilot is between ships (`seated`). */
  private detached = false;
  /** They were put on their feet, and the island that has them so is still to come. */
  private standsNext = false;
  /** How often the display of a cruise went back to the server's held tick after a lost link, and by how many ticks it stayed ahead when the ring did not reach (0: it never did). */
  private cruiseStoodBack = 0;
  private cruiseLeftAhead = 0;
  /** The flight's named places, and the lift-off the mission time counts from with the vessel it is of (`setFlight`). */
  private surfaceTargets: SurfaceTarget[] = [];
  private liftoff: { vesselId: string | null; ut: number } | null = null;
  /** The pilot's craft and the tick it states it joined its vessel at: goes back by what the vessel came home by, and by nothing else that takes the picture back. */
  private ownJoined: { vesselId: string; craftId: string; joinedTick: number } | null = null;
  /** The picture went back, and the pilot's craft has not been seen since. */
  private cameBack = false;
  /** Ticks by which the ship records of before a home-coming state the lift-off too late: until the server's next. */
  private recordsAhead = 0;

  constructor(opts: NetSessionOptions) {
    this.defs = opts.defs;
    this.link = opts.link;
    this.client = opts.link.client;
    this.driver = opts.link.driver;
    this.net = opts.link.stores;
    this.stores = this.net;
    this.census = opts.link.census;
    this.scheduler = opts.link.scheduler;
    this.rules = withPeople(this.net.rules.get(), opts.defs);
    this.accountId = opts.link.accountId;
    this.countBytes = opts.countBytes ?? false;
    this.drainUnderWatch = opts.drainUnderWatch ?? true;
    this.holdForeseen = opts.holdForeseen ?? true;
    this.system = createBodySystem(opts.defs);
    this.frames = new BodyFrames(this.system, opts.terrain, {}, this.rules.expiry.lostDistance);
    this.policy = new TerrainPolicy(opts.terrain);
    this.regions = new GroundRegions(opts.terrain, (id) => this.frames.info(id).radius);
    this.standing = new Standing({ defs: opts.defs, terrain: opts.terrain, slot: (entry, k) => this.link.viewing.slot(entry, k) });
    this.homes = new PageHomes({ defs: opts.defs, terrain: opts.terrain, slot: (entry, k) => opts.link.viewing.slot(entry, k) });
    this.deps = { defs: opts.defs, system: this.system, terrain: opts.terrain, rules: this.rules, policy: this.policy, settlements: (id, revision) => this.towns.body(id, revision), homes: this.homes };
    // (THE SERVER'S SCHEDULE IS ON THE STREAM: protocol 9's `stepped` records, which every server this session can be
    // seated by sends - one of protocol 8 is refused at the hello. The replica's settled ticks follow it: request
    // contact-docking-6; the host's stream since universe-directory's 261948cd.)
    this.ownBody = ownBodyFor({ accountId: this.accountId, deps: this.deps, island: () => this.replica.island });
    this.others = new OthersOnFoot({ accountId: this.accountId, deps: this.deps, island: () => this.replica.island, clock: () => this.clockNow(), word: (id, presence) => this.people.word(id, presence) });
    const onFeet = {
      step: (tick: number): void => (this.ownBody.step(tick), this.others.step()),
      back: (tick: number, sent: boolean): void => (this.ownBody.back(tick, sent), this.others.back(tick)),
      judge: (key: PersonKeyMessage): void => this.ownBody.judge(key),
    };
    this.replica = new PredictingReplica(this.deps, this.accountId, { ringTicks: Math.round((opts.ringSeconds ?? 1) * TICKS_PER_SECOND), tailTicks: Math.round((opts.tailSeconds ?? 6) * TICKS_PER_SECOND), ...(opts.ringStride !== undefined ? { ringStride: opts.ringStride } : {}), ...(opts.copier ? { copier: opts.copier } : {}), foresee: this.holdForeseen, followSchedule: true, frameOf: (n) => this.frameOf(n), canonicalCut: opts.canonicalCut ?? true, ownBody: onFeet });
    this.oneself = new Oneself({
      accountId: this.accountId, defs: opts.defs, frames: this.frames, homes: this.homes, town: (ref, tick) => this.towns.partAt(ref, tick), rules: () => this.rules.person, island: () => this.replica.island,
      aside: (tick) => this.ownBody.offset(tick), before: (tick) => this.ownBody.before(tick), callsignOf: (id) => this.callsignOf(id),
      entry: (id) => [...opts.link.people.entries.values()].find((e) => e.id === id) ?? null,
    });
    this.plan = new Planning(this.frames);
    this.plan.onPatches = () => this.stopForBurn();
    this.documents = new Documents({ now: () => this.scheduler.now(), makers: makersFor(opts.defs), small: opts.small ?? false, inUse: (id) => this.towns.inUse(id), want: (docs) => this.client.want(docs), arrived: (kind, id) => {
      if (kind === 'structure') this.near.arrived(id);
      this.touch();
    } });
    this.towns = new Towns({
      documents: this.documents, makers: makersFor(opts.defs), system: this.system, frames: this.frames, island: () => this.replica.island, now: () => this.scheduler.now(), up: () => this.upNow() - this.lag * 1000,
      utOf: (upMs) => { const c = this.liveClock ?? this.clockNow(); return c && utOfTick(tickAt(c, upMs)); },
    });
    this.near = new NearSet({ towns: this.towns, frames: this.frames, policy: this.policy, defs: opts.defs, census: this.census, now: () => this.scheduler.now(), limits: this.rules.limits, clock: () => ({ serverTick: this.serverTick(), rate: this.clockNow()?.rate ?? 1 }), table: opts.link.frames, documents: this.documents, own: (ref) => this.partPlace(ref) });
    this.far = this.near;
    this.people = new PeopleSeen({
      accountId: this.accountId, table: opts.link.frames, places: this.near.places, form: (id) => opts.defs.parts[id]?.form ?? null, rules: () => this.rules.person,
      clock: () => this.clockNow(), upNow: () => this.upNow(), now: () => this.scheduler.now(), gravity: (id, r) => this.frames.info(id).mu / (r * r),
      stands: (ref, s) => this.oneself.stands(ref, s),
    });
    const onlooker = opts.link.watches ? new Onlooker({ near: this.near, frames: this.frames, view: () => this.link.viewing.at, now: () => this.scheduler.now(), clock: () => this.watchedClock() }) : null;
    this.onlooker = onlooker;
    if (onlooker) opts.link.viewing.from = (asked) => onlooker.from(asked);
    this.view = new Presenter(this, opts.renderRoot ?? 'soiBody');
    this.seat = new PilotSeat(this, this.accountId);
    this.inputs = { applyInput: (input) => this.seatInput(input) };
    this.lead = leadParams(this.rules);
    this.ready = new Promise<void>((resolve) => (this.resolveReady = resolve));
    this.commands = this.guarded(this.makeCommands());
    this.universe = this.guarded(opts.link.universe);
    this.planning = createClientPlanning({
      source: this.planningSource(),
      local: opts.planning?.local ?? inProcessProvider(this.system, () => this.scheduler.now()),
      endpoint: opts.planning?.endpoint ?? null,
      cpuScore: opts.cpuScore ?? null,
      now: opts.planning?.now ?? (() => this.scheduler.now()),
    });
    this.comeOff = opts.link.attach(this);
  }

  /**
   * What the planning service reads of this session (`PlanningSource`). A VESSEL is one in view (the island's
   * members and the near tier's craft), stated by its centre-of-mass state at the session's tick; the nodes
   * are the pilot's own plan. A TARGET in view is stated the same way and forecast by the planner; one the
   * session knows from the census alone is stated by THE SERVER'S CHAIN of its entry (its committed coast and
   * forecast: never chained on the client). The target's revision is its census entry's
   * (`CensusEntry.revision`), and the view's own revision of the vessel where no entry names it yet.
   */
  private planningSource(): PlanningSource {
    const inView = (vesselId: string): { vessel: Vessel; bodyId: string; r: Vec3; v: Vec3; revision: number } | null => {
      if (!this.replica.island && !this.onlooker) return null;
      const vessel = this.roster.find((x) => x.id === vesselId);
      const e = vessel ? this.view.entry(vessel) : null;
      if (!vessel || !e || e.heldOffset !== null) return null;
      const com = comOf(e);
      return { vessel, bodyId: e.bodyId, r: com.r, v: com.v, revision: e.revision };
    };
    return {
      ut: () => utOfTick(this.tick),
      rules: () => this.rules,
      linkUp: () => this.net.link.get().state === 'online',
      vessel: (vesselId) => {
        const x = inView(vesselId);
        return x ? { bodyId: x.bodyId, r: x.r, v: x.v, revision: x.revision, nodes: x.vessel === this.active ? this.plan.nodes : [] } : null;
      },
      target: (target) => {
        if (target.kind === 'body') return this.defs.bodies[target.id] ? { plan: { kind: 'body', id: target.id }, revision: 0 } : null;
        const id = target.kind === 'vessel' ? target.id : target.vesselId;
        const entry = this.census.get().get(id) ?? null;
        const x = inView(id);
        if (x) return { plan: { kind: 'state', id, bodyId: x.bodyId, r: { ...x.r }, v: { ...x.v } }, revision: entry ? entry.revision : x.revision };
        if (!entry || entry.patches.length === 0) return null;
        return { plan: { kind: 'chain', id, headUt: utOfTick(entry.headTick), patches: entry.patches.map((p) => ({ bodyId: p.bodyId, conic: p.conic, tStart: utOfTick(p.fromTick), tEnd: utOfTick(p.toTick) })) }, revision: entry.revision };
      },
      pad: (site, pad) => {
        const def = this.defs.sites[site];
        if (!def || !def.pads.some((p) => p.id === pad)) return null;
        const where = padLocationOf(def, pad);
        return { bodyId: def.bodyId, latitude: (where.latDeg * Math.PI) / 180, longitude: (where.lonDeg * Math.PI) / 180, elevation: typeof where.padElevation === 'number' ? where.padElevation : 0 };
      },
      hasBody: (bodyId) => this.defs.bodies[bodyId] !== undefined,
      inFrame: (patches) => this.view.root.patchesInFrame(patches),
    };
  }

  /**
   * END THE SESSION FOR GOOD (the contract's `FlightSession.dispose`). It comes off its link, which goes on for the
   * page and for the next flight, drops the replica with its ring and its inputs, and
   * LETS GO OF EVERY TERRAIN HOLD it has (`TerrainProvider.release` of every slot of its policy): the next
   * session over the same provider is refused nothing for what this one held. Whoever waits for a seat or an
   * answer is answered that the session ended. Idempotent. After it `snapshot`, `peek`, `advance`,
   * `setControls` and every command throw "the session was disposed"; what was measured (`netStats`,
   * `correctionLog`) can still be read.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.standing.dispose();
    this.comeOff();
    this.scheduler.clearTimer(this.burnStop.timer);
    this.scheduler.clearTimer(this.unseen);
    this.eventsWaiting.length = 0;
    this.planning.dispose();
    this.replica.dispose();
    this.near.clear();
    this.documents.clear();
    this.policy.dropAll();
    this.regions.dispose();
    this.inputOwn.clear();
    this.commandOwn.clear();
    this.commandAnswered.clear();
    this.droppedMarked.clear();
    this.settings.clear();
    this.predicted.clear();
    this.told.clear();
    this.offsets.clear();
    this.roster = [];
  }

  private live(): void {
    if (this.disposed) throw new Error(DISPOSED);
  }

  /** The commands of the session, each refusing with the one sentence once the session was disposed. */
  private guarded<T extends object>(commands: T): T {
    const out: Record<string, unknown> = {};
    for (const [name, f] of Object.entries(commands)) {
      out[name] =
        typeof f === 'function'
          ? (...args: unknown[]): unknown => {
              this.live();
              return (f as (...a: unknown[]) => unknown)(...args);
            }
          : f;
    }
    return out as T;
  }

  // ------------------------------------------------------------------------------- host of the view

  get island(): Island {
    const island = this.replica.island;
    if (!island) throw new Error('NetSession: no island yet (await `ready` before the first snapshot)');
    return island;
  }

  /** False for one who only looks on: there is none to wait for, and all that is seen is near. */
  get hasIsland(): boolean {
    return this.onlooker === null;
  }

  get tick(): number {
    return this.onlooker ? this.onlooker.tick : this.replica.tick;
  }

  /** What to look at from here on. Whoever is aboard something sees what surrounds them, whatever is said here. */
  look(view: View): void {
    this.live();
    this.link.viewing.look(view);
    this.touch();
  }

  /** The page is hidden, or shown again. A session that only looks on is left meanwhile. */
  away(on: boolean): void {
    this.live();
    if (on) this.letGo();
    this.link.away(on);
    if (!on && this.latched.throttle > 0) this.lookedAt = 'awaits';
    if (!on && this.client.phase === 'online' && this.replica.islandNumber !== null) {
      // (Nothing was said of the island meanwhile.)
      this.missed = true;
      if (!this.nothingLeft) this.islandOnItsWay('the page was hidden');
    }
  }

  /** The server sends the island whole without being asked: it is waited for like one that was asked for. `stand`: and the picture with it. */
  private islandOnItsWay(why: string, stand = false): void {
    const now = this.scheduler.now();
    this.resyncStanding = { reason: 'ring', why, atMs: now, deadlineMs: now + RESYNC_DEADLINE_MS + (this.client.clock ? this.client.clock.rttMs : 0), tries: 1 };
    this.awaitingIsland ||= stand;
  }

  /**
   * NOBODY'S HANDS ARE ON THE CONTROLS FROM HERE, AND NO FRAME COMES THAT COULD SAY SO: the server would hold the last push for as long
   * as the line stands. What springs back does it now, before the page may be stopped; a throttle stays where it was left.
   */
  private letGo(): void {
    this.latched = { ...NEUTRAL_CONTROLS, translate: { ...NEUTRAL_CONTROLS.translate }, throttle: this.latched.throttle };
    this.oneself.letGo();
    if (this.ended === null && this.client.phase === 'online') this.stateHand();
  }

  touch(): void {
    this.stateSerial++;
  }

  relimit(): void {
    this.touch();
  }

  private burnStop: { timer: TimerHandle | null; asked: number } = { timer: null, asked: Infinity };
  private unseen: TimerHandle | null = null;

  /** The next planned burn that a warp on the pilot's own clock ends for. Whoever shares the clock is not stopped by the plan of one. */
  private burnAhead(): WarpEvent | null {
    const c = this.clockNow();
    if (!c || (c.kind !== 'private' && c.kind !== 'live') || (c.kind === 'private' && c.members.some((m) => m.accountId !== this.accountId)) || this.view.empty) return null;
    return this.plan.nodeEvent(this.view.subject());
  }

  /** The server knows no plan: it is asked to stop the clock before the burn when that is near. By a timer: a tab that is hidden has no frames. */
  private stopForBurn(): void {
    const b = this.burnStop;
    this.scheduler.clearTimer(b.timer);
    b.timer = null;
    const c = this.clockNow();
    if (this.disposed || this.ended !== null || this.railsAsked || !c || c.rate <= PHYSICS_WARP_RATE) return;
    const ahead = this.burnAhead();
    if (!ahead) return;
    const stop = Math.floor(ahead.ut * TICKS_PER_SECOND);
    // (A clock that stops at something earlier is planned again there, and says so.)
    if (c.untilTick !== null && c.untilTick <= stop) return;
    const ms = ((stop - tickAt(c, this.upNow())) * 1000) / (c.rate * TICKS_PER_SECOND);
    if (ms > BURN_STOP_MS) b.timer = this.scheduler.setTimer(ms - BURN_STOP_MS, () => this.stopForBurn());
    else if (this.timeRequest(ms > 0 ? { kind: 'warpTo', tick: stop } : { kind: 'setRate', warpIndex: 0 }).ok) b.asked = ms > 0 ? stop : this.replica.tick - 1;
  }

  /** While a burn is under way that ends by itself, the session goes on without frames, and has its turn when the end can be told to the server. */
  private flyUnseen(): void {
    this.scheduler.clearTimer(this.unseen);
    this.unseen = null;
    if (this.disposed || this.ended !== null || !this.plan.endsItself || this.view.empty) return;
    const cut = this.plan.cutIn(this.view.subject(), Infinity) ?? Infinity;
    const ms = ((cut - this.stampRoom() + 1) * 1000) / (Math.max(1, this.clockNow()?.rate ?? 1) * TICKS_PER_SECOND);
    this.unseen = this.scheduler.setTimer(ms > 0 ? Math.min(ms, UNSEEN_MS) : UNSEEN_MS, () => {
      // (The end of the burn goes over this line: a hidden page keeps it until then.)
      this.driver.enter((s) => s.needed());
      this.advance(0);
      this.flyUnseen();
    });
  }

  /**
   * A live lever above the physics warp ends the warp, as a `LocalSession`'s does: the session asks for 1x
   * stamped with the displayed tick (U7), once until that is answered. The lever itself goes out when the
   * vessel is in an island again (`cruising`).
   */
  liveInput(): void {
    if (!this.cruising() || this.rateAsked?.warpIndex === 0) return;
    this.timeRequest({ kind: 'setRate', warpIndex: 0 });
  }

  /**
   * ABOVE THE PHYSICS WARP THE PILOT'S VESSEL IS NO ISLAND'S ("only an attended vessel above
   * 4x is held by the directory; its island is materialised when the rate request drops to 4x or below, before
   * any control input is accepted"; U7). The server takes no lever and no command of the seat there: a command
   * is answered "Not aboard a vessel in flight", a lever sample is dropped. So the session gives none: no
   * lever is sampled, sent or applied to the island it still holds, and a seat command is refused here with
   * the reason. True from the moment a request that leads there is sent (its answer is a round trip away, and
   * the server stops taking inputs when it applies it) until a clock at or below the physics warp has come.
   * (Found by the entry over the wire: a roll lever given at 10x was applied to the replica and by no server,
   * the craft was drawn 8 mm off in the first frames of its island and for two seconds after, and every
   * refused navball reference was a restore of a rails state at 100x.)
   */
  private cruising(): boolean {
    if (this.railsAsked) this.settleRate();
    if (this.railsAsked) return true;
    const c = this.clockNow();
    return c !== null && c.rate > PHYSICS_WARP_RATE;
  }

  /**
   * THE REPLICA HOLDS ITS SERVER'S RATE (request netcode-client-9 as 27d08111 changed it): under the canonical cut an island
   * on rails lands on the grid of ITS rate (the control interval times it), which is its own state, told by its host with
   * every plan of its clock at the clock's tick then (`tick0`), CARRIED to the replica as every input (protocol 10). The
   * clock message comes before it: the pilot's clock as the server stated it is told to the replica as the input it foretells
   * (`PredictingReplica.clockRate`) whenever it comes and whenever an island is sent - the carried input, when it is heard, is
   * the authority. Above the physics warp the vessel is no island's and nothing is carried: the island the session keeps on
   * rails lands on the grid of the cruise's rate by this word alone (30 landings a second of real time at 10,000,000x, where a
   * grid of the island's last rate would be 300 million).
   */
  private tellRate(): void {
    const c = this.clockNow();
    // (Protocol 11: a pending change of rate is the announcement of the `rate` input stamped at its tick, told with the word.)
    if (c) this.replica.clockWord(c.tick0, c.rate, c.pending);
  }

  refresh(): void {
    // (Nothing of hers in view - her first seat not applied yet, a seat the island refused: `SeatState` - has no subject.)
    if (this.view.empty) return;
    this.plan.ensurePatches(this.view.subject());
  }

  /** True while the replica may not move: it needs ground that is not in memory (the clock stands, as a `LocalSession`'s). */
  get held(): boolean {
    return this.heldFlag;
  }

  terrainPending(): Promise<void> | null {
    this.keepGround();
    return this.replica.terrainPending() ?? this.regions.pending('craft');
  }

  /**
   * The ground that the next step of the player's craft, or of the player on their feet, reads is in: they may move. What only a
   * forecast reads may still be on its way.
   */
  mayMove(): boolean {
    this.keepGround();
    if (this.replica.terrainHeld() || this.regions.pending('craft') !== null) return false;
    // (Whoever stands on a thing is carried by it.)
    const frame = this.onFoot ? this.oneself.onFoot()?.frame : undefined;
    const at = frame?.kind === 'body' ? this.oneself.over() : null;
    return at === null || !this.defs.bodies[at.bodyId]!.terrain || this.policy.isFinalAt(at.bodyId, at.dir);
  }

  /** The place under the craft that is flown, near the ground, or under the player on their feet, or under whoever looks on; null = none. */
  whereabouts(): { bodyId: string; dir: Vec3 } | null {
    if (this.onlooker) return this.onlooker.over(REGION_CEILING);
    if (this.onFoot) return this.oneself.over();
    if (this.view.empty || !this.replica.island) return null;
    const s = this.view.subject();
    return s.present && v3.len(s.r) < this.frames.info(s.bodyId).radius + REGION_CEILING ? { bodyId: s.bodyId, dir: quat.rotateInv(this.frames.orientAt(s.bodyId, s.ut), v3.normalize(s.r)) } : null;
  }

  /** The ground round the craft that is flown and round where it is predicted to come down. */
  private keepGround(): void {
    if (this.onFoot) return this.regions.keep('craft', this.oneself.over());
    if (this.view.empty || !this.replica.island) return;
    this.regions.keep('craft', this.whereabouts());
    const s = this.view.subject();
    const impact = s.present ? this.plan.impactMarker() : null;
    this.regions.keep('impact', impact && { bodyId: impact.bodyId, dir: dirFromLatLon(impact.latitude, impact.longitude) });
  }

  terrainRefusal(): TerrainRefusal | null {
    return this.replica.island ? this.replica.island.terrainRefusal() : null;
  }

  blocks(): HostBlocks {
    const clock = this.clockNow();
    const rate = clock ? clock.rate : 1;
    // (The replica's tick: an island that holds no member stands where the replica stood, never lower - review 2's finding 11.)
    const myTick = this.tick;
    const liveTick = this.liveClock ? tickAt(this.liveClock, this.upNow()) : myTick;
    const offset = myTick - liveTick;
    const index = Math.max(0, WARP_LEVELS.findIndex((x) => x === rate));
    const maxRate = this.ownClock ? this.ownClock.maxRate : 1;
    let maxIndex = 0;
    for (let i = 0; i < WARP_LEVELS.length; i++) if (WARP_LEVELS[i]! <= maxRate) maxIndex = i;
    const refusal = this.terrainRefusal();
    // (A clock that stands with its start stated is the restart's: flights in progress wait for their pilots.)
    const wait = clock && clock.rate === 0 && clock.pending ? Math.max(1, Math.ceil((clock.pending.upMs - this.upNow()) / 1000)) : null;
    const held = this.heldFlag ? (refusal ? terrainRefusalText(refusal) : TERRAIN_LOADING) : wait !== null ? `Waiting for the other pilots: ${wait} s at most` : null;
    const limit = held !== null ? { kind: 'held' as const, text: held, vesselIds: [], accountIds: [] } : (clock?.limitedBy ?? null);
    const time: TimeView = {
      myTick,
      liveTick,
      rate: this.heldFlag ? 0 : rate,
      maxRate,
      limitedBy: limit,
      relation: clock && (clock.kind === 'live' || Math.abs(offset) < TICKS_PER_SECOND) ? 'live' : offset > 0 ? 'ahead' : 'behind',
      offset,
      clockId: clock ? clock.id : null,
      clockKind: clock ? clock.kind : 'private',
      members: clock ? clock.members : [],
      proposals: clock ? clock.proposals : [],
      offers: this.ownClock ? this.ownClock.offers : [],
    };
    return {
      time,
      warp: { index, factor: rate, maxIndex, limitedBy: limit ? limit.text : null, onRails: this.onlooker ? rate > PHYSICS_WARP_RATE : !this.island.mustIntegrate() },
      // (A network session flies no scenario: no objectives are on the wire, and the lobby has none.)
      scenario: null,
      surfaceTargets: this.surfaceTargets,
      terrain: { finalAt: (bodyId, dir) => this.policy.isFinalAt(bodyId, dir), pending: this.policy.pending() !== null, incompleteQueries: 0 },
      milestones: [],
      // (A craft that ended is a flight that is over: the HUD offers the way back on it, as after a failed mission.)
      mission: { failed: this.ownGone, failureReason: this.ownGone ? (this.ownEnd !== null ? (OWN_END_WORDS[this.ownEnd] ?? LOST) : LOST) : null, crewAlive: !this.ownGone },
      cheatCounter: 0,
      liftoffUt: this.recordedLiftoff() ?? (this.liftoff !== null && this.liftoff.vesselId === this.activeId ? this.liftoff.ut : null),
    };
  }

  /** Where the mission time of the pilot's vessel counts from as its ship record states it (`ShipRecord.liftoffTick`): null until the first record after the lift-off, which the session saw itself (`liftoff`). */
  private recordedLiftoff(): number | null {
    if (this.activeId === null) return null;
    for (const ship of flyableShips(this.net)) if (ship.vesselId === this.activeId) return ship.liftoffTick != null ? utOfTick(ship.liftoffTick - this.recordsAhead) : null;
    return null;
  }

  /**
   * WHAT THE APP KNOWS OF THE FLIGHT AND THE WIRE DOES NOT CARRY. `surfaceTargets`: the named places of the
   * landing panel and of `Readouts.landingTarget` (the pad the craft was launched from and its site's recovery
   * zones, a landing point the player chose: `buildSurfaceTargets` of src/sim/nav makes a scenario's). Empty
   * until given. `liftoffUt`: where the mission time of the pilot's vessel counts from. The session sets it itself
   * at the vessel's `clampsReleased`; of a craft taken over in flight its ship record states it (`recordedLiftoff`).
   * A key that is absent keeps what the session holds.
   */
  setFlight(facts: { surfaceTargets?: readonly SurfaceTarget[]; liftoffUt?: number | null }): void {
    if (facts.surfaceTargets !== undefined) this.surfaceTargets = facts.surfaceTargets.map((t) => ({ ...t }));
    if (facts.liftoffUt !== undefined) this.liftoff = facts.liftoffUt === null ? null : { vesselId: this.activeId, ut: facts.liftoffUt };
    this.touch();
  }

  // ------------------------------------------------------------------------------------- the clock

  private upNow(): number {
    return this.link.upNow();
  }

  /**
   * The pilot's clock as the server last stated it (her own, else the live one), IN FORCE NOW: a pending change of rate whose
   * up-time has come (protocol 11, `ClockState.pending`) is read as the schedule anchored at it - its tick, its up-time, its
   * rate - until the server states the clock again. With no pending change: the word as it came.
   */
  private clockNow(): ClockState | null {
    const c = this.ownClock ? this.ownClock.clock : this.liveClock;
    return c === null ? null : inForce(c, this.upNow());
  }

  /** The server's tick now (fractional), and the tick the replica is drawn at: the lead ahead of it, never past `untilTick`. */
  private serverTick(): number {
    const c = this.clockNow();
    return c ? tickAt(c, this.upNow()) : this.replica.tick;
  }

  private goalTick(): number {
    const c = this.clockNow();
    if (!c) return this.replica.tick;
    if (!this.leadSet && this.client.clock) {
      this.leadMs = initialLead(this.client.clock.rttMs, this.lead);
      this.leadSet = true;
    }
    let lead = Math.min(this.leadMs, WIRE_CONSTANTS.maxPredictionMs);
    // UNTIL THE SERVER HAS REPORTED A MARGIN the clock estimate is good only to half the round trip of its best
    // sample (a burst of probes that all met a stall is off by up to half the stall), and a stamp beyond
    // clock(up) + roundTripAllowance is DROPPED by the gateway, silently: the lever would be applied here and
    // nowhere else. The lead is held to the allowance less that uncertainty: a first input can then be late
    // (a re-time), never beyond the window.
    if (!this.marginSeen && this.client.clock) lead = Math.max(0, Math.min(lead, this.lead.capMs - this.client.clock.rttMs / 2 - 1000 / TICKS_PER_SECOND));
    // ON RAILS ABOVE THE PHYSICS WARP NOTHING IS PREDICTED: the vessel is no island's (it cruises on the
    // directory's rails), no lever is stamped, and the server's promise about `untilTick` (U10: it only shortens
    // to a tick not yet displayed) is about the schedule at the up-time, not about a client that draws ahead of it.
    if (c.rate > PHYSICS_WARP_RATE) lead = 0;
    else {
      this.leadNowMs = lead;
      lead -= this.drain(lead);
    }
    // A LOST LINK HOLDS THE PICTURE where the ship was last seen, a moment after the loss (`LOST_RUN_ON_MS`): what the
    // page would go on drawing is no longer anything the server has said. The server may be away itself, and its
    // clock stands then; or it flies the ship on without her pilot. In a cruise the picture holds at once (the
    // schedule would carry it on by days). It goes on with the island the server sends (`entered`), in a cruise
    // with the pilot's clock, or a second after the session is back when neither comes.
    let up = this.upNow();
    if (this.lostAtUpMs !== null) {
      if (this.backAtMs !== null && this.scheduler.now() - this.backAtMs > LOST_HOLD_AFTER_MS) {
        this.lostAtUpMs = null;
        // (The server never stated the pilot's clock again: it did not notice the gap, and there is no tick to go back to.)
        if (this.cruiseLost === 'lost') this.endCruiseLoss();
      } else up = Math.min(up, this.lostAtUpMs + (c.rate > PHYSICS_WARP_RATE ? 0 : this.runOnMs));
    }
    // (The schedule at the lead's up-time: across a pending change, the new rate from it.)
    let t = tickAt(c, up + lead);
    if (this.stopAt || this.rateAsked || this.railsAsked) this.settleRate();
    if (this.stopAt) t = Math.min(t, this.stopAt.tick);
    return t;
  }

  private endCruiseLoss(): void {
    this.cruiseLost = null;
    this.replica.holdRing = false;
  }

  /**
   * A SOCKET LOST IN A CRUISE, THE WAY BACK (the acceptance: "the clock holds at the last stamped tick"). The
   * server holds the pilot's clock where the VESSEL's committed head stood when it found the socket gone
   * (U16), which is a durable batch and a way of the wire before the tick the display had reached: half a
   * second of a 10,000,000x cruise, 6.0e8 ticks, 58 days of the universe. The clock that comes with the
   * resume says so, and the display goes back to it ONCE: the replica restores the state of its ring at or
   * before that tick (the ring is held for the length of the outage) and stands there on its rails. Nothing
   * is counted as a correction and nothing reads RESYNCED: no state the server sent was wrong, the display had
   * run on a schedule the server took back. When the ring does not reach (a session that was given no frame
   * in the second before the loss) the display stays ahead, as it did before, and `netStats().cruise` says
   * by how much.
   */
  private standBack(): void {
    const c = this.clockNow();
    this.endCruiseLoss();
    if (!c || !this.replica.island) return;
    const tick = Math.ceil(tickAt(c, this.upNow()) - 1e-9);
    if (this.replica.tick - tick <= CONTROL_TICK_STEPS) return;
    if (!this.replica.standAt(tick)) {
      this.cruiseLeftAhead = this.replica.tick - tick;
      return;
    }
    this.cruiseStoodBack++;
    this.stopAt = null;
    this.lag = 0;
    this.plan.patchesDirty = true;
    this.afterAdvance();
  }

  /**
   * THE DRAIN UNDER A THRESHOLD WATCH (the lead's decision of 2026-12-03 on the crash picture; ARCHITECTURE
   * 6.4: "the outcome arrives with the server's event ... because a threshold watch has already drained the
   * lag"). The replica never decides a threshold outcome: a craft that breaks is held whole until the server
   * says what broke, and a picture that runs the lead ahead of the server shows it whole for the lead plus the
   * way back (a quarter of a second at 150 ms), then the wreck somewhere else. So while a member that is not
   * held on the ground is under the island's threshold watch (within two seconds of the ground, a part near a
   * limit: both sides arm it at the same tick), the picture is let fall back from `lead` ahead of the server's
   * clock to ONE WAY AND A CONTROL TICK BEHIND it, where an outcome has arrived when the picture comes to its
   * tick: the craft neither stands nor jumps. A second after the last watch it runs back up.
   *
   * SMOOTHLY: the picture's rate changes by at most `DRAIN_RATE` (one fifth). At that rate the whole lead and
   * the way back of a 300 ms link (400 ms) are gone inside the two seconds the ground watch arms before
   * contact; a fall that comes a fifth slower for two seconds reads as weight, a rate that halves reads as a
   * stutter. A watch that arms later than that (a collision out of nowhere) leaves the rest as the stand.
   *
   * THE SHAPE (builder 6, after the fall was LOOKED AT in Chrome: at a fifth from the moment the watch armed
   * the drain was over in half a second to a second and a half, the picture went back to full rate, and the
   * fall gained a third of its speed in 0.4 s JUST BEFORE THE GROUND). A HARD LANDING DOES NOT SPEED UP BEFORE
   * IT HITS: while a watched member is coming down on the ground, what is left of the drain is spread over the
   * time it has left to the ground (`groundAhead`, the island's own measure, read again in every frame), so
   * the picture runs at ONE rate from the moment the watch arms to the contact: 0.94 at 0 ms, 0.87 at 150 ms,
   * a fifth slower at 300 ms (the cap: what a watch armed late cannot spread is drained at a fifth, as
   * before). A fall that gathers speed is drained a little faster towards its end and a descent that brakes a
   * little slower: the rate never steps. Without a ground ahead (the first seconds off a pad, peak heating, a
   * canopy, a collision ahead) nothing says how long there is: at a fifth, and the last of it over
   * `DRAIN_TAIL_MS`, a ramp back to full rate and not a step. UNDER A WATCH THE PICTURE STAYS WHERE IT WAS
   * DRAINED TO; the lead comes back `DRAIN_HOLD_SECONDS` after the watch has ended, at a tenth
   * (`DRAIN_BACK_RATE`: a wreck, or a rocket two seconds off its pad, that runs a fifth fast is seen).
   *
   * THE LEVERS KEEP THEIR STAMPS: an input is stamped with the tick the lead gives, which now lies `stampAhead`
   * ticks after the tick the replica stands at; the replica's island holds it in its queue until it comes
   * there, as the server's does. What the pilot pays is that a lever is SEEN to act the drained time later
   * (217 ms at 150 ms) in the seconds of a watch; nothing is shown ahead of the server there anyway
   * (`mayPredict`). Returns the drain, ms.
   */
  private drain(lead: number): number {
    const now = this.scheduler.now();
    const dt = this.drainAtMs === null ? 0 : Math.max(0, now - this.drainAtMs);
    this.drainAtMs = now;
    const island = this.replica.island;
    let target = 0;
    // (Over how long what is left is taken, ms of real time: the tail, or the time to the ground.)
    let over = DRAIN_TAIL_MS;
    if (this.drainUnderWatch && island && this.client.phase === 'online') {
      const hold = TICKS_PER_SECOND * DRAIN_HOLD_SECONDS;
      if (this.replica.tick - this.lastWatchTick <= hold) {
        target = this.drainWhole(lead);
        // (The ground ahead of a member that is under the watch NOW: the time it has left, on the pilot's clock.)
        if (this.groundAhead !== null && this.replica.tick - this.lastWatchTick <= CONTROL_TICK_STEPS) {
          const c = this.clockNow();
          over = Math.max(dt, (this.groundAhead * 1000) / (c && c.rate > 0 ? c.rate : 1));
        }
      }
    }
    // (Never slower than `DRAIN_END_RATE`: a ramp ends, and the picture stands exactly where it is meant to.)
    const left = target - this.drainMs;
    if (left > 0) this.drainMs += Math.min(left, Math.min(DRAIN_RATE, Math.max(DRAIN_END_RATE, left / over)) * dt);
    else if (left < 0) this.drainMs += Math.max(left, -Math.min(DRAIN_BACK_RATE, Math.max(DRAIN_END_RATE, -left / DRAIN_TAIL_MS)) * dt);
    return this.drainMs;
  }

  /** THE WHOLE DRAIN: the picture one way and a control tick BEHIND the server's clock (the cadence the server's operations and frames leave at), where what the server decided of a tick has arrived when the picture comes to it; ms back from the lead. */
  private drainWhole(lead: number): number {
    return lead + (this.client.clock ? this.client.clock.rttMs / 2 : 0) + (CONTROL_TICK_STEPS * 1000) / TICKS_PER_SECOND;
  }

  /**
   * THE STAND BEFORE A FORESEEN OUTCOME OF THE PILOT'S OWN CRAFT (the lead's rule after review 1, finding 2; the
   * replica's half is `PredictingReplica.standsBefore`: it looks ahead with the island's own code and does not
   * step into a tick at which the pilot's craft breaks before a frame of the server of that tick is heard).
   * This is what the picture does with it. A stand is THE REST OF THE DRAIN TAKEN AT ONCE: the drain is set to
   * the whole (`drainWhole`), so the picture waits at the tick before the event until the server's clock has
   * passed it by one way and a control tick, which is when the server's word on it is due; and for as long as
   * the replica still stands after that (the frame is late), what the goal runs ahead of the picture is added
   * to the drain, so that the picture goes on FROM WHERE IT STOOD when the word comes and never jumps forward.
   * It stands exactly at its tick (no presentation lag is drawn back from it). WHAT THE PILOT SEES: the craft
   * stops at the last tick it was whole at, for at most the lead and one way and a control tick less what was
   * drained (about 0.2 s at 150 ms and 0.37 s at 300 ms when nothing was drained, nothing when the drain had
   * its two seconds), then the server's outcome at its own tick. Nothing is drawn past the event and nothing is
   * shown that the server has not made (zero reversals: a stand shows no event).
   *
   * GIVEN UP after `STAND_SLACK_MS` beyond the whole drain, and at once when the link is not up: the frame is
   * stalled or lost, and the picture runs on as before the rule (the replica holds the craft at its limits, the
   * outcome arrives as a correction: inside a stall's second, where no line is held).
   *
   * While it stands, and for `DRAIN_HOLD_SECONDS` after, the craft counts as under a watch: the drain stays, and
   * nothing is shown ahead of the server (`mayPredict`).
   */
  private stand(): void {
    const s = this.replica.standing;
    const now = this.scheduler.now();
    if (s === null || s.tick !== this.replica.tick) {
      if (this.standTick !== null) {
        const ms = now - this.standSinceMs;
        this.stands.totalMs += ms;
        this.stands.longestMs = Math.max(this.stands.longestMs, ms);
        this.standTick = null;
      }
      return;
    }
    const whole = this.drainWhole(this.leadNowMs);
    if (this.standTick === null) {
      this.standSinceMs = now;
      this.stands.count++;
      // What is left of the drain is taken at once: the picture is where the server's word reaches it in time.
      this.drainMs = Math.max(this.drainMs, whole);
    }
    this.standTick = s.tick;
    this.lastWatchTick = this.replica.tick;
    // (Still wanted further: it stands, and what the goal is ahead by is drain.)
    const c = this.clockNow();
    const ahead = this.goalTick() - this.replica.tick;
    if (ahead > 0) this.drainMs += (ahead * 1000) / ((c && c.rate > 0 ? c.rate : 1) * TICKS_PER_SECOND);
    if (this.drainMs > whole + STAND_SLACK_MS || this.client.phase !== 'online') this.replica.letGo();
  }

  /**
   * How many ticks after the tick the replica stands at an input given now is stamped: one, and the drain (`drain`). OF A PICTURE
   * THAT HAS FALLEN BEHIND (it stands, or its first frame after a long one is yet to be flown), as many as the server's clock has
   * gone on: an island at rest is behind that clock itself and would take a stage at the old tick, seconds before the throttle
   * that was opened with it.
   */
  private stampAhead(): number {
    const c = this.clockNow();
    const ahead = 1 + Math.ceil((this.drainMs * (c ? c.rate : 1) * TICKS_PER_SECOND) / 1000);
    // (A link that is back knows the server's time again with its first probe. A lower rate that was asked for takes the clock back to the tick on screen.)
    if (c === null || c.rate <= 0 || c.rate > PHYSICS_WARP_RATE || this.client.phase !== 'online' || this.client.clock === null || this.stopAt !== null || this.standTick !== null) return ahead;
    const now = Math.ceil(tickAt(c, this.upNow() + this.leadNowMs) - 1e-9);
    return this.onTime(this.replica.tick + ahead, now) ? ahead : now - this.replica.tick;
  }

  /** The most ticks after the tick the replica stands at that the server still takes an input for, when it arrives there. */
  private stampRoom(): number {
    const { clock } = this.client;
    const rate = this.clockNow()?.rate ?? 1;
    const way = ((clock ? clock.rttMs / 2 - STAMP_SPARE_MS : 0) * TICKS_PER_SECOND * rate) / 1000;
    return Math.floor(this.serverTick() + way + this.rules.time.roundTripAllowance * TICKS_PER_SECOND * Math.max(1, rate)) - STAMP_SPARE_TICKS - this.replica.tick;
  }

  // ------------------------------------------------------------------------------------ the frame

  advance(realDt: number, onControlTick?: () => void): void {
    void realDt;
    this.live();
    // (A session that ended flies nothing more: the picture stands where it was the server's, `end`.)
    if (this.ended !== null) return;
    if (this.onlooker) return this.lookOn(this.onlooker);
    if (!this.replica.island) return;
    this.expirePredictions();
    this.forgetLostInputs();
    this.showDue();
    // A RETURNING HIDDEN TAB: "rebuilds its replica from a fresh IslandEnter, never by
    // fast-forward". No frame was asked for longer than the replica's ring holds (the tab was hidden: no
    // animation frame comes, while the session layer's timers keep the socket, the pings and the latched
    // levers alive): the island is asked for, and nothing is stepped until it has come.
    const nowMs = this.scheduler.now();
    const away = this.lastAdvanceMs !== null ? nowMs - this.lastAdvanceMs : 0;
    this.lastAdvanceMs = nowMs;
    if (away > HIDDEN_MS && !this.cruising() && this.client.phase === 'online' && !this.nothingLeft) {
      // (Folded into a request that stands: its island answers this need too, and the frames wait for it.)
      this.askResync(`no frame for ${(away / 1000).toFixed(1)} s (the tab was hidden): older than the replica's ring`);
      this.awaitingIsland = this.resyncStanding !== null;
    }
    // (A request that stands is sent again past its deadline; a need kept while the link was down is asked now: `resyncDue`.)
    this.resyncDue();
    if (this.awaitingIsland) {
      if (this.resyncStanding !== null && this.client.phase === 'online') return this.handWhileStanding();
      this.awaitingIsland = false;
    }
    // (The picture stands before a foreseen outcome only while the server can say what became of it.)
    this.replica.foresee = this.holdForeseen && this.client.phase === 'online';
    const was = this.weighed();
    this.took(this.replica.advance(this.replica.tick, this.scheduler.now()), nowMs - away + (this.lag * 1000) / Math.max(1, this.clockNow()?.rate ?? 1));
    this.countUnseen(was);
    if (this.replica.needsResync) this.askResync();
    if (this.cruiseLost === 'stated' && this.client.phase === 'online') this.standBack();
    if (this.near.prune(this.scheduler.now())) this.touch();
    this.documents.ask();
    let goalF = this.goalTick();
    let goal = Math.ceil(goalF - 1e-9);
    let budget = MAX_TICKS_PER_ADVANCE;
    this.heldFlag = false;
    while (this.replica.tick < Math.max(goal, this.replica.floorTick) && budget > 0) {
      const island = this.replica.island;
      if (this.replica.terrainHeld()) {
        this.heldFlag = true;
        break;
      }
      const integrating = island.mustIntegrate();
      // (The replica's tick: where an island that holds no member stands, `PredictingReplica.tick`.)
      const before = this.replica.tick;
      const control = before % CONTROL_TICK_STEPS === 0;
      const onTime = this.onTime(before, goalF);
      if ((control || !integrating) && onTime) {
        this.controlTick(onControlTick);
        this.keepGround();
        // (A request for a lower rate made in this turn holds the display where it was stamped, U7: this frame goes no further.)
        if (this.stopAt && this.stopAt.tick < goalF) {
          goalF = Math.max(before, this.stopAt.tick);
          goal = Math.ceil(goalF - 1e-9);
        }
      }
      // (The control tick may have changed what must be integrated: the throttle was opened.)
      // (An input queued in this control tick is executed by the island at the next tick: the pilot's next turn comes after it.)
      // (On rails and too far behind the aim for a turn: to the tick before the aim first; the turn there is stamped with the aim.)
      const now = this.replica.island;
      const end = Math.max(goal, this.replica.floorTick);
      const next = now.mustIntegrate() || this.queuedAt === before ? before + 1 : onTime ? end : Math.max(before + 1, end - 1);
      const qStart = this.view.present ? this.seat.beforeStep(control) : null;
      this.took(this.replica.advance(next, this.scheduler.now()));
      const stepped = this.replica.tick - before;
      if (stepped === 0) {
        this.heldFlag = this.replica.terrainHeld();
        break;
      }
      budget -= stepped;
      this.stepCount += stepped;
      this.afterAdvance();
      if (this.view.present) {
        this.seat.afterStep(stepped === 1 ? qStart : null);
        this.seat.afterAdvance();
      }
    }
    if (this.heldFlag || this.lostAtUpMs !== null) this.handWhileStanding();
    this.showDue();
    this.answeredOverdue();
    this.stand();
    // (A picture that stands before a foreseen outcome stands AT its tick: nothing is drawn back from it.)
    this.lag = this.standTick !== null ? 0 : Math.max(0, Math.min(1 / TICKS_PER_SECOND, (this.replica.tick - goalF) / TICKS_PER_SECOND));
    this.flyUnseen();
  }

  /**
   * A COMMAND THE SERVER ANSWERED THAT WAITS FOR THE SERVER'S FRAME OF ITS TICK (`PredictingReplica.confirm`: a
   * command that is not shown before the server is shown when the server's island has made it, and the answer is
   * given when the command is queued). The frame comes with the stream. When it is overdue (`EVENT_WAIT_MS` since
   * a command was first seen waiting; a link that is not up; an island whose stream to this session has ended)
   * the command is shown where its answer said, as before the rule.
   */
  private answeredOverdue(): void {
    if (!this.replica.answeredWaiting) {
      this.answeredSinceMs = null;
      return;
    }
    const now = this.scheduler.now();
    if (this.answeredSinceMs === null) this.answeredSinceMs = now;
    if (now - this.answeredSinceMs < EVENT_WAIT_MS && this.client.phase === 'online') return;
    this.replica.showAnswered();
    this.answeredSinceMs = null;
  }

  /**
   * A lever sample the server has not acknowledged `INPUT_LOST_MS` and a round trip after it was sent, with the
   * link up, never steered anything there (the gateway drops a sample it cannot place, and says nothing): it
   * is taken out of the replica (a replay without it), and the levers are stated again at the next control tick.
   */
  private forgetLostInputs(): void {
    if (this.inputOwn.size === 0 || this.client.phase !== 'online') return;
    const now = this.scheduler.now();
    const limit = INPUT_LOST_MS + (this.client.clock ? this.client.clock.rttMs : 0);
    for (const [seq, sent] of this.inputOwn) {
      if (sent.ackedAtMs !== null) {
        // (Acknowledged: kept for a drop that can still come, which is before its stamp has passed on the server.)
        if (now - sent.ackedAtMs > limit) this.inputOwn.delete(seq);
        continue;
      }
      if (now - sent.atMs <= limit) continue;
      this.inputOwn.delete(seq);
      this.replica.refuse(sent.own);
      this.inputsLost++;
      this.sentHand = null;
    }
  }

  /**
   * THE PILOT'S TURN IS TAKEN WHERE ITS STAMP CAN STILL BE ON TIME. The replica stands at the tick the session
   * aims at (the server's clock plus the lead) in every frame but one that catches up: the first frame with an
   * island the server made a way of the wire ago, a frame that came late. The control ticks such a frame steps
   * through lie in the server's past by the time anything stamped with them arrives; a lever sampled there is
   * applied late by the server, the replica has flown on it meanwhile, and every pose that arrives until the
   * answer is a correction (the entry over the wire: a command stamped 75 ticks behind in the first frame of an
   * island at 4x; a lever stamped ten ticks behind on a coasting craft reached the server as its island stood
   * AT the stamp, was applied there at once where the replica had queued it and made a step for it, and the
   * two were different islands from then on). So the turn is given only at a tick no more than the margin the
   * lead aims for (one control tick of up-time) and a tick behind the aim: an island that is integrated steps
   * on to the next control tick that is, one that coasts is first brought to the tick before the aim. What the
   * earlier control ticks of such a frame would have sampled is the same latched lever.
   */
  private onTime(tick: number, goalF: number): boolean {
    const c = this.clockNow();
    if (!c || c.rate <= 0) return true;
    return ((goalF - tick) * 1000) / (c.rate * TICKS_PER_SECOND) <= this.lead.targetMarginMs + 1000 / TICKS_PER_SECOND;
  }

  /**
   * The control tick the replica stands at: the pilot's turn, then the levers go out stamped with this tick. While the
   * link is down nobody has a turn: no lever reaches the server, the picture obeys none the server has not, and a
   * pilot that is a program would steer by a picture nobody vouches for. Levers moved meanwhile are kept (`latched`)
   * and stated at the first turn after the link is back.
   */
  private controlTick(onControlTick?: () => void): void {
    const tick = this.replica.tick;
    if (this.lastControlTick === tick) return;
    const turn = this.lastControlTick < 0 ? CONTROL_TICK_STEPS : Math.max(CONTROL_TICK_STEPS, tick - this.lastControlTick);
    this.lastControlTick = tick;
    this.syncRoster();
    if (this.client.phase !== 'online') return;
    onControlTick?.();
    this.stateHand(turn);
  }

  /**
   * WHERE THE PICTURE STANDS THE SHIP FLIES ON (the ground under it is not read yet, a fresh island is awaited, a link that is back
   * has not brought one), and nothing is stepped that would give the hands their turn. They go out all the same, once a control
   * tick of the wall's time: a stage fired meanwhile lights engines on the server, and its clamps hold for want of a throttle
   * that was open on the pilot's screen.
   */
  private handWhileStanding(): void {
    if (this.client.phase !== 'online' || this.firstLevers === 'awaited' || this.cruising()) return;
    const now = this.scheduler.now();
    if (now - this.handStatedAtMs < (CONTROL_TICK_STEPS * 1000) / TICKS_PER_SECOND) return;
    this.handStatedAtMs = now;
    if (this.replica.island?.seatOf(this.accountId) != null) this.stateHand();
  }

  /**
   * The hand goes out if it is another than the last that went, stamped as an act given now is (`stampAhead`). `turn`: at a control tick,
   * that many ticks after the last one; only there is the end of a planned burn looked for.
   */
  private stateHand(turn: number | null = null): void {
    const tick = this.replica.tick;
    const place = this.detached ? null : this.oneself.place();
    if (place === null || (place.station !== 0 && (!this.view.present || this.activeId === null))) return;
    // (No lever above the physics warp: a live one asks for 1x, and goes out with the first turn in the island.)
    if (this.cruising()) {
      const l = this.latched;
      if (l.throttle > 0 || l.pitch !== 0 || l.yaw !== 0 || l.roll !== 0 || l.translate.x !== 0 || l.translate.y !== 0 || l.translate.z !== 0) this.liveInput();
      return;
    }
    const island = this.replica.island!;
    const seat = island.seatOf(this.accountId);
    if (seat !== null && seat.vesselId !== this.activeId) return;
    if (seat !== null && this.lookedAt !== null) {
      if (this.lookedAt === 'awaits') return;
      this.lookedAt = null;
      if (seat.controls.throttle === 0 && this.latched.throttle > 0) {
        this.plan.shutLever();
        this.latched.throttle = 0;
      }
    }
    // (A ship that is taken up again flies with her engines as they run, until her pilot has said otherwise.)
    if (seat !== null && this.firstLevers === 'awaited') this.latched = { ...NEUTRAL_CONTROLS, translate: { ...NEUTRAL_CONTROLS.translate }, throttle: seat.controls.throttle };
    // (The end of a planned burn is told to the server as soon as it takes it, stamped with the tick it is due at. One that lies further
    // ahead and before the next turn is given now for as late as it goes, when that is nearer to it than the next turn.)
    const ahead = this.stampAhead();
    const room = Math.max(ahead, this.stampRoom());
    const due = seat === null || turn === null ? null : this.plan.cutIn(this.view.subject(), Math.max(room + 1, (room + ahead + turn) / 2));
    const stampAt = due === null ? ahead : Math.max(ahead, Math.min(room, Math.round(due)));
    if (due !== null) {
      this.plan.shutLever();
      this.latched.throttle = 0;
    }
    const hand = this.oneself.handOf(place) ?? (seat && this.handOf({ kind: 'controls', controls: this.latched, sasHold: this.holdWanted }));
    if (hand === null) return;
    // (What the island holds for these hands is what was last sent: a seat that was resumed, an island that was sent again.)
    if (seat !== null) this.sentHand ??= this.handOf({ kind: 'controls', ...seat.hand });
    if ((seat === null || this.firstLevers !== 'due') && this.sentHand !== null && this.sentHand.station === hand.station && sameBytes(this.sentHand.bytes, hand.bytes)) return;
    this.sentHand = hand;
    const seq = this.client.inputs.next;
    const own = `i${++this.ownSeq}`;
    // Queued in the replica's island for the next tick, as the server's island will hold it: that tick is its stamp.
    // (With the link down it goes when that is back, before the button it was stated for, and the picture obeys it when the server has.)
    const online = this.client.phase === 'online';
    const input: OwnInput = { kind: 'controls', vesselId: place.vesselId, station: hand.station, controls: hand.controls };
    // (Not before the one that went last: a button sends the hand stamped for now while a late picture stands behind, and the next turn lies before that.)
    const stamp = online ? this.replica.ownInput(own, input, this.client.inputs.stampOf(tick + stampAt) - tick) : this.replica.ownPending(own, input, ahead);
    if (stamp === null) return;
    if (seat !== null) this.firstLevers = 'said';
    if (online) this.queuedAt = tick;
    this.inputOwn.set(seq, { own, atMs: this.scheduler.now(), ackedAtMs: null });
    this.driver.enter((s) => s.input(hand.station, hand.bytes, stamp));
    this.touch();
  }

  /** The pilot's levers as the station they sit at takes them, by its profile, and as they go out. Null: there is nothing to steer at it. */
  private handOf(word: Extract<SeatWord, { kind: 'controls' }>): { station: number; controls: Controls; bytes: Uint8Array } | null {
    const input = this.replica.island!.inputOf(this.accountId, word, { tick: 0, seq: 0 });
    if (input.kind !== 'controls' || input.station === 0) return null;
    const profile = [...controlProfiles(this.defs).values()].find((p) => p.number === input.controls.profile)?.def;
    if (profile === undefined || input.controls.values.length !== profile.channels.length) return null;
    const out = new Uint8Array(MAX_CONTROLS_BYTES);
    return { station: input.station, controls: input.controls, bytes: out.slice(0, packControls(profile, input.controls.values, out)) };
  }

  /** The seat's own inputs (`PilotSeat.input`): the hold goes with the next levers; a reference or a command goes out stamped now. */
  private seatInput(given: IslandInput): InputReceipt {
    const tick = this.replica.tick;
    const input = this.replica.island?.wordOf(given) ?? null;
    const vesselId = this.activeId;
    if (input === null || vesselId === null) return { appliedTick: tick, accepted: false, reason: 'not an input of the seat' };
    if (input.kind === 'controls') {
      this.holdWanted = input.sasHold ? { ...input.sasHold } : null;
      return { appliedTick: tick + 1, accepted: true };
    }
    // (Above the physics warp the seat's own duties wait as the pilot's commands do: the navball's reference is given again when the vessel is in an island.)
    if (this.cruising()) return { appliedTick: tick, accepted: false, reason: CRUISING };
    const taken = (r: CommandResult): InputReceipt => (r.ok ? { appliedTick: tick, accepted: true } : { appliedTick: tick, accepted: false, reason: r.reason });
    if (input.kind === 'reference') {
      // A PILOT WHO IS NOT AT THE HELM OF THE VESSEL GIVES IT NO REFERENCE (builder 9, found by two pilots in one island): the
      // island refuses it 'Not at the helm' at its tick, so the seat, which gives it again whenever the seat's reference is
      // not the navball's, gave it every control interval for as long as she sat aboard; and AN INPUT THAT COMES DUE MAKES
      // THE SERVER'S ISLAND STEP at its tick where it would advance on rails, which no other pilot's replica is told of:
      // theirs advanced on rails, a step short each time (step counts and part temperatures not the server's).
      // (Judged as the island judges it, request contact-docking-23: at the member HER SEAT is in, whatever vessel the seat's input states.)
      const island = this.replica.island;
      const seat = island !== null ? island.seatOf(this.accountId) : null;
      if (island !== null && island.member(seat !== null ? seat.vesselId : vesselId)?.pilot !== this.accountId) return { appliedTick: tick, accepted: false, reason: 'Not at the helm' };
      return taken(this.press(input, true));
    }
    return taken(this.press(input.command, true));
  }

  /** What an advance of the replica changed of the session's view of it. */
  private afterAdvance(): void {
    this.syncRoster();
    // (A member held on the ground, clamped to its pad or asleep, meets no threshold: the watch that counts is of what moves.)
    const before = this.clearances;
    const now = this.clearancesBefore;
    now.clear();
    let ahead = Infinity;
    for (const m of this.replica.island!.members) {
      const v = m.vessel;
      now.set(v.id, v.groundClearance);
      if (!m.thresholdWatch || m.mode === 'landed') continue;
      this.lastWatchTick = this.replica.tick;
      // (Coming down: less clearance than at the last advance. The time to the ground is the watch's own measure.)
      const was = before.get(v.id);
      if (was !== undefined && v.groundClearance < was) ahead = Math.min(ahead, Math.max(0, v.groundClearance) / Math.max(v3.len(v.aero.airVelocity), 1));
    }
    this.clearancesBefore = before;
    this.clearances = now;
    // (The ground arms the watch `time.watchGroundTime` before contact: a ground further off did not arm it, and whatever did is not waited for.)
    this.groundAhead = ahead <= this.rules.time.watchGroundTime ? ahead : null;
    for (const f of this.replica.takeFrameChanges()) {
      if (!this.view.present) continue;
      if (this.view.follow()) this.touch();
      this.seat.frameChanged(f.fromBodyId, f.toBodyId);
    }
    const replans = this.replica.takeReplans();
    if (this.activeId !== null && replans.includes(this.activeId)) this.plan.patchesDirty = true;
    // A craft that is integrated (under thrust, in the air) leaves its conic all the time: the plan is made again
    // at the cadence a LocalSession has (every `PATCH_REFRESH_STEPS` steps), here on the tick grid.
    if (this.view.present && this.replica.tick % PATCH_REFRESH_STEPS === 0 && this.view.focus().mode !== 'rails') this.plan.patchesDirty = true;
    this.showDue();
    this.emitPredicted();
    this.touch();
    this.revision++;
  }

  /** A frame of a session that only looks on: the time goes by and what is near moves. */
  private lookOn(onlooker: Onlooker): void {
    this.showDue();
    // (While the line is down nothing is known of anything: the picture stands as it was.)
    const before = onlooker.tick;
    if (!onlooker.advance()) return;
    this.link.viewing.say();
    this.keepGroundBelow(onlooker);
    this.stepCount = onlooker.tick;
    this.revision++;
    // (What burns leaves its conic all the time; what coasts is measured anew with every sample, and once a second is enough.)
    const every = (this.active?.throttle ?? 0) > 0 ? PATCH_REFRESH_STEPS : TICKS_PER_SECOND;
    if (Math.floor(onlooker.tick / every) !== Math.floor(before / every)) this.plan.patchesDirty = true;
    this.near.prune(this.scheduler.now());
    this.documents.ask();
    const unnamed = onlooker.unnamed(this.roster, this.scheduler.now());
    if (unnamed !== null) this.driver.enter((s) => s.lookupNames(unnamed.vessels, unnamed.accounts));
    this.lag = onlooker.lag;
    this.touch();
  }

  /**
   * The ground below whoever looks on. No island holds it for them: the body is asked for while they are high, whichever it is, and
   * near the ground all there is of that, as under a craft.
   */
  private keepGroundBelow(onlooker: Onlooker): void {
    const at = onlooker.over(REGION_CEILING, GROUND_LEAD);
    this.regions.keep('craft', at);
    const { policy } = this;
    const { terrain } = this.deps;
    if (at === null || !this.defs.bodies[at.bodyId]!.terrain) {
      for (const slot of [GROUND_BELOW, BODY_BELOW]) if (policy.stateOf(slot) !== null) policy.drop(slot);
      return;
    }
    const { bodyId, dir, ahead, height } = at;
    policy.hold(BODY_BELOW, bodyId, false);
    if (policy.stateOf(BODY_BELOW) === 'refused') policy.retry(BODY_BELOW);
    const low = terrain.bodyLoaded(bodyId, dir) && height < terrain.stableHeightAt(bodyId, dir, BELOW_BAND) + (terrain.stableSurfaceBoundAt(bodyId, dir, BELOW_BAND) ?? 0) + this.rules.terrain.requestRadarAltitude;
    if (low) policy.follow(GROUND_BELOW, bodyId, this.frames.info(bodyId).radius, dir, ahead);
    else if (policy.stateOf(GROUND_BELOW) !== null) policy.drop(GROUND_BELOW);
  }

  /** What is drawn for one who only looks on, and the vessel followed. */
  private syncWatched(onlooker: Onlooker): void {
    const drawn = this.near.drawn(() => false);
    const followed = onlooker.subject(drawn);
    if (followed !== this.active || drawn.length !== this.roster.length || drawn.some((v, i) => v !== this.roster[i])) {
      if (followed !== this.active) this.plan.patchesDirty = this.plan.stageInfoDirty = true;
      this.roster = drawn;
      this.active = followed;
      this.activeId = followed?.id ?? null;
      this.touch();
    }
    const bodyId = followed === null ? onlooker.bodyId() : null;
    if (bodyId !== null && this.view.root.follow(bodyId)) this.touch();
  }

  /** The clock of what is looked at, as far as the line says it. */
  private watchedClock(): { id: string; tick: number; rate: number } | null {
    const c = this.client.phase === 'online' && this.client.clock !== null ? this.clockNow() : null;
    return c && { id: c.id, tick: tickAt(c, this.upNow()), rate: c.rate };
  }

  /** The roster and the pilot's vessel are the replica's members as they are NOW (a restore makes new vessel objects). */
  private syncRoster(): void {
    if (this.onlooker) return this.syncWatched(this.onlooker);
    const island = this.replica.island;
    if (!island) return;
    const members = island.members;
    // A member that LEFT the island (a spent stage that fell behind, a craft that flew out of reach) is in view
    // from here on as a vessel of the near tier: the object the replica held is its structure, and it stands
    // where it left until a sample of the tier names it. (A replay makes the departure again: the same id.)
    const departures = this.replica.takeDepartures();
    for (const d of departures) if (d.reason === 'left' && d.vesselId !== this.activeId) this.near.know(d.vessel, d.bodyId, Math.round(d.ut * TICKS_PER_SECOND), this.scheduler.now());
    // (Between ships the view stays with the craft that was left: a seat the held island still states is not taken.)
    const seat = this.detached ? null : island.seatOf(this.accountId);
    this.syncSeat(island, seat);
    this.syncFeet(island);
    const id = seat ? seat.vesselId : this.activeId;
    if (id !== this.activeId && id !== null) {
      this.activeId = id;
      this.sentHand = null;
      this.plan.patchesDirty = true;
      this.plan.stageInfoDirty = true;
    }
    // THE PILOT IS IN ANOTHER VESSEL, AND THE VIEW IS TOLD (`activeVesselChanged`), AS A LocalSession TELLS IT (contact-
    // docking's 2206abb1): when her vessel was ABSORBED by a hard dock (the server's `docked` names it: her vessel is
    // the assembly from there), when she is seated in a piece while the vessel she sat in goes on without her (an
    // undock that leaves the assembly's vessel to the other craft: she is in her own craft again, under the id the
    // snapshots knew; the server's `undocked` names her piece among the NEW ones, and the vessel she sat in goes on
    // under the other craft's id - builder 9, found by the first hard dock flown over the wire), and when she took
    // another seat. NOT when her vessel merely has another id (the piece she
    // sits in keeps her through an undock and is named for its craft; the base of a dock keeps her and is named
    // for the assembly): there the snapshots name the new id and nothing is told. Said after the event that made
    // it so: a change whose `docked` has not been shown yet waits for it (at most `EVENT_WAIT_MS`).
    if (this.activeId !== this.toldActive && this.activeId !== null && island.member(this.activeId) !== null) {
      const previous = this.toldActive;
      const moved = previous !== null && (this.seatTaken || island.member(previous) !== null || this.absorbed.has(previous) || this.undockedInto.has(`${previous}\n${this.activeId}`));
      const now = this.scheduler.now();
      if (previous !== null && !moved && this.activeChangedAtMs === null) this.activeChangedAtMs = now;
      if (previous === null || moved || now - (this.activeChangedAtMs ?? now) >= EVENT_WAIT_MS) {
        if (moved) this.view.push({ type: 'activeVesselChanged', ut: utOfTick(island.tick), vesselId: this.activeId, previousVesselId: previous! });
        this.toldActive = this.activeId;
        this.activeChangedAtMs = null;
        this.seatTaken = false;
      }
    }
    // THE PILOT'S OWN CRAFT IS GONE (review 1, finding 6): the replica's island no longer
    // holds it (an operation of the server ended it: the island names the departure with its NEXT advance, not
    // with the one that applied the operation), or the server said `vesselRemoved` of it (whatever the replica
    // still holds: the session does not depend on the stream's last operation). THE SEAT FOLLOWS: the view has
    // lost its vessel (`seated` false: the snapshot names no active vessel, levers and seat commands are given to
    // nobody), what stays in view is where the craft was (the wreck's place, no parts), and the pilot can take
    // another seat: a spawn or an attach that is answered with one is aboard again.
    const held = this.activeId !== null ? island.member(this.activeId) : null;
    const m = held !== null && this.wasRemoved(held) ? null : held;
    const unapplied = seat === null && (this.seatAsked !== null || this.seatRefused !== null);
    if (m && !(unapplied && this.seatRefused !== null)) {
      if (this.active !== m.vessel) {
        this.active = m.vessel;
        this.touch();
      }
      this.ownTimes(m.vessel);
      this.activeRevision = m.revision;
      this.ownGone = false;
      this.ownEnd = null;
      if (!this.view.present) this.view.regain();
    } else if (unapplied) {
      // A SEAT THE SERVER ANSWERED THAT THE ISLAND HAS NOT APPLIED (`SeatState` 'awaiting', 'refused'): NO CRAFT OF HERS ENDED,
      // and nothing is told the view as lost. She sits in no vessel the island holds: nothing of hers is in view (a vessel
      // she sat in before stays in view only while the island holds it as she left it).
      const was = this.active !== null ? island.member(this.active.id) : null;
      const keep = was !== null && this.seatRefused === null ? was.vessel : null;
      if (this.active !== keep) {
        this.active = keep;
        this.touch();
      }
    } else if (this.view.present && this.activeId !== null && this.active !== null) {
      this.view.lose(departures.find((x) => x.vesselId === this.activeId) ?? this.departureOfOwn(island, held !== null ? held.vessel : this.active));
      this.view.keepWreck();
      this.ownGone = true;
      this.plan.stageInfoDirty = true;
      // (Her island's stream ends with what ended the craft, without a frame: what the replica holds of it is all there is.)
      this.replica.streamEnds();
      this.touch();
    }
    // THE ROSTER: the island's members, then the near tier's vessels that are no member. WHILE THE PILOT SITS IN THE
    // ISLAND the server's operations say what is in it, and the roster is the replica's members as they are (a
    // weld is the welded piece's `remove` AND the other's `replace`: both or neither, never the event alone).
    // ONCE HER CRAFT IS GONE the stream of that island ends (with the operation that ended it, or a control tick
    // after), and what the replica still holds of the wreck is told no further
    // operation: there a member the server said is removed (`vesselRemoved`: the owner is told the fate of her
    // pieces on the reliable stream) is not drawn, whatever the replica holds: not the one-part wreck of the
    // craft itself (review 1, finding 6), nor a piece of it that the server has ended since.
    const drawn = !this.ownGone || this.removed.size === 0 ? members : members.filter((x) => !this.wasRemoved(x));
    const near = this.near.drawn((id) => island.member(id) !== null);
    let same = drawn.length + near.length === this.roster.length && drawn.length === this.rosterMembers;
    if (same) for (let i = 0; i < drawn.length; i++) if (drawn[i]!.vessel !== this.roster[i]) same = false;
    if (same) for (let i = 0; i < near.length; i++) if (near[i] !== this.roster[drawn.length + i]) same = false;
    if (!same) {
      if (drawn.length !== this.rosterMembers) this.plan.stageInfoDirty = true;
      this.roster = [...drawn.map((x) => x.vessel), ...near];
      this.rosterMembers = drawn.length;
      this.touch();
    }
  }

  /**
   * THE SEAT THE SERVER ANSWERED, FOLLOWED TO WHAT THE ISLAND MADE OF IT (`SeatState`; the lead's ruling 1 on review 2's
   * finding 1). Its stamp once the replica holds its seat input (`PredictingReplica.seatInput`: in the island's queue, or
   * carried). While the server's frames have not passed the stamp the seat is the replica's prediction like everything it
   * holds there (a replay may apply it or refuse it), and the view follows the island as it stands; once they have, IT IS
   * SETTLED: a seat of hers in the island is the server's word, and none is A REFUSAL - she sits in no vessel (`activeId`
   * null: nothing of hers is in view, no lever or command is given), said once by a line of the feed and counted
   * (`NetStats.seatsRefused`), until a spawn or an attach that the island applies seats her again. A seat the island holds
   * for the vessel answered, with no seat input of it in hand, came with the island's bytes (the server's word at its tick).
   */
  private syncSeat(island: Island, seat: ReturnType<Island['seatOf']>): void {
    if (seat !== null) this.seatRefused = null;
    const asked = this.seatAsked;
    if (asked === null) return;
    if (asked.stamp === null) {
      const s = this.replica.seatInput(this.accountId);
      if (s !== null && (s.vesselId === asked.vesselId || (asked.craftId !== null && s.craftId === asked.craftId))) asked.stamp = s.tick;
      else if (seat !== null && (seat.vesselId === asked.vesselId || (asked.craftId !== null && seat.craftId === asked.craftId))) {
        this.seatAsked = null;
        return;
      }
    }
    if (asked.stamp === null || this.replica.heardTick <= asked.stamp || island.tick <= asked.stamp) return;
    this.seatAsked = null;
    if (seat !== null) return;
    this.refuseSeat(asked.vesselId, asked.stamp);
  }

  /**
   * Whoever is on their feet follows no vessel: the picture is where they are, and no craft is theirs to steer. Who sits down has the
   * craft from there on, with its levers as they stand.
   */
  private syncFeet(island: Island): void {
    const onFoot = !this.detached && this.seatAsked === null && this.oneself.onFoot() !== null;
    if (onFoot !== this.onFoot) {
      this.onFoot = onFoot;
      this.sentHand = null;
      this.oneself.moved();
      if (onFoot) {
        if (this.activeId !== null) this.plan.clear();
        this.activeId = this.active = this.toldActive = this.activeChangedAtMs = null;
        this.ownGone = false;
        this.ownEnd = this.seatRefused = null;
        this.view.regain();
        this.regions.keep('impact', null);
      } else this.firstLevers = 'awaited';
      this.plan.patchesDirty = this.plan.stageInfoDirty = true;
      this.touch();
    }
    if (onFoot && this.view.root.follow(island.bodyId, island.reference)) this.touch();
  }

  /** A SEAT THE ISLAND REFUSED, SETTLED (`syncSeat`): she sits in no vessel, said once by a line of the feed, counted. */
  private refuseSeat(vesselId: string, tick: number): void {
    this.seatAsked = null;
    this.seatRefused = { vesselId, stamp: tick };
    this.seatsRefused++;
    if (this.activeId === vesselId) this.activeId = null;
    this.feedLine(`Your seat was not taken: the craft you asked for (${vesselId}) had become another vessel (an undock or a dock) before your seat was applied (by tick ${tick}). You sit in no vessel; take a seat again.`, [vesselId], tick);
    this.touch();
  }

  /**
   * AN ISLAND SENT AFTER THE SEAT WAS ASKED FOR, OF ANOTHER ISLAND THAN THE ONE SHE HELD THEN (the island of the craft she asked
   * for, which the server sends her because she is aboard by its directory - before the answer or after it), THAT HOLDS NEITHER
   * HER SEAT NOR ITS INPUT: its island came past the seat's stamp and refused it before its bytes were written, and the bytes are
   * the server's word at their tick - the refusal is settled at once (`refuseSeat`). Judged when such an island enters and when
   * the answer comes. (Found by seatSweep.test: at +66.7 ms on the harness Bob's first island came after its island had refused
   * his seat; on the rig it came before the answer.)
   */
  private seatInFreshIsland(): void {
    const asked = this.seatAsked;
    const island = this.replica.island;
    if (asked === null || asked.stamp !== null || island === null || this.replica.stats.enters <= asked.entersAtAsk || this.replica.islandId === asked.fromIsland) return;
    if (island.seatOf(this.accountId) !== null || this.replica.seatInput(this.accountId) !== null) return;
    this.refuseSeat(asked.vesselId, island.tick);
    this.syncRoster();
  }

  /** THE SEAT AS THE SESSION HOLDS IT NOW (`SeatState`): the island's word where it holds her seat, else the seat answered and what became of it. */
  get seatState(): SeatState {
    if (this.ended !== null) return { kind: 'ended' };
    if (this.detached) return { kind: 'detached' };
    if (this.ownGone && this.activeId !== null) return { kind: 'gone', vesselId: this.activeId };
    const island = this.replica.island;
    const seat = island !== null ? island.seatOf(this.accountId) : null;
    if (seat !== null) return { kind: 'seated', vesselId: seat.vesselId };
    if (this.onFoot) return { kind: 'onFoot' };
    const asked = this.seatAsked;
    if (asked !== null) return asked.stamp !== null && island !== null && island.tick > asked.stamp ? { kind: 'refused', vesselId: asked.vesselId, stamp: asked.stamp } : { kind: 'awaiting', vesselId: asked.vesselId, stamp: asked.stamp };
    if (this.seatRefused !== null) return { kind: 'refused', ...this.seatRefused };
    return { kind: 'none' };
  }

  /**
   * The server said `vesselRemoved` of this member and the member is the vessel it meant: one that was there
   * when it was said. A vessel that CAME INTO BEING AFTER the removal under the same id is another and is drawn
   * (THE PILE, contact-docking's 57c41887: an island welds a piece of debris into the piece it touches, which
   * is a removal of the piece, and may split the weld again a tick later: the piece is back under its id).
   */
  private wasRemoved(m: { vessel: Vessel; bornTick: number }): boolean {
    const at = this.removed.get(m.vessel.id);
    return at !== undefined && m.bornTick <= at;
  }

  /** The departure of the pilot's own craft when the island named none (`syncRoster`): the vessel as the session last held it, where it was. */
  private departureOfOwn(island: Island, vessel: Vessel): Departure {
    const ut = utOfTick(island.tick);
    // (A member the replica still holds is asked where it stands about the body, and what stays in view is a copy of it
    // there: the island goes on stepping its own. One that is gone was put into the body's frame by the island as it left.)
    const state = island.stateOf(vessel.id);
    const last: Vessel = state ? Object.assign(Object.create(Object.getPrototypeOf(vessel) as object) as Vessel, vessel, { r: v3.clone(state.r), v: v3.clone(state.v) }) : vessel;
    const fixed = quat.rotateInv(this.frames.orientAt(island.bodyId, ut), v3.normalize(last.r));
    return { vesselId: last.id, name: last.name, ut, reason: 'destroyed', bodyId: island.bodyId, latitude: Math.atan2(fixed.z, Math.hypot(fixed.x, fixed.y)), longitude: Math.atan2(fixed.y, fixed.x), vessel: last, revision: this.activeRevision };
  }

  snapshot(): SimSnapshot {
    this.live();
    this.syncRoster();
    const s = this.seen(this.view.snapshot(this.lag));
    const { bearers } = this.replica;
    this.offsets.draw(s.vessels, this.scheduler.now(), (id) => (bearers.get(id)?.borne === true ? bearers.get(id)!.frame : null));
    // (On the ships as they are drawn.)
    this.withPeople(s, this.lag, (own) => this.people.snapshot(s, own));
    return this.lockedWhileOnItsWay(this.follow(this.withThings(s)));
  }

  peek(): SimSnapshot {
    this.live();
    this.syncRoster();
    return this.lockedWhileOnItsWay(this.follow(this.withThings(this.withPeople(this.seen(this.view.peek()), 0, (own) => this.people.peek(own)))));
  }

  /** With who looks, when it is nobody who is there. */
  private seen(s: SimSnapshot): SimSnapshot {
    if (this.onlooker) s.viewer = this.onlooker.snapshot(s);
    return s;
  }

  /** With what stands about whoever looks. (So it comes after them: somebody on foot may be far from the ship they came in.) */
  private withThings(s: SimSnapshot): SimSnapshot {
    const about = [...this.standing.at(s), ...this.towns.at(s)];
    if (about.length > 0) s.standing = about;
    else delete s.standing;
    return s;
  }

  /** Everybody about, and the place the player has: `all` are the others as the server told of them, beside the player's own body. */
  private withPeople(s: SimSnapshot, lag: number, all: (own: PersonSnapshot | null) => PersonSnapshot[]): SimSnapshot {
    const there = this.onlooker === null && !this.detached && this.ended === null;
    const own = there ? this.oneself.body(s, lag) : null;
    s.people = all(own);
    const viewer = there ? this.oneself.viewer(s, own) : null;
    if (viewer !== null) s.viewer = viewer;
    return s;
  }

  /** The vessel of the island a craft is part of; null: of none here. */
  vesselOf(craftId: string): string | null {
    return this.replica.island?.members.find((m) => m.vessel.crafts.some((c) => c.craftId === craftId))?.vessel.id ?? null;
  }

  craftsOf(vesselId: string): readonly string[] | null {
    return this.replica.island?.member(vesselId)?.vessel.crafts.map((c) => c.craftId) ?? null;
  }

  /** What a number of the frame table stands for in the own island. */
  private frameOf(index: number): FrameRef | null {
    const island = this.replica.island;
    return index === 0 ? island && { kind: 'orbit', body: island.bodyId } : this.link.frames.ref(index);
  }

  /** Where a part of a craft of the own island stands at the replica's tick, for what stands on it. */
  private partPlace(ref: Extract<FrameRef, { kind: 'part' }>): Drawn | null {
    const island = this.replica.island;
    for (const { vessel } of island?.members ?? []) {
      const at = vessel.crafts.some((c) => c.craftId === ref.craft) ? island!.stateOf(vessel.id) : null;
      const state = at === null ? null : partFrame(vessel, ref, { p: at.r, q: vessel.q, v: at.v, w: vessel.w }, island!.tick);
      if (state !== null) return { bodyId: island!.bodyId, state };
    }
    return null;
  }

  callsignOf(accountId: string): string | null {
    return this.census.callsignOf(accountId) ?? this.net.roster.get().find((e) => e.accountId === accountId)?.callsign ?? null;
  }

  pilotOf(vesselId: string): string | null {
    return this.net.roster.get().find((e) => e.vesselId === vesselId)?.accountId ?? null;
  }

  setControls(inputs: ControlInputs): void {
    this.live();
    if (this.firstLevers === 'awaited') this.firstLevers = 'due';
    this.latched = { pitch: inputs.pitch, yaw: inputs.yaw, roll: inputs.roll, throttle: this.plan.leverAt(inputs.throttle, utOfTick(this.tick)), translate: { ...inputs.translate } };
  }

  setHands(hands: Controls | null): void {
    this.live();
    this.oneself.setHands(hands);
  }

  act(action: string, arg: ActionArg = { kind: 'none' }): CommandResult {
    this.live();
    if (this.ended !== null) return refused(this.ended.reason);
    const { island } = this.replica;
    const place = this.detached ? null : this.oneself.place();
    if (island === null || place === null) return refused('You have no place in the world yet');
    if (this.cruising()) return refused(CRUISING);
    const found = this.oneself.actionOf(place, action, arg);
    if (typeof found === 'string') return refused(found);
    // (What the seat has a word for goes the way of that word: a stage is not fired twice because it was pressed by another name.)
    const command = place.station === 0 ? null : commandOf(place.profile.def, { action: found.index, arg });
    if (command !== null) return this.press(command);
    return this.send(island, { kind: 'act', vesselId: place.vesselId, station: place.station, action: found.index, arg }, { shown: found.now && this.client.phase === 'online', structural: false, kind: action, setting: null });
  }

  // --------------------------------------------------------------------------------- corrections

  /** What the craft weighs before the server's word is taken, and what the burn in hand makes of it afterwards: a lever that came late or not at all there burnt otherwise than was shown. */
  private weighed(): { id: string; kg: number; parts: number } | null {
    return this.active && { id: this.active.id, kg: this.active.mp.mass, parts: this.active.parts.length };
  }

  private countUnseen(was: { id: string; kg: number; parts: number } | null): void {
    if (was && this.view.present && this.active?.id === was.id && this.active.parts.length === was.parts) this.plan.flewUnseen(this.view.subject(), was.kg);
  }

  /** `drawnMs`: when the picture stood at the tick that was put right; it has gone on since. */
  private took(c: Correction | null, drawnMs = this.scheduler.now()): void {
    // (A restore makes a new island of new vessel objects, whether or not what was drawn moved.)
    this.syncRoster();
    this.judged();
    if (!c) return;
    const now = this.scheduler.now();
    const own = this.activeId !== null ? c.offsets.get(this.activeId) : undefined;
    this.correctionLog.push({ atMs: now, tick: c.tick, size: c.size, allowed: c.allowed, own: own ? v3.len(own.move) : 0, causes: c.causes, wreck: c.vesselId !== null && c.wreck.has(c.vesselId) });
    if (this.correctionLog.length > CORRECTION_LOG) this.correctionLog.splice(0, this.correctionLog.length - CORRECTION_LOG);
    // THE WRECK IS NO CORRECTION (the lead's decision of 2026-12-03 on the crash picture): what a threshold
    // outcome of the server moved (the craft that broke, its pieces) is where the server has it, at once. It is
    // not blended out of the place the whole craft was held at, and it is no RESYNCED: the event's own effect
    // says what happened. What else the replay moved is blended and judged as ever.
    let size = 0;
    let worst: string | null = null;
    let jumped: number | null = null;
    for (const [id, off] of c.offsets) {
      if (c.wreck.has(id)) {
        this.offsets.drop(id);
        continue;
      }
      const d = v3.len(off.move);
      if (d > size) {
        size = d;
        worst ??= id;
      }
      // (One's own craft answers one's own hands at once. What others do with theirs is heard late, and theirs gather pace in the picture too.)
      const { pace, ...placed } = off;
      if (this.offsets.add(id, id === this.activeId || !pace ? placed : { ...placed, pace: v3.scale(pace, this.clockNow()?.rate ?? 1) }, drawnMs)) {
        if (d === size && jumped === null) worst = id;
      } else if (jumped === null || d > jumped) {
        jumped = d;
        worst = id;
      }
    }
    if (jumped !== null && worst !== null) {
      // Too far to blend: the craft is where it is, and the HUD says RESYNCED (the event of the
      // contract, with the member that moved most; the count stays in `NetStats.corrections` for the tests).
      this.resynced++;
      this.resyncedAtMs = now;
      this.offsets.clear();
      this.view.push({ type: 'resynced', ut: utOfTick(this.replica.tick), vesselId: worst, size, cause: c.causes.includes('enter') ? 'island' : 'correction' });
    }
    this.plan.patchesDirty = true;
    this.touch();
  }

  /**
   * WHAT BECAME OF THE COMMANDS THE SERVER SAID IT NEVER APPLIED (`commandResult`'s second answer; `PredictingReplica.ownDropped`),
   * as the replica judged them at their settled stamp: a structural command that was shown, applied by her replica's island and
   * taken out is a reversal (shown and it did not happen), counted as one; one that differs is the replica's own count and ask.
   */
  private judged(): void {
    for (const j of this.replica.takeDropped()) {
      const d = this.droppedMarked.get(j.id);
      this.droppedMarked.delete(j.id);
      if (!d || (j.end !== 'out' && j.end !== 'left') || !j.executed || !d.structural || !d.shown) continue;
      this.reversals++;
      if (this.reversalKeys.length < 64) this.reversalKeys.push(`command ${d.kind}: ${d.reason ?? 'dropped'}`);
    }
  }

  /**
   * The replica cannot be reconciled from what it holds: the server is asked for its island (`resync`, protocol 7). A NEED IS
   * ASKED UNTIL IT IS ANSWERED (the lead's ruling 2 on review 2's finding 3): sent at once when none stands and the link is up;
   * FOLDED into the request that stands (the island that answers it is a fresh one, and serves every need of the replica it
   * replaces); KEPT while the link is not up and asked when it is (`resyncDue`). Never dropped uncounted.
   */
  private askResync(why: string = this.replica.needsResync ?? ''): void {
    this.replica.needsResync = null;
    this.resyncCounts.needs++;
    const reason: ResyncReason = why.startsWith('checksum') ? 'checksum' : why.includes("older than the replica's ring") ? 'ring' : why.startsWith('a pose out of the correction bounds') ? 'bound' : 'operation';
    if (this.resyncStanding !== null) {
      this.resyncCounts.folded++;
      return;
    }
    if (this.client.phase !== 'online' || this.replica.islandNumber === null) {
      this.resyncCounts.kept++;
      this.resyncKept ??= { reason, why };
      return;
    }
    this.sendResync(reason, why, 1);
  }

  /** The pilot's ship is lost, and nothing else is in the island held. */
  private get nothingLeft(): boolean {
    return this.ownGone && this.replica.isEmpty;
  }

  /**
   * Whether the island of a lost ship is taken for closed: the server closes it once nobody else flies in it, and says so by no word. SILENCE
   * SAYS NOTHING: of an island in which everything rests or coasts there is nothing to send for as long as it does. But one that is open
   * is sent to whoever asks. What else flew in a closed one is seen from here on as all that is near is, as the server tells it: flown on
   * here it would be where a page that was away left it, and the picture would run after the clock through all that time.
   */
  private islandClosed(asked: { atMs: number; tries: number }): boolean {
    if (!this.ownGone && this.ownEnd === null) return false;
    // (A picture that stands until the answer comes stands no longer than for one. A frame of it since is as good as the answer.)
    if (asked.tries < (this.awaitingIsland ? 1 : 2) || this.heardAtMs >= asked.atMs) return false;
    if (!this.ownGone) this.syncRoster();
    if (!this.ownGone) return false;
    this.resyncStanding = this.resyncKept = null;
    this.replica.closed();
    this.syncRoster();
    return true;
  }

  /**
   * PROTOCOL 7: the `resync` message (the answer is the `islandEnter` of the session's next frame; one for an island or an epoch
   * the session is no longer in is dropped by the shard, the enter of the new one being on its way). The socket stays, and so do
   * the time sync and the subscriptions. The request stands until an island enters or its deadline passes (`resyncDue`): one
   * round trip and `RESYNC_DEADLINE_MS`, doubled at every try to `RESYNC_DEADLINE_MAX_MS` - the gateway admits a `resync`
   * through the account's seat window (two a second), and a request at most every second is inside it.
   */
  private sendResync(reason: ResyncReason, why: string, tries: number): void {
    const island = this.replica.islandNumber;
    if (island === null) return;
    const now = this.scheduler.now();
    // (The seat window is full: the request stands unsent, and is sent when the window has room - `resyncDue` at its deadline.)
    const free = this.link.seatSends.nextFreeAt(now);
    if (free > now) {
      this.resyncCounts.windowed++;
      this.resyncStanding = { reason, why, atMs: now, deadlineMs: free + 1, tries: tries - 1 };
      return;
    }
    this.link.seatSends.admit(now);
    const wait = Math.min(RESYNC_DEADLINE_MAX_MS, RESYNC_DEADLINE_MS * 2 ** (tries - 1)) + (this.client.clock ? this.client.clock.rttMs : 0);
    this.resyncStanding = { reason, why, atMs: now, deadlineMs: now + wait, tries };
    this.resyncsAsked++;
    if (this.resyncReasons.length < 16) this.resyncReasons.push(`tick ${this.replica.tick}: ${tries > 1 ? `(asked again, try ${tries}) ` : ''}${why}`);
    this.driver.enter((s) => s.resync(island, this.replica.epoch, this.replica.tick, reason));
  }

  /**
   * THE REQUEST THAT STANDS AND THE NEED THAT WAS KEPT, LOOKED AT IN EVERY FRAME (`advance`): a request whose deadline has
   * passed with the link up is sent again (`resyncCounts.reasked`; the back-off doubles); a need kept while the link was down
   * is asked once it is up. A request that stood when the link went is sent again when it is back (the session layer's resume
   * sends the island anyway when the server kept the session: its enter answers it first).
   */
  private resyncDue(): void {
    if (this.client.phase !== 'online' || this.replica.islandNumber === null) return;
    if ((this.clockNow()?.rate ?? 0) > PHYSICS_WARP_RATE) {
      // (On rails the ship is in no island: the one that comes when the warp ends serves every need.)
      this.resyncStanding = this.resyncKept = null;
      return;
    }
    const s = this.resyncStanding;
    if (s !== null) {
      if (this.scheduler.now() < s.deadlineMs || this.islandClosed(s)) return;
      // (One that stood unsent for the seat window, `tries` 0, is sent now for the first time.)
      if (s.tries > 0) this.resyncCounts.reasked++;
      this.sendResync(s.reason, s.why, s.tries + 1);
      return;
    }
    const kept = this.resyncKept;
    if (kept === null) return;
    this.resyncKept = null;
    this.sendResync(kept.reason, kept.why, 1);
  }

  // -------------------------------------------------------------------------------------- events

  /**
   * May the replica's own events and the pilot's structural commands be shown before the server's
   * ? In a single-owner island, while the measured input margin is positive, AND WHILE NO
   * MEMBER IS, OR JUST WAS, UNDER A THRESHOLD WATCH. The last condition is this package's (the hand-off says
   * why): a threshold outcome the server made inside the span the client has predicted over and not yet heard
   * of (the lead plus the way back) can take away what a predicted event needs (a motor that would have burnt
   * out is destroyed first, a canopy that would have opened has failed), and that event, once shown, is a
   * reversal. The watch is the island's own (`Island.thresholdWatch`), so both sides enter it together.
   */
  private mayPredict(): boolean {
    const island = this.replica.island;
    if (!island || this.client.phase !== 'online') return false;
    const margin = this.client.inputMarginMs;
    if (margin === null || margin <= 0) return false;
    const unheard = Math.ceil(((this.leadMs + (this.client.clock ? this.client.clock.rttMs : 0)) * TICKS_PER_SECOND) / 1000) + 2 * CONTROL_TICK_STEPS;
    if (this.replica.tick - this.lastWatchTick <= unheard) return false;
    for (const m of island.members) {
      if (m.pilot !== null && m.pilot !== this.accountId) return false;
      for (const c of m.vessel.crafts) if (c.ownerId !== null && c.ownerId !== this.accountId) return false;
    }
    return true;
  }

  private emitPredicted(): void {
    const events = this.replica.takeEvents();
    if (events.length === 0) return;
    const may = this.mayPredict();
    const now = this.scheduler.now();
    for (const { event, bodyId } of events) {
      if (!may || !PREDICTABLE.has(event.type)) continue;
      const key = eventKey(event);
      // The server told of it already (this client stood behind): it was shown then.
      const had = this.told.get(key);
      if (had && had.length > 0) {
        had.shift();
        continue;
      }
      const list = this.predicted.get(key) ?? [];
      list.push(now);
      this.predicted.set(key, list);
      this.noteLiftoff(event);
      this.view.push({ ...event, provisional: true }, bodyId);
    }
  }

  /** An event of the server: shown now, unless this client showed it when it predicted it. */
  private serverEvent(event: SimEvent, tick: number): void {
    if (event.type === 'vesselRemoved') {
      if (event.vesselId === this.activeId) this.ownEnd = event.reason;
      // (Told once: the island's own event and the fate's notice to the craft's owner are the same removal. A vessel
      // of that id that came into being AFTER it is another: the server welds a piece of debris into its neighbour
      // and may split the two again a tick later, under the id the piece had.)
      const had = this.removed.get(event.vesselId);
      const again = this.replica.island?.member(event.vesselId) ?? null;
      if (had !== undefined && !(again !== null && again.bornTick > had)) return;
      this.removed.delete(event.vesselId);
      this.removed.set(event.vesselId, tick);
      if (this.removed.size > 4096) this.removed.delete(this.removed.keys().next().value as string);
    }
    if (event.type === 'docked') {
      // (The vessel a hard dock absorbed: a pilot who sat in it is aboard the assembly, `syncRoster`.)
      this.absorbed.add(event.absorbedVesselId);
      if (this.absorbed.size > 256) this.absorbed.delete(this.absorbed.values().next().value as string);
      this.touch();
    }
    if (event.type === 'undocked') {
      // (The pieces an undock made NEW: the vessel it undocked goes on as the other piece, under that piece's craft's id.
      // A pilot seated in a new piece is in another vessel, `syncRoster`: the assembly's pilot whose ferry was the
      // absorbed one leaves in it. One seated in the piece that goes on only has another id.)
      for (const piece of event.newVesselIds) this.undockedInto.add(`${event.vesselId}\n${piece}`);
      while (this.undockedInto.size > 256) this.undockedInto.delete(this.undockedInto.values().next().value as string);
      this.touch();
    }
    const key = eventKey(event);
    const shown = this.predicted.get(key);
    if (shown && shown.length > 0) {
      shown.shift();
      if (shown.length === 0) this.predicted.delete(key);
      return;
    }
    const island = this.replica.island;
    if (PREDICTABLE.has(event.type)) {
      const list = this.told.get(key) ?? [];
      list.push(this.scheduler.now());
      this.told.set(key, list);
    }
    this.noteLiftoff(event);
    if (event.provisional === true) for (const e of this.provisionalOpen) if (e.event === event) e.shown = true;
    this.view.push(event, island ? island.bodyId : undefined);
    this.plan.noteEvent(event);
    this.touch();
  }

  /**
   * A `durable` OF THE SERVER HAS ARRIVED: every provisional event that arrived BEFORE it and is of its tick or an
   * earlier one is durable (`provisionalOpen`). A `durable` whose tick is the last one's is news all the same.
   */
  private durable(tick: number): void {
    this.durableHeard = this.durableHeard === null ? tick : Math.max(this.durableHeard, tick);
    const open = this.provisionalOpen.filter((e) => e.tick > tick);
    this.provisionalCounts.cleared += this.provisionalOpen.length - open.length;
    this.provisionalOpen = open;
    this.publishDurable();
  }

  /**
   * THE DURABLE TICK THE LINK STORE STATES (`LinkState.durableTick`: what a shell holds an event's tick against):
   * the newest `durable` heard, AND NEVER AT OR PAST THE TICK OF AN EVENT THAT IS STILL PROVISIONAL. So a shell
   * that shows an event as final when the stated tick has reached the event's shows it final exactly when a
   * `durable` that arrived after it covered it, also for an event of a tick that was durable before the event
   * was made. Null before the first `durable`.
   */
  private durablePresented(): number | null {
    const heard = this.durableHeard ?? this.client.durableTick;
    if (heard === null) return null;
    let d = heard;
    for (const e of this.provisionalOpen) if (e.tick - 1 < d) d = e.tick - 1;
    return d;
  }

  private publishDurable(): void {
    const link = this.net.link.get();
    const d = this.durablePresented();
    if (link.durableTick !== d) this.net.link.set({ ...link, durableTick: d });
  }

  /** A line of the feed (the shell's ticker and ops log) that the client makes: a word of the server outside the fiction, or the client's own on what its picture did. */
  private feedLine(text: string, vesselIds: string[], tick: number | null): void {
    const all = this.net.feed.get();
    const line: FeedEvent = { id: `client:${++this.feedSeq}`, wallMs: all.length > 0 ? all[all.length - 1]!.wallMs : 0, tick, kind: 'notice', text, vesselIds, callsigns: [], provisional: false };
    this.net.feed.set(all.length >= FEED_LINES ? [...all.slice(all.length - FEED_LINES + 1), line] : [...all, line]);
  }

  /**
   * A FRESH ISLAND THAT STANDS BEFORE WHAT THE SERVER SAID PROVISIONALLY (the islands' host was gone and its islands
   * were restored from a store that had not made those calls durable: the flight from there is flown again). The
   * provisional events of ticks past the island's that no `durable` cleared are NOT THE PICTURE'S ANY MORE: those
   * that still waited for the picture are never shown; the session's own records of them are let go (a vessel it
   * was told removed and the island holds is drawn, and its pilot is aboard again: `syncRoster`); and those that
   * WERE SHOWN are returned, for `entered` to say so. If the flight makes one of them again it is the server's
   * event of that flight and is shown as every event is.
   */
  private takeBack(islandTick: number): SimEvent[] {
    for (const [id, t] of this.removed) if (t > islandTick) this.removed.delete(id);
    const back = this.provisionalOpen.filter((e) => e.tick > islandTick);
    if (back.length === 0) return [];
    this.provisionalOpen = this.provisionalOpen.filter((e) => e.tick <= islandTick);
    for (let i = this.eventsWaiting.length - 1; i >= 0; i--) {
      const w = this.eventsWaiting[i]!;
      if (w.event.provisional === true && w.tick > islandTick) this.eventsWaiting.splice(i, 1);
    }
    for (const e of back) {
      if (e.event.type === 'docked') this.absorbed.delete(e.event.absorbedVesselId);
      else if (e.event.type === 'undocked') for (const piece of e.event.newVesselIds) this.undockedInto.delete(`${e.event.vesselId}\n${piece}`);
    }
    this.provisionalCounts.takenBack += back.length;
    this.publishDurable();
    return back.filter((e) => e.shown).map((e) => e.event);
  }

  /** The server's events that waited for the picture to reach their tick (`handle`, 'event'), in the order they came: shown when it has, or when one has waited `EVENT_WAIT_MS` (`all`: every one, now). */
  private showDue(all = false): void {
    if (this.eventsWaiting.length === 0) return;
    const now = this.scheduler.now();
    const tick = this.replica.island ? this.replica.tick : Infinity;
    while (this.eventsWaiting.length > 0) {
      const head = this.eventsWaiting[0]!;
      if (!all && head.tick > tick && now - head.atMs < EVENT_WAIT_MS) return;
      this.eventsWaiting.shift();
      this.serverEvent(head.event, head.tick);
    }
  }

  /**
   * HER SHIP CAME HOME IN TIME, AND ITS TIMES WITH IT: its mission time goes on where it was. The island says by how much (each
   * craft's tick of joining is shifted by it); the ship record says the lift-off anew a moment later.
   */
  private ownTimes(vessel: Vessel): void {
    const known = this.ownJoined?.vesselId === vessel.id ? this.ownJoined : null;
    const craft = vessel.crafts.find((c) => c.craftId === known?.craftId) ?? vessel.crafts[0]!;
    if (this.cameBack && known !== null && craft.craftId === known.craftId && craft.joinedTick < known.joinedTick) {
      const back = known.joinedTick - craft.joinedTick;
      this.recordsAhead += back;
      if (this.liftoff !== null && this.liftoff.vesselId === this.activeId) this.liftoff.ut -= back / TICKS_PER_SECOND;
    }
    this.cameBack = false;
    this.ownJoined = { vesselId: vessel.id, craftId: craft.craftId, joinedTick: craft.joinedTick };
  }

  /** The mission time of the pilot's vessel counts from the release of its clamps (as a LocalSession's does). */
  private noteLiftoff(event: SimEvent): void {
    if (event.type === 'clampsReleased' && event.vesselId === this.activeId && this.liftoff?.vesselId !== this.activeId) this.liftoff = { vesselId: event.vesselId, ut: event.ut };
  }

  private expirePredictions(): void {
    const now = this.scheduler.now();
    const horizon = CONFIRM_SECONDS * 1000 + (this.client.clock ? this.client.clock.rttMs : 0);
    // (A predicted event is confirmed by the server's reliable stream: while the link is down nothing can confirm it.)
    if (this.client.phase === 'online') {
      for (const [key, times] of this.predicted) {
        while (times.length > 0 && now - times[0]! > horizon) {
          times.shift();
          // (A thruster's puff states nothing: near a contact the picture holds a craft to a tolerance, and its SAS may
          // pulse once more or less than the server's.)
          if (key.startsWith('rcsPulse|')) continue;
          this.reversals++;
          if (this.reversalKeys.length < 64) this.reversalKeys.push(key);
        }
        if (times.length === 0) this.predicted.delete(key);
      }
    }
    for (const [key, times] of this.told) {
      while (times.length > 0 && now - times[0]! > horizon) times.shift();
      if (times.length === 0) this.told.delete(key);
    }
  }

  // ------------------------------------------------------------------------------------ messages

  linked(link: LinkState): LinkState {
    // (A socket closed as taken over says it without the message: the session ends all the same.)
    if (link.state === 'takenOver') this.end('takenOver', link.reason ?? 'The flight was taken over by another session');
    // (A session that ended keeps the word it ended with: the link that was let go after it says nothing newer.)
    if (this.ended !== null) link = { ...link, state: this.ended.state, reason: this.ended.reason };
    // WHAT THE PICTURE IS WORTH WHILE IT READS 'reconnecting' (review 1, finding 9): the shell's word for the player.
    else if (link.state === 'reconnecting') link = { ...link, reason: `${this.onlooker ? PICTURE_WAITS : LEVERS_WAIT}${link.reason ? ` (${link.reason})` : ''}` };
    // (The up-time the link was lost at: where the picture holds, `goalTick`.)
    if (link.state === 'online') {
      this.goodbye = false;
      if (this.lostAtUpMs !== null && this.backAtMs === null) this.backAtMs = this.scheduler.now();
    } else if (this.net.link.get().state === 'online') {
      this.lostAtUpMs = this.upNow();
      this.runOnMs = this.goodbye ? 0 : LOST_RUN_ON_MS;
      this.backAtMs = null;
      // (Lost in a cruise: the ring is kept until the pilot's clock is stated again, `standBack`.)
      if (this.cruising() && this.replica.island) {
        this.cruiseLost = 'lost';
        this.replica.holdRing = true;
      }
    }
    // (The durable tick a shell holds an event against never covers an event that is still provisional: `durablePresented`.)
    return { ...link, durableTick: this.durablePresented() };
  }

  private count(m: ServerMessage): void {
    this.messageCounts[m.type] = (this.messageCounts[m.type] ?? 0) + 1;
    if (!this.countBytes) return;
    let n = 0;
    try {
      // (The near tier and the relevant set name their vessels by session handles: counted against a table of the count's own, the `handles` messages themselves under 'other'.)
      n = encodeMessage(m, this.countHandles).length;
    } catch {
      n = 0;
    }
    const tier = m.type.startsWith('island') || m.type === 'inputAck' ? 'island' : m.type.startsWith('near') ? 'near' : m.type.startsWith('relevant') ? 'relevant' : 'other';
    this.bytes[tier] += n;
  }

  /** A message of the server, in the order it was said (`FlightSink`). Whatever became of what was packed, the stream goes on. */
  message(m: ServerMessage, unpacked: Uint8Array | Error | null): void {
    // (Nothing is taken in after the end: an island that arrived now would hold ground again.)
    if (this.disposed) return;
    this.count(m);
    if (unpacked === null) this.handle(m);
    else if (m.type === 'islandEnter') {
      if (unpacked instanceof Error) this.unreadable(m, unpacked);
      else this.enter(m, unpacked);
    } else if (m.type === 'islandOp') {
      if (unpacked instanceof Error) this.askResync(`an operation could not be read (${unpacked.message})`);
      else this.operation(m, unpacked);
    }
  }

  broken(e: unknown): void {
    this.end('incompatible', `A message of the server could not be taken (${e instanceof Error ? e.message : String(e)}). Reload the game.`);
  }

  asking(): void {
    this.firstLevers = 'awaited';
    // (Where the session stood when a seat was asked for: an island that enters after it is judged, `seatInFreshIsland`.)
    this.seatRequestedFrom = { island: this.replica.islandId, enters: this.replica.stats.enters };
  }

  /** A pilot who left their seat stays between ships: the session sits in no vessel (`seated`), whatever the island it still holds says, until a seat is answered. */
  left(): void {
    this.detached = true;
    this.touch();
  }

  private operation(m: IslandOpMessage, member: Uint8Array | null): void {
    const { body } = m;
    if (body.op !== 'outcome') this.replica.op({ ...m, body });
    else if (member !== null) this.replica.op({ ...m, body: { ...body, member } });
  }

  /** A frame of this island has come: the server sends it. One that was taken for closed is not, then (`islandClosed`): it is asked for again. */
  private heardOf(island: number): void {
    if (island !== this.replica.islandNumber) return;
    this.heardAtMs = this.scheduler.now();
    this.missed = false;
    if (this.replica.shut) this.askResync('the island of the lost ship is still sent');
  }

  /** An island of the server: taken, or said to be unreadable (`unreadable`); never a throw into the stream. */
  private enter(m: IslandEnterMessage, bytes: Uint8Array): void {
    try {
      this.entered(m, bytes);
      this.unreadEnters = 0;
    } catch (e) {
      this.unreadable(m, e);
    }
  }

  /**
   * AN ISLAND THE CLIENT CANNOT READ (its blob does not inflate, or what it inflates to is no island of this
   * build: an operator meets it after a deploy that changes what a blob is). IT ENDS IN A STATED STATE: the first
   * is asked for again, once (`resync`, counted with its reason: the replica it was to replace is no longer the
   * server's); when the island that is sent again cannot be read either, or nothing can be asked, THE SESSION
   * ENDS with the word the shell shows (`end`: link state 'incompatible'). Nothing is thrown, the gate opens, and
   * the messages behind it are taken.
   */
  private unreadable(m: IslandEnterMessage, e: unknown): void {
    const why = e instanceof Error ? e.message || `${e.name}: the blob does not inflate` : String(e);
    this.unreadEnters++;
    this.resyncStanding = null;
    if (this.unreadEnters > 1 || this.client.phase !== 'online') {
      this.end('incompatible', `The server sent an island this client cannot read (${why}). Reload the game.`);
      return;
    }
    // (Asked like every need: it stands until an island enters, and is sent again past its deadline, `resyncDue`.)
    const reason = `the island the server sent could not be read (${why})`;
    this.resyncCounts.needs++;
    const now = this.scheduler.now();
    this.resyncStanding = { reason: 'operation', why: reason, atMs: now, deadlineMs: now + RESYNC_DEADLINE_MS + (this.client.clock ? this.client.clock.rttMs : 0), tries: 1 };
    this.link.seatSends.admit(now);
    this.resyncsAsked++;
    if (this.resyncReasons.length < 16) this.resyncReasons.push(`tick ${m.tick}: ${reason}`);
    this.driver.enter((s) => s.resync(m.island, m.epoch, m.tick, 'operation'));
  }

  /**
   * THE SESSION HAS ENDED AND SAYS SO (review 1, findings 7 and 8): it was taken over by another session of the
   * account ('takenOver'), or the server's island cannot be read ('incompatible'). IT STOPS FLYING: `advance`
   * steps nothing more and no lever is sampled, so the picture stands at the last tick it was the server's (a
   * taken-over session that flew on was 661 m off its craft ten seconds later, with the throttle the other
   * session had closed still open); `seated` is false and the snapshot names no active vessel; a seat command, a
   * time request and whoever waits for an answer are answered with the reason; the link store states the state
   * and the reason. A session that ended does not come back: the app makes another.
   */
  private end(state: 'takenOver' | 'incompatible', reason: string): void {
    if (this.ended !== null) return;
    this.ended = { state, reason };
    this.eventsWaiting.length = 0;
    // (The link is let go on purpose: nothing more of this stream can be used.)
    if (state === 'incompatible') this.link.leave(reason);
    this.net.link.set({ ...this.net.link.get(), state, reason });
    this.touch();
  }

  private entered(m: IslandEnterMessage, bytes: Uint8Array): void {
    // (The answer to the request that stood, and to every need folded into it: a fresh island. A need kept while the link was
    // down is served by it as well - the replica it was about is replaced.)
    this.resyncStanding = null;
    this.resyncKept = null;
    this.missed = false;
    // (However long there was no frame before it, this one is not old.)
    if (this.lastAdvanceMs !== null) this.lastAdvanceMs = this.scheduler.now();
    this.near.saidAnew(this.scheduler.now());
    // (What the server said provisionally of ticks this island has not come to is taken back first: `takeBack`.)
    const back = this.takeBack(m.tick);
    const saidBefore = this.resynced;
    // (What waited for a tick of the island that is replaced is shown now: the island that comes stands where the server says.)
    this.showDue(true);
    const sasWasOff = this.lostAtUpMs !== null && this.active !== null && !this.active.sas.enabled ? this.active.id : null;
    // (The hold of a lost link ends with the server's island.)
    if (this.client.phase === 'online' && this.cruiseLost === null) this.lostAtUpMs = null;
    const stoodAt = this.replica.tick;
    const behind = this.leftBehind(m);
    const was = this.weighed();
    const correction = this.replica.enter(m, bytes, this.aimOf(m));
    for (const b of behind) this.near.know(Object.assign(b.vessel, b.at), b.bodyId, stoodAt, this.scheduler.now());
    if (this.replica.tick < stoodAt) this.wentBack();
    this.took(correction);
    // (The island's rate at its tick is in its bytes; a later word of its clock is told again, `tellRate`.)
    this.tellRate();
    this.sentHand = null;
    if (this.lookedAt !== null) this.lookedAt = 'came';
    if (this.standsNext) this.detached = this.standsNext = false;
    this.syncRoster();
    this.countUnseen(was);
    // (A seat asked for before this island, which holds neither it nor its input: refused before the bytes were written.)
    this.seatInFreshIsland();
    // (The server held the craft of an absent pilot steady: who flew without the SAS is told that it is on.)
    if (sasWasOff !== null && this.active?.id === sasWasOff && this.active.sas.enabled) this.feedLine('The SAS was switched on to hold your craft steady while the connection was lost.', [sasWasOff], m.tick);
    if (back.length > 0) {
      // WHAT WAS SHOWN AND IS TAKEN BACK IS SAID, NEVER SILENT (the lead's rule on the universe's 39fdadd1): a craft that
      // was shown destroyed and is whole in the island the server sends is on screen again in this frame, its
      // pilot aboard again, AND THE VIEW IS TOLD `resynced` with the cause 'island' (once, whatever the size of
      // what moved), with a line of the feed that names what did not stand. The server's own word on what did
      // not happen again in the restored flight follows as its notice (`receive`, 'notice').
      this.provisionalCounts.saidTakenBack += back.length;
      if (this.resynced === saidBefore) {
        this.resynced++;
        this.resyncedAtMs = this.scheduler.now();
        this.offsets.clear();
        this.view.push({ type: 'resynced', ut: utOfTick(m.tick), vesselId: this.activeId ?? back[0]!.vesselId, size: correction ? correction.size : 0, cause: 'island' });
      }
      const counts = new Map<string, number>();
      for (const e of back) counts.set(`${e.type} of ${e.vesselId}`, (counts.get(`${e.type} of ${e.vesselId}`) ?? 0) + 1);
      const what = [...counts].map(([k, n]) => (n > 1 ? `${k} (${n} times)` : k)).join(', ');
      this.feedLine(`Resynced with the server: ${what} ${back.length > 1 ? 'were' : 'was'} shown before the server had made ${back.length > 1 ? 'them' : 'it'} durable and ${back.length > 1 ? 'are' : 'is'} taken back. The flight goes on from the state the server restored.`, [...new Set(back.map((e) => e.vesselId))], m.tick);
    }
    if (this.view.present && this.active) {
      const bodyId = this.replica.island!.bodyId;
      if (!this.isReady) {
        this.view.reset(bodyId);
        const body = this.frames.info(bodyId);
        this.plan.resetNavball(v3.len(this.island.stateOf(this.active.id)!.r) - body.radius, body.def.navballSwitchAltitude);
      } else this.view.follow();
    } else if (this.onFoot && !this.isReady) this.view.root.reset(this.island.bodyId, this.island.reference);
    this.plan.patchesDirty = true;
    this.plan.stageInfoDirty = true;
    this.touch();
    this.seatedYet();
  }

  /**
   * Who stays where they are when the pilot's craft goes on in an island of its own (a jet and the ship it was shot from): they are
   * in view as before, though no sample has named them yet. Where the same island is sent again, what it no longer holds is no more.
   */
  private leftBehind(m: IslandEnterMessage): { vessel: Vessel; bodyId: string; at: { r: Vec3; v: Vec3 } }[] {
    const old = this.replica.island;
    if (old === null || old.id === m.islandId || !old.members.some((x) => m.members.includes(x.vessel.id))) return [];
    return old.members
      .filter((x) => !m.members.includes(x.vessel.id))
      .map(({ vessel }) => {
        const { r, v } = old.stateOf(vessel.id)!;
        return { vessel, bodyId: old.bodyId, at: { r: v3.clone(r), v: v3.clone(v) } };
      });
  }

  /**
   * The tick the picture is meant to stand at in the island that arrives. The clock the session holds is of the time she
   * was in until its own message comes, which can be after the island: an island of another clock is aimed at by the live
   * clock when it is on that one, else by its own tick and the time the message took.
   */
  private aimOf(m: IslandEnterMessage): number {
    const held = this.ownClock ? this.ownClock.clock : this.liveClock;
    if (!held || held.id === m.clockId) return Math.ceil(this.goalTick() - 1e-9);
    const live = this.liveClock;
    if (live && live.id === m.clockId) return Math.ceil(tickAt(live, this.upNow() + this.leadNowMs) - 1e-9);
    const wayMs = this.client.clock ? this.client.clock.rttMs / 2 : 0;
    return m.tick + Math.ceil(((wayMs + this.leadNowMs) * TICKS_PER_SECOND) / 1000);
  }

  /**
   * The picture went back: the server's clock stands before the tick that was drawn (it was away, and its time with it),
   * or the pilot came from a clock ahead to one behind it. Nothing the server said was wrong, so nothing is blended and
   * no correction is counted; what was predicted of the ticks that are flown again is forgotten, and is told when it
   * happens.
   */
  private wentBack(): void {
    this.client.inputs.wentBack(this.replica.tick + this.rules.time.roundTripAllowance * TICKS_PER_SECOND);
    this.offsets.clear();
    this.predicted.clear();
    this.told.clear();
    this.lastWatchTick = -Infinity;
    this.lastControlTick = -1;
    this.lag = 0;
    this.cameBack = true;
  }

  /** `ready`: the replica's island holds the player, in a seat or on their feet. */
  private seatedYet(): void {
    if (this.isReady || !this.replica.island || (!this.onFoot && !this.replica.island.seatOf(this.accountId))) return;
    this.isReady = true;
    this.resolveReady();
  }

  /**
   * THE SEAT THAT IS STILL IN THE ISLAND'S QUEUE. A seat taken in a craft that is already some island's (an
   * attach to a craft in flight) is an INPUT of that island, stamped where the universe gave it; an island that
   * is sent before it has come to that stamp holds the pilot's seat in its input queue and not yet among its
   * seats. Nothing follows on the wire that says "seated": the island makes the seat itself when it comes to
   * the stamp. An app awaits `ready` before its first frame, so nobody steps the replica there, and a session
   * that looked for its seat only in the island AS IT ARRIVED waited for ever (labs/net: 3 of 10 loads behind
   * latency never came up; on real timers the shard's slice now and then ends before the stamp of a seat that
   * arrived just before it, and the island of that slice is the one sent). So until the session is ready, every
   * frame of the server (a key, a delta: a tick the server's island has stood at, nothing predicted) brings the
   * replica to its tick, where the island has taken what its queue held. Nothing was drawn yet: what such a
   * step moves is no correction of a picture.
   */
  private towardsSeat(tick: number): void {
    if (this.isReady || !this.replica.island) return;
    if (tick > this.replica.tick) {
      this.replica.advance(tick, this.scheduler.now());
      if (this.replica.needsResync) this.askResync();
      if (!this.replica.island) return;
      this.afterAdvance();
    }
    this.seatedYet();
  }

  private handle(m: ServerMessage): void {
    switch (m.type) {
      case 'welcome':
        this.marginSeen = false;
        this.missed = true;
        if (this.ownGone && !this.nothingLeft) this.islandOnItsWay('the line was cut', true);
        // (What the old socket had not acknowledged is sent again by the session layer: its samples count from now.)
        for (const sent of this.inputOwn.values()) sent.atMs = this.scheduler.now();
        if (this.serverSince !== null && Math.abs(m.serverMs - m.upMs - this.serverSince) > SERVER_ANEW_MS) this.documents.serverAnew();
        this.serverSince = m.serverMs - m.upMs;
        this.documents.askAnew();
        if (m.resumed === null) {
          this.liveClock = null;
          this.ownClock = null;
          this.stopAt = null;
          this.rateAsked = null;
          this.railsAsked = null;
          // (A new session: the near tier of the last one is told again from nothing.)
          this.near.clear();
          this.people.clear();
          this.onlooker?.clear();
        } else {
          this.near.saidAnew(this.scheduler.now());
          this.people.anew();
        }
        return;
      case 'near': {
        const island = this.replica.island;
        const events = this.near.band(m, this.scheduler.now(), this.tick, (id) => island !== null && island.member(id) !== null);
        for (const e of events) this.view.push(e);
        this.touch();
        return;
      }
      case 'clock':
        if (m.role === 'own') {
          const ran = this.clockNow()?.rate ?? 0;
          // (A clock above the physics warp: the vessel left its island for the directory's rails at its first tick.
          // What the island still held in its queue for a later stamp is never applied, AND THE SERVER SAYS SO for
          // each: `inputDropped` for a lever sample, a second `commandResult` for a command. The replica's own
          // rule for it, `leftAt`, is gone with request universe-directory-17 item 1.)
          this.ownClock = m;
          this.ownClocks++;
          // (Lost in a cruise: this is the clock as the server holds it. The hold ends with it, and the next frame stands back to it, `standBack`.)
          if (this.cruiseLost !== null) {
            if (this.net.link.get().state === 'online') this.lostAtUpMs = null;
            this.cruiseLost = 'stated';
          } else if (ran > PHYSICS_WARP_RATE && m.clock.rate < ran) {
            // (Slowed by the word or the absence of another pilot: the display ran on while that was on its way.)
            this.cruiseLost = 'stated';
          }
          this.settleRate();
          if (m.clock.rate <= 1 && m.clock.tick0 >= this.burnStop.asked) {
            this.burnStop.asked = Infinity;
            this.view.push({ type: 'warpChanged', ut: utOfTick(m.clock.tick0), vesselId: this.activeId ?? '', index: 0, factor: 1, reason: BURN_AHEAD });
          }
          this.stopForBurn();
        } else this.liveClock = m.clock;
        // (There is no seat to wait for: with the time there is a picture, and what is near comes into it.)
        if (this.onlooker && !this.isReady) {
          this.isReady = true;
          this.resolveReady();
        }
        this.tellRate();
        this.touch();
        return;
      case 'rules':
        this.rules = this.deps.rules = withPeople(m.rules, this.defs);
        this.lead = leadParams(m.rules);
        this.near.rates(m.rules.limits);
        return;
      case 'islandOp':
        this.operation(m, null);
        return;
      case 'islandKey':
        this.replica.key(m);
        this.heardOf(m.island);
        this.towardsSeat(m.tick);
        return;
      case 'islandDelta': {
        const key = this.replica.heldKey;
        const matches = key !== null && deltaMatchesKey(m, this.replica.islandNumber, key.tick);
        const pose = makePose();
        for (const v of m.vessels) {
          if (v.stations) this.replica.controlState(m.tick, v.slot, v.stations);
          // (One that stands on something is not judged yet: its pose is of a frame the replica has no track of.)
          if (v.pose && matches) {
            const kv = key.vessels.find((x) => x.slot === v.slot);
            if (kv && dequantizePose(kv, m.tick - key.tick, v.pose, pose)) this.replica.pose(m.tick, v.slot, pose.pos, pose.vel, pose.att, pose.rate);
          }
        }
        // (A frame of the server of this tick: every operation of the ticks up to it stood before it in the stream. Nothing of a
        // carried input's route is read from it: the `input` operation states it, protocol 11.)
        if (m.island === this.replica.islandNumber) this.replica.frame(m.tick);
        // (What somebody's hands did is handed like an operation, also the last of it once the island has closed.)
        if (!isControlFrame(m)) this.heardOf(m.island);
        this.towardsSeat(m.tick);
        return;
      }
      case 'islandSlow':
        // (A check of the replica, never a write into it: `PredictingReplica.slow`.)
        this.replica.slow(m);
        return;
      case 'inputAck': {
        if (m.marginMs !== null) {
          // The server has measured where this client's stamps land: the clock estimate is confirmed by it.
          this.marginSeen = true;
          if (this.leadSet) this.leadMs = nextLead(this.leadMs, m.marginMs, this.lead);
        }
        // THE ROUTE IS THE SERVER'S WORD: under `late` the island applied the sample AT ONCE at that tick (which may
        // be its stamp) and made no step for it; under `stamped` it held it in its queue and came to the stamp.
        const now = this.scheduler.now();
        for (const [seq, sent] of this.inputOwn) {
          if (sent.ackedAtMs !== null) continue;
          const late = m.late.find((l) => l.seq === seq);
          if (late) {
            this.replica.confirm(sent.own, late.appliedTick, true);
            // (Applied: nothing can drop it any more.)
            this.inputOwn.delete(seq);
          } else if (m.stamped.some((r) => seq >= r.from && seq <= r.to)) {
            this.replica.confirm(sent.own, null);
            sent.ackedAtMs = now;
          }
        }
        return;
      }
      case 'inputDropped': {
        // PROTOCOL 7: these samples steer nothing and never will (stamped beyond the gateway's window, over its
        // rate, or not taken by the universe; or acknowledged for a stamp ahead and never applied, because the
        // vessel left its island first). They are taken out of the replica at once (a replay without them) and
        // the levers are stated again under new numbers at the next turn.
        for (const [seq, sent] of this.inputOwn) {
          if (!m.ranges.some((r) => seq >= r.from && seq <= r.to)) continue;
          this.inputOwn.delete(seq);
          this.replica.refuse(sent.own);
          this.inputsDropped++;
          this.sentHand = null;
        }
        return;
      }
      case 'durable':
        this.durable(m.tick);
        return;
      case 'notice':
        // (An out-of-fiction word of the server, a rolled-back flight among them: a line of the feed, which is the
        // ticker and the ops log the shell shows. `recovering` is the session layer's: its clocks.)
        if (m.kind !== 'recovering') this.feedLine(m.text, [], null);
        return;
      case 'event':
        if (m.event.provisional === true) {
          this.provisionalOpen.push({ tick: m.tick, event: m.event, shown: false });
          this.provisionalCounts.told++;
          if (this.provisionalOpen.length > PROVISIONAL_KEPT) this.provisionalOpen.splice(0, this.provisionalOpen.length - PROVISIONAL_KEPT);
          this.publishDurable();
        }
        this.replica.commandEvent(m.tick, m.event);
        // AN EVENT OF A TICK THE PICTURE HAS NOT REACHED WAITS FOR IT (a picture that stands before a foreseen outcome,
        // or is drained behind the server's frames, hears of a break a frame or two before it draws the tick): the
        // effect of a break and the broken craft are then in ONE frame. Never longer than `EVENT_WAIT_MS`.
        // (Of a ship whose island is not sent any more nothing brings the picture to its end.)
        const ended = m.event.type === 'vesselRemoved' && m.event.vesselId === this.activeId && this.missed && !this.cruising();
        if (ended) {
          this.showDue(true);
          if (this.resyncStanding === null) this.islandOnItsWay('the ship was lost meanwhile', true);
        }
        if (!ended && (this.eventsWaiting.length > 0 || (this.replica.island !== null && m.tick > this.replica.tick))) this.eventsWaiting.push({ tick: m.tick, atMs: this.scheduler.now(), event: m.event });
        else this.serverEvent(m.event, m.tick);
        return;
      case 'commandResult':
        this.commandResult(m.cmdId, m.ok, m.appliedTick, m.reason);
        return;
      case 'entered': {
        const seat = seatOf(m.result, (craft) => this.link.vesselOf(craft));
        if (seat.ok) {
          const { vesselId } = seat;
          // (A seat in another vessel than the one she sat in: the view is told when its island holds it, `syncRoster`.)
          if (vesselId !== this.activeId) {
            this.seatTaken = true;
            // (What was planned was planned for the other craft.)
            this.plan.clear();
          }
          this.activeId = vesselId;
        // (THE SEAT IS AN INPUT OF THE ISLAND, NOT YET APPLIED: followed to what the island makes of it, `syncSeat`.)
          const from = this.seatRequestedFrom ?? { island: this.replica.islandId, enters: this.replica.stats.enters };
          this.seatAsked = { vesselId, craftId: this.client.craftId, stamp: null, fromIsland: from.island, entersAtAsk: from.enters };
          this.seatRefused = null;
          // (The island of the craft may have come before the answer: judged now, `seatInFreshIsland`.)
          this.seatInFreshIsland();
          // (A seat: the pilot is aboard again. What became of a ship she left before is no word about this one.)
          this.detached = false;
          this.ownGone = false;
          this.ownEnd = null;
          this.touch();
        } else if (m.result.ok) {
          // (On their feet from here on. The island they left still has them in its seat until the one they are in has come.)
          this.seatAsked = this.seatRefused = null;
          this.detached = this.replica.island?.seatOf(this.accountId) != null;
          this.standsNext = this.detached;
          this.syncRoster();
          this.seatedYet();
        }
        return;
      }
      case 'takenOver':
        this.end('takenOver', 'The flight was taken over by another session');
        return;
      case 'bye':
        // (The server said that it goes, and its clock stands from here: the picture stands with it.)
        this.goodbye = true;
        return;
      case 'rateLimited':
        // THE GATEWAY'S SEAT WINDOW DROPPED A REQUEST (a `resync` is admitted through it: src/net/session/server.ts). The answer
        // names no resync; a request that stands is one more reason to wait and ask again: it is sent again when the window
        // lets it (`retryAfterMs`), unless its own deadline comes first (`resyncDue`).
        if (m.what === 'resync' && this.resyncStanding !== null) this.resyncStanding.deadlineMs = Math.min(this.resyncStanding.deadlineMs, this.scheduler.now() + m.retryAfterMs);
        return;
      case 'personKey':
        if (m.person.account === this.accountId) this.replica.bodyKey(m, new Set([...this.inputOwn].flatMap(([seq, { own }]) => (seq > m.heard ? [own] : []))));
        this.people.body(m);
        this.touch();
        return;
      case 'ships':
        this.recordsAhead = 0;
        this.touch();
        return;
      default:
        if (handOver(this.near.handlers, m) || handOver(this.people.handlers, m) || handOver(this.documents.handlers, m) || SEEN.has(m.type)) this.touch();
        if (m.type === 'people') this.others.step();
    }
  }

  // ------------------------------------------------------------------------------------ commands

  /**
   * An act of the station held: sent stamped with the tick the replica stands at; applied here at once when its profile
   * says so and it may be shown before the server, else where the answer says.
   */
  private press(command: SeatCommand, unasked = false): CommandResult {
    if (this.ended !== null) return refused(this.ended.reason);
    const island = this.replica.island;
    if (!island || this.activeId === null) return refused('No vessel');
    const profile = island.seatOf(this.accountId)?.profile ?? null;
    const act = profile === null ? null : actOf(profile, command);
    const said = island.inputOf(this.accountId, { kind: 'command', command }, { tick: 0, seq: 0 });
    if (act === null || said.kind !== 'act') return refused('This seat has no such button');
    const { station } = said;
    const structural = STRUCTURAL.has(command.kind);
    const own: OwnInput = { kind: 'act', vesselId: this.activeId, station, action: act.action, arg: act.arg };
    // (While the link is down nothing of the pilot's is shown before the server: a switch given in an outage waits for
    // the answer that comes when the link is back, like a structural command outside the presentation rule.)
    const show = profile!.actions[act.action]!.predict === 'now' && this.client.phase === 'online' && (!structural || this.mayPredict());
    // Stamped for the tick after the one the replica stands at: where its own island executes it when it is shown.
    // A SETTING THAT IS ON ITS WAY IS NOT GIVEN AGAIN. The seat states the navball's reference, and a pilot its
    // SAS, at every step until the island holds it; a command that waits in the island's queue for its stamp
    // (longer than a tick while the picture is drained) or for the server's answer has not changed the island
    // yet. (Found by seed 121 of the zero-reversal line: one reference a frame for a third of a second, the
    // session's command window full, and the pilot's stage command refused by it.)
    const setting = TURNS.has(command.kind) ? null : JSON.stringify([station, command]);
    if (setting !== null) {
      const same = this.settings.get(setting);
      if (same && (!same.answered || same.stamp > island.tick)) {
        const sent = this.commandOwn.get(same.cmdId) ?? this.commandAnswered.get(same.cmdId);
        if (sent !== undefined && !unasked) sent.unasked = false;
        return { ok: true, pending: true, cmdId: same.cmdId };
      }
    }
    // A STRUCTURAL COMMAND ON ITS WAY IS NOT GIVEN AGAIN (builder 22; the entry at rtt300-stalls, which lost its capsule). One
    // that may not be shown before the server (`mayPredict`: a threshold watch, a margin the link took away) changes nothing in
    // the picture until the server's answer and its frame of the tick have come, a round trip and more: the stage panel still
    // offers the stage it fired. A pilot who presses again presses for the same stage - the scripted pilot pressed fifteen times
    // in 0.6 s for its drogues (stamps ..505181 to ..505253); the server fired the drogues at the first and THE MAINS at the
    // fifteenth, applied at ..505263 past the first's lockout, at 7.4 km and 130 m/s: they failed, and the capsule hit the
    // ground. So a press of a stage, an abort or the legs while the same command is on its way is answered as that one and
    // not sent (`structuralFolded`), and the picture says the stage stack is locked out meanwhile (`lockedWhileOnItsWay`).
    if (structural) {
      const way = this.wayOf(command.kind);
      if (way !== null) {
        this.structuralFolded++;
        return { ok: true, pending: true, cmdId: way.cmdId };
      }
    }
    const cmdId = this.send(island, own, { shown: show, structural, kind: command.kind, setting, unasked });
    return cmdId;
  }

  private send(island: Island, own: Extract<OwnInput, { kind: 'act' }>, { shown: show, structural, kind, setting, unasked }: Omit<SentCommand, 'own'>): CommandResult {
    // (No button overtakes the levers that were set before it: they wait for a control tick, and a button does not.)
    if (own.station !== 0 && this.firstLevers !== 'awaited' && !this.cruising()) this.stateHand();
    const ownId = `c${++this.ownSeq}`;
    const ahead = this.stampAhead();
    const stamp = (show ? this.replica.ownInput(ownId, own, ahead) : this.replica.ownPending(ownId, own, ahead)) ?? island.tick + ahead;
    if (show) this.queuedAt = island.tick;
    // (The session layer answers a command over its own rate window AT ONCE, inside the call: the entry stands before it.)
    const entry: SentCommand = { own: ownId, shown: show, structural, kind, setting, unasked };
    this.sending = entry;
    let cmdId = 0;
    this.driver.enter((s) => (cmdId = s.act(stamp, own.station, own.action, own.arg)));
    if (this.sending === entry) {
      this.sending = null;
      this.commandOwn.set(cmdId, entry);
      if (setting !== null) this.settings.set(setting, { cmdId, stamp, answered: false });
    }
    // (On its way while the replica holds it not shown, a picture that has fallen behind too; one the session layer refused inside the send is out of the replica already.)
    if (structural && this.replica.waitsToShow(ownId)) this.onItsWay.set(kind, { cmdId, own: ownId });
    this.touch();
    return { ok: true, pending: true, cmdId };
  }

  /** The structural command of this kind on its way (`onItsWay`): given not shown and not shown yet - not answered, or answered and waiting for the server's frame of its tick. Null once it is shown, refused or let go. */
  private wayOf(kind: string): { cmdId: number; own: string } | null {
    const way = this.onItsWay.get(kind);
    if (way === undefined) return null;
    if (this.replica.waitsToShow(way.own)) return way;
    this.onItsWay.delete(kind);
    return null;
  }

  /**
   * THE STAGE STACK IS LOCKED OUT WHILE A STAGE IS ON ITS WAY (`wayOf`): the snapshot's staging and the helm craft's in the active
   * vessel say so, as a stage that fired says so for its lockout - a press there is not given (`press`). A copy: the
   * presenter's snapshot is cached between frames (`Presenter.peek`) and is not written.
   */
  private lockedWhileOnItsWay(s: SimSnapshot): SimSnapshot {
    if (s.activeVesselId === null || this.wayOf('stage') === null) return s;
    const vessels = s.vessels.map((v) => (v.id !== s.activeVesselId ? v : { ...v, crafts: v.crafts.map((c) => (c.id !== v.helm.craftId ? c : { ...c, staging: { ...c.staging, lockout: true } })) }));
    return { ...s, staging: { ...s.staging, lockout: true }, vessels };
  }

  private commandResult(cmdId: number, ok: boolean, appliedTick: number | null, reason: string | null): void {
    // A SECOND ANSWER TO ONE ID, NOT OK: the command was answered "applied" while it waited in the island's queue
    // and was never applied (its craft left the island before the stamp). It is taken out of the replica (a
    // replay without it); a setting may be given again; a structural command that was shown is a reversal, and
    // is counted as one.
    const again = this.commandOwn.has(cmdId) ? undefined : this.commandAnswered.get(cmdId);
    if (again) {
      this.commandAnswered.delete(cmdId);
      if (ok) return;
      this.commandsDropped++;
      if (again.setting !== null && this.settings.get(again.setting)?.cmdId === cmdId) this.settings.delete(again.setting);
      // RULING 3(c): THE SERVER's WORD AGAINST THE REPLICA's OWN OUTCOME, JUDGED AT THE SETTLED STAMP (`PredictingReplica.ownDropped`:
      // the word comes before the replica has heard what made the server's island let the command go). Taken out where her
      // replica's island did not apply it either, or where the island's stream ended for her before the stamp (the craft went to
      // the directory's rails: the word is the only one); where her replica's island APPLIED it, the two islands - which address it
      // by her seat alike since request contact-docking-23 - differ: counted and the island asked for. What became of it is told
      // after the advance that judged it (`judged`): a structural command that was shown and is taken out is a reversal.
      if (again.own !== null && this.replica.ownDropped(again.own, reason)) {
        this.droppedMarked.set(again.own, { kind: again.kind, structural: again.structural, shown: again.shown, reason });
        if (this.droppedMarked.size > ANSWERED_KEPT) this.droppedMarked.delete(this.droppedMarked.keys().next().value as string);
      }
      if (this.replica.island && !again.unasked) {
        this.view.push({ type: 'commandResult', ut: utOfTick(this.replica.tick), vesselId: this.activeId ?? '', cmdId, ok: false, appliedTick: this.replica.tick, ...(reason !== null ? { reason } : {}) });
        this.touch();
      }
      return;
    }
    // (An answer that comes inside the send is of the command being sent: the session layer's own refusal.)
    const c = this.commandOwn.get(cmdId) ?? this.sending ?? undefined;
    this.sending = null;
    this.commandOwn.delete(cmdId);
    if (c && ok && c.own !== null) {
      this.commandAnswered.set(cmdId, c);
      if (this.commandAnswered.size > ANSWERED_KEPT) this.commandAnswered.delete(this.commandAnswered.keys().next().value as number);
    }
    if (c && c.setting !== null) {
      const s = this.settings.get(c.setting);
      // (Refused: it may be given again at once. Taken: again once the island has come to its stamp.)
      if (s && s.cmdId === cmdId) {
        if (ok) s.answered = true;
        else this.settings.delete(c.setting);
      }
    }
    for (const asked of [this.rateAsked, this.stopAt, this.railsAsked]) {
      if (!asked || asked.cmdId !== cmdId) continue;
      asked.appliedTick = appliedTick ?? this.replica.tick;
      asked.answeredAtMs = this.scheduler.now();
      asked.clocksThen = this.ownClocks;
    }
    // Refused: the clock runs as it ran, and the display goes back onto its schedule.
    if (!ok && this.rateAsked && this.rateAsked.cmdId === cmdId) this.rateAsked = null;
    if (!ok && this.stopAt && this.stopAt.cmdId === cmdId) this.stopAt = null;
    if (!ok && this.railsAsked && this.railsAsked.cmdId === cmdId) this.railsAsked = null;
    this.settleRate();
    if (c && c.own !== null) {
      if (ok) this.replica.confirm(c.own, appliedTick);
      else if (this.replica.refuse(c.own) && c.structural) {
        // Shown and it did not happen.
        this.reversals++;
        if (this.reversalKeys.length < 64) this.reversalKeys.push(`command ${c.kind}: ${reason ?? 'refused'}`);
      }
    }
    if (this.replica.island) {
      const e: SimEvent = { type: 'commandResult', ut: utOfTick(this.replica.tick), vesselId: this.activeId ?? '', cmdId, ok, appliedTick: appliedTick ?? this.replica.tick, ...(reason !== null ? { reason } : {}) };
      this.view.push(e);
      this.touch();
    }
  }

  private timeRequest(request: TimeRequest): CommandResult {
    if (this.ended !== null) return refused(this.ended.reason);
    if (!this.replica.island) return refused('No clock');
    // A rate that is asked for and not answered yet is not asked for again (a pilot that reads the old rate in
    // every snapshot of the round trip would spend the account's time requests on one key press).
    if (request.kind === 'setRate' && this.rateAsked && this.rateAsked.warpIndex === request.warpIndex) return { ok: true, pending: true, cmdId: this.rateAsked.cmdId };
    // (U7: stamped with the DISPLAYED tick.)
    const tick = Math.floor(this.replica.tick - this.lag * TICKS_PER_SECOND);
    let cmdId = 0;
    const entry: SentCommand = { own: null, shown: false, structural: false, kind: `time ${request.kind}`, setting: null };
    this.sending = entry;
    this.driver.enter((s) => (cmdId = s.time(tick, request)));
    // (Answered inside the send: the session layer's own rate window refused it. Nothing is on its way, and nothing is held for it.)
    if (this.sending !== entry) return { ok: true, pending: true, cmdId };
    this.sending = null;
    this.commandOwn.set(cmdId, entry);
    const c = this.clockNow();
    const asked: Asked = { cmdId, appliedTick: null, answeredAtMs: null, clocksThen: Infinity };
    if (request.kind === 'setRate') this.rateAsked = { ...asked, warpIndex: request.warpIndex };
    // (From here on the server may hold the vessel on its rails, where it takes no input of the seat: `cruising`.)
    if ((request.kind === 'setRate' && WARP_LEVELS[request.warpIndex]! > PHYSICS_WARP_RATE) || request.kind === 'warpTo' || request.kind === 'jumpToTick' || request.kind === 'jumpToClock') this.railsAsked = { ...asked };
    // THE STOP WINDOW (U7): a lower rate takes effect at the stamped tick, which is the tick on screen now. The
    // display HOLDS there until the server's clock says how it runs on: the old schedule would carry it a round
    // trip further (at 10,000,000x: seventeen days), past the tick the warp stops at.
    if (c && ((request.kind === 'setRate' && WARP_LEVELS[request.warpIndex]! < c.rate) || (request.kind === 'hold' && request.on && c.rate > 0))) this.stopAt = { ...asked, tick };
    // (Nor is it carried past the tick a warp is asked to end at.)
    if (request.kind === 'warpTo') this.stopAt = { ...asked, tick: Math.max(tick, request.tick) };
    return { ok: true, pending: true, cmdId };
  }

  /**
   * A rate request is over, and the hold of the stop window ends, when the server has answered AND its clock
   * stands planned from the tick the request took effect at (the answer travels ahead of the clock: between the
   * two the snapshot still states the old rate). THAT CLOCK IS ONE THAT ARRIVED AFTER THE ANSWER: a segment of
   * the old schedule that was on its way when the request was made can begin at the very tick the request took
   * effect at (the entry over the wire: a stop asked 2 ticks before the schedule stepped from 1000x to 100x;
   * the display was let go onto the 100x segment and ran 2,587 ticks past the stop). An answer whose clock
   * never comes is over after the time a lost input is given.
   */
  private settleRate(): void {
    const now = this.scheduler.now();
    const over = (x: Asked): boolean =>
      x.appliedTick !== null && ((this.ownClock !== null && this.ownClocks > x.clocksThen && this.ownClock.clock.tick0 >= x.appliedTick) || (x.answeredAtMs !== null && now - x.answeredAtMs > INPUT_LOST_MS + (this.client.clock ? this.client.clock.rttMs : 0)));
    if (this.stopAt && over(this.stopAt)) this.stopAt = null;
    if (this.rateAsked && over(this.rateAsked)) this.rateAsked = null;
    if (this.railsAsked && over(this.railsAsked)) this.railsAsked = null;
  }

  /** Why a command of what moves the whole ship is not this pilot's to give now: another pilot has the helm. Null: it is. */
  private helmRefuses(command: SeatCommand): string | null {
    const island = this.replica.island;
    const seat = island?.seatOf(this.accountId) ?? null;
    const profile = seat?.profile ?? null;
    const act = profile === null ? null : actOf(profile, command);
    if (act === null || !needsHelm(profile!.actions[act.action]!, true)) return null;
    const pilot = seat !== null ? (island!.member(seat.vesselId)?.pilot ?? null) : null;
    return pilot === null || pilot === this.accountId ? null : `${this.callsignOf(pilot) ?? 'Another pilot'} has the helm`;
  }

  private makeCommands(): PlayerCommands {
    const vessel = (): string | null => (this.view.present ? this.activeId : null);
    const seatCommand = (command: SeatCommand): CommandResult => {
      if (this.ended !== null) return refused(this.ended.reason);
      const id = vessel();
      if (id === null || !this.replica.island) return refused('No vessel');
      if (this.cruising()) return refused(CRUISING);
      const helm = this.helmRefuses(command);
      if (helm !== null) return refused(helm);
      return this.press(command);
    };
    return {
      stage: () => seatCommand({ kind: 'stage' }),
      abort: () => seatCommand({ kind: 'abort' }),
      setSasEnabled: (on) => seatCommand({ kind: 'sas', on }),
      setSasMode: (mode: SasMode) => {
        if (!this.view.present) return refused('No vessel');
        // The three target modes hold on the selected vessel or port.
        if ((SAS_TARGET_MODES as readonly SasMode[]).includes(mode)) {
          if (this.view.target() === null) return refused('No vessel or port target');
          if (this.view.targetHold(mode) === null) return refused(mode === 'portAlign' ? 'No docking port to align' : 'No direction to the target');
        } else if (!SAS_MODES.includes(mode)) return refused('Unknown SAS mode');
        else if (mode === 'maneuver' && this.plan.nodes.length === 0) return refused('No maneuver node');
        return seatCommand({ kind: 'sasMode', mode });
      },
      setRcsEnabled: (on) => seatCommand({ kind: 'rcs', on }),
      toggleLegs: () => seatCommand({ kind: 'legs' }),
      toggleLights: () => seatCommand({ kind: 'lights' }),
      setFineControl: (on) => seatCommand({ kind: 'fineControl', on }),
      armTower: (on) => seatCommand({ kind: 'tower', on }),
      // DOCKING (the shard takes the three as island commands since
      // 4d0f6f94, and a pilot over the wire had no way to send them). The island executes them for the pilot at the
      // helm, and the replica's island takes each as the server's will: a port armed and "control from here" are
      // switches, shown at once; an undock divides the vessel, a structural command, shown at once only under the
      // presentation rule (`mayPredict`) and otherwise where the server's answer says.
      armPort: (portId, armed) => seatCommand({ kind: 'armPort', portId, armed }),
      undock: (portId) => seatCommand({ kind: 'undock', portId }),
      setControlPoint: (partKey) => seatCommand({ kind: 'controlPoint', partKey }),
      setNavballMode: (mode: NavballMode) => {
        if (!this.replica.island) return refused('No vessel');
        if (mode === 'target' && this.view.target() === null) return refused('No vessel or port target');
        if (mode !== 'surface' && mode !== 'orbit' && mode !== 'target') return refused('Unknown navball mode');
        const why = this.plan.chooseNavball(mode);
        if (why !== null) return refused(why);
        this.seat.sendReference();
        this.touch();
        return { ok: true };
      },
      setWarpLevel: (index) => {
        if (!Number.isFinite(index)) return refused('Invalid warp level');
        let warpIndex = Math.max(0, Math.min(WARP_LEVELS.length - 1, Math.round(index)));
        const most = warpIndex > MAX_PHYSICS_WARP_INDEX ? Math.max(MAX_PHYSICS_WARP_INDEX, lookAheadWarpIndex(utOfTick(this.replica.tick), this.burnAhead())) : Infinity;
        if (warpIndex > most) {
          if (WARP_LEVELS[most]! <= (this.clockNow()?.rate ?? 0)) return refused(BURN_AHEAD);
          warpIndex = most;
        }
        this.burnStop.asked = Infinity;
        const answer = this.timeRequest({ kind: 'setRate', warpIndex });
        // (Time runs faster then, but not as was asked: said as offline.)
        return answer.ok && warpIndex === most && most === MAX_PHYSICS_WARP_INDEX ? refused(BURN_AHEAD) : answer;
      },
      addNode: (ut) => {
        const id = this.plan.addNode(ut, this.replica.island ? this.replica.island.ut : 0);
        this.touch();
        return id;
      },
      setNode: (id, edit: NodeEdit) => {
        const problem = this.plan.setNode(id, edit);
        this.touch();
        return problem === null ? { ok: true } : refused(problem);
      },
      removeNode: (id) => {
        if (!this.plan.nodes.some((n) => n.id === id)) return refused('No such node');
        this.seat.dropNode(id, false);
        return { ok: true };
      },
      setTarget: (ref: TargetRef | null) => {
        // (Somebody on foot has an island and no craft to aim from.)
        if (!this.replica.island || this.view.empty) return refused('No vessel');
        if (ref !== null && ref.kind === 'body' && !this.defs.bodies[ref.id]) return refused('No such body');
        this.seat.setTarget(ref);
        this.driver.enter((s) => s.target(ref));
        return { ok: true };
      },
      cycleActiveVessel: () => refused('Choose the craft to sit in from your ships'),
      warpTo: (tick) => this.timeRequest({ kind: 'warpTo', tick }),
      jump: (to) => this.timeRequest('tick' in to ? { kind: 'jumpToTick', tick: to.tick } : { kind: 'jumpToClock', clockId: to.clockId }),
      hold: (on) => this.timeRequest({ kind: 'hold', on }),
      home: () => this.timeRequest({ kind: 'home' }),
      link: (accountId) => this.timeRequest({ kind: 'link', accountId }),
      unlink: (accountId) => this.timeRequest({ kind: 'unlink', accountId }),
      follow: (accountId) => this.timeRequest({ kind: 'follow', accountId }),
      meet: (accountId, atTick) => this.timeRequest({ kind: 'meet', accountId, atTick }),
      replyProposal: (proposalId, accept) => this.timeRequest({ kind: 'reply', proposalId, accept }),
      askAdvance: (vesselId) => this.timeRequest({ kind: 'askAdvance', vesselId }),
      invite: (accountId) => this.timeRequest({ kind: 'invite', accountId }),
    };
  }

  // ----------------------------------------------------------------------------------- reporting

  /** What `window.__test.net()` returns. */
  netStats(): NetStats {
    const r = this.replica.stats;
    const maxSize = r.correctionMax;
    return {
      rttMs: this.client.clock ? this.client.clock.rttMs : null,
      inputMarginMs: this.client.inputMarginMs,
      leadMs: this.leadMs,
      drainMs: this.drainMs,
      durableTick: this.durablePresented(),
      provisional: { open: this.provisionalOpen.length, told: this.provisionalCounts.told, cleared: this.provisionalCounts.cleared, takenBack: this.provisionalCounts.takenBack, saidTakenBack: this.provisionalCounts.saidTakenBack },
      corrections: { count: r.corrections, maxSize, sizes: r.correctionSizes, resynced: this.resynced, resyncedAtMs: this.resyncedAtMs },
      retimed: r.retimed,
      inputsLost: this.inputsLost,
      inputsDropped: this.inputsDropped,
      commandsDropped: this.commandsDropped,
      structuralFolded: this.structuralFolded,
      ownInputs: { ...this.replica.islandInputs(), differs: r.ownDiffers.count, differWords: [...r.ownDiffers.words] },
      reversals: this.reversals,
      reversalKeys: this.reversalKeys,
      rollbacks: r.rollbacks,
      replayTicks: r.replayTicks,
      deepestRollback: r.deepest,
      poseCorrections: r.poseCorrections,
      checksumMismatches: r.checksumMismatches,
      slowChecked: r.slowChecked,
      slowDiffered: r.slowDiffered,
      enters: r.enters,
      resyncsAsked: this.resyncsAsked,
      resyncReasons: this.resyncReasons,
      resync: { ...this.resyncCounts, standing: this.resyncStanding !== null || this.resyncKept !== null },
      bytes: { ...this.bytes },
      messages: this.messageCounts,
      predictedTick: this.tick,
      serverTick: this.serverTick(),
      near: this.near.stats,
      relevantGaps: this.census.gaps,
      cruise: { stoodBack: this.cruiseStoodBack, leftAheadTicks: this.cruiseLeftAhead },
      foreseen: { stands: this.stands.count, stoodMs: this.stands.totalMs + (this.standTick !== null ? this.scheduler.now() - this.standSinceMs : 0), longestMs: Math.max(this.stands.longestMs, this.standTick !== null ? this.scheduler.now() - this.standSinceMs : 0), looks: r.foresight.looks, heard: r.foresight.heard, letGo: r.foresight.letGo, replayed: r.foresight.replayed, standing: this.standTick !== null },
      ended: this.ended,
      seat: this.seatState,
      seatsRefused: this.seatsRefused,
    };
  }

  /** The state every vessel of the near tier is drawn with at the replica's tick (`NearSet.statesAt`): what the bots compare with the server's state at the same tick. */
  nearStates(): { tick: number; states: ReturnType<NearSet['statesAt']> } | null {
    const island = this.replica.island;
    if (!island && !this.onlooker) return null;
    const tick = this.onlooker?.tick ?? this.replica.tick;
    const states = this.near.statesAt(tick);
    if (island) for (const id of [...states.keys()]) if (island.member(id) !== null) states.delete(id);
    return { tick, states };
  }

  /** Predicted events the server has not confirmed yet (a test that ends a flight waits for none to be open). */
  get openPredictions(): number {
    let n = 0;
    for (const times of this.predicted.values()) n += times.length;
    return n;
  }

  /** The state of every member's origin about the island's body at the replica's tick (`Island.stateOf`): what the bots compare with the server's state at the same tick. */
  memberStates(): { tick: number; bodyId: string; states: Map<string, { r: Vec3; v: Vec3; thrusting: boolean; own: boolean }> } | null {
    const island = this.replica.island;
    if (!island) return null;
    const states = new Map<string, { r: Vec3; v: Vec3; thrusting: boolean; own: boolean }>();
    for (const m of island.members) {
      const s = island.stateOf(m.vessel.id);
      if (s) states.set(m.vessel.id, { r: { ...s.r }, v: { ...s.v }, thrusting: m.vessel.thrust > 0, own: m.vessel.id === this.activeId });
    }
    return { tick: island.tick, bodyId: island.bodyId, states };
  }

  /** The id of the vessel the session's view follows: the craft the pilot sits in, or the one that was left or lost (null before a seat). `seated` says which. */
  get activeVesselId(): string | null {
    return this.activeId;
  }

  /**
   * False while the pilot sits in NO vessel (`PresentedHost.seated`): after a detach that the server answered
   * (she stays between ships: no seat is taken in a survivor until a spawn or an attach is answered with one),
   * and while the view follows what is left of a craft that is gone from the island (debris, a wreck). The
   * snapshot then names no active vessel and states the neutral singleton blocks.
   */
  get seated(): boolean {
    return this.ended === null && !this.detached && this.onlooker === null && this.view.present;
  }

  /** The session has ended and says so (taken over by another session of the account; an island of the server it cannot read): how, and the word for the player. Null while it flies. */
  get endedWith(): { state: 'takenOver' | 'incompatible'; reason: string } | null {
    return this.ended;
  }

  /**
   * `SimSnapshot.followedVesselId`, stated AHEAD OF THE CONTRACT (the lead's word of 2026-12-03; the member
   * comes with the session switch's second fix round): THE VESSEL THE VIEW FOLLOWS. The craft the pilot sits
   * in while she sits in one (then equal to `activeVesselId`); otherwise what the session keeps in view (the
   * craft she left, what is left of the one that broke), or null before the first seat.
   */
  private follow(s: SimSnapshot): SimSnapshot {
    // (Nothing of hers in view - before her first seat is applied, a seat the island refused: `SeatState` - follows nothing.)
    (s as SimSnapshot & { followedVesselId: string | null }).followedVesselId = s.activeVesselId ?? (this.view.empty ? null : this.activeId);
    return s;
  }
}
