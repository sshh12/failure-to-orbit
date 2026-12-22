/**
 * The in-process session (docs/ARCHITECTURE.md 7.1, "Session", and 17.1; src/core/contracts/session.ts).
 *
 * `createSession(defs, scenarioId, { terrain })` is what the app loop, the pilots, the tools and the tests
 * hold: a `LocalSession` over the in-process universe of src/universe (a directory, its host of real
 * islands, `rules/local.json`), since session-switch (MIGRATION_V2 step 4.3). It speaks the v2 snapshot: the
 * render root at the active vessel's SOI body with a rebase when it changes, a private clock, craft blocks.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { LocalSession, LocalUniverse } from '@/core/contracts/session';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { CraftIdSource } from '@/sim';
import type { SessionStats } from './api';
import type { DebrisFate } from './debrisLog';
import { LocalUniverseSession, type LocalSessionOptions } from './local';
import { rehearsalOf, type Rehearsal, type RehearsalOptions } from './rehearsal';

export interface SessionOptions {
  /** The terrain authority the simulation collides with. */
  terrain: TerrainProvider;
  /** Where craft ids come from. Default: the local universe's seeded counter, so a session is reproducible. */
  ids?: CraftIdSource;
  /**
   * The render root of the snapshots (ARCHITECTURE section 3). 'soiBody' (the default): the origin of every
   * `...Root` field is the centre of the active vessel's SOI body. 'rootBody': the origin is the library's root
   * body and is never replaced, for a tool that wants every ROOT position of a whole flight about one body.
   */
  renderRoot?: 'soiBody' | 'rootBody';
  /**
   * The analysis of a vehicle about a launch body that the caller already has (`LocalSessionOptions.vehicleFacts`):
   * a launch asks here before it makes the analysis itself. Null = not known.
   */
  vehicleFacts?: LocalSessionOptions['vehicleFacts'];
  /**
   * A launch in slices, for a frame loop that must not stall (`LocalSessionOptions.launchSliceVertices`): the
   * craft's place is prepared that many vertices of the pad's collision surface per call of `advance`, and the
   * spawn is answered from the `advance` that finishes it. Absent: the whole launch in the request's own turn.
   */
  launchSliceVertices?: number;
}

/** Read-only diagnostics of a session for tests and tools (not part of the `LocalSession` contract). */
export interface SessionDiagnostics {
  /** What became of every vessel the session removed. */
  debrisLog(): readonly DebrisFate[];
  stats(): SessionStats;
  /** Clearance between the part envelopes of two vessels on the same body, m (null when unknown ids or different bodies). */
  clearance(vesselIdA: string, vesselIdB: string): number | null;
}

export type { DebrisFate, SessionStats };
/**
 * The presentation vessel (`VesselSnapshot.presentation`): a vehicle of the library standing on a pad as a
 * snapshot and nothing else, for a menu's turntable. A pure function of the library and of the body's snapshot:
 * no session is needed, none holds it. The app adds it to the snapshot it renders.
 */
export { presentationVessel, presentationVesselId, stagePieces, PRESENTATION_PIECE_GAP, type PresentationPlace, type PresentationOptions } from '@/sim/view/presentation';
export { LocalUniverseSession, type LocalSessionOptions } from './local';

const diagnostics = new WeakMap<LocalSession, SessionDiagnostics>();

/** Create the session of scenario `scenarioId` of the definition library, on the given terrain authority. */
export function createSession(defs: DefLibrary, scenarioId: string, options: SessionOptions): LocalUniverse {
  return createLocalSession(defs, scenarioId, options);
}

/**
 * The same session under its own type (`LocalUniverseSession`): for the tests and tools that read the
 * universe behind it (the directory, the host of islands, the pilot's island).
 */
export function createLocalSession(defs: DefLibrary, scenarioId: string, options: SessionOptions): LocalUniverseSession {
  const session = new LocalUniverseSession(defs, scenarioId, options);
  diagnostics.set(session, session);
  return session;
}

export { type Rehearsal, type RehearsalOptions } from './rehearsal';

/**
 * A REHEARSAL OF A LAUNCH, OFFERED IN SLICES (./rehearsal.ts has the whole of it): a second session of scenario
 * `scenarioId` on the same terrain authority, whose stages are pressed with the levers open, flown in frames and
 * thrown away, so that the flight's ignition, its clamps' release and its stagings are not the first run of
 * their code. The caller takes `slice()` when it has room for one, until it answers true; nothing of the flight
 * is touched (the flight after it is the same to the hash). `options` are the session's own (the terrain
 * authority the flight will use, `launchSliceVertices`, `vehicleFacts`) and the rehearsal's.
 * FOR A PAGE (no slice larger than a slice of a launch): `scenarioId` is the universe without a craft that the
 * flight's own session is made of, `launchSliceVertices` is given, and `launch` is the flight's own request -
 * the scratch craft is then launched by the session's sliced launch, one of its slices per `slice()`. Without
 * `launch` the scenario's own craft is launched in ONE slice (a third of a second on real ground).
 */
export function rehearse(defs: DefLibrary, scenarioId: string, options: SessionOptions & RehearsalOptions): Rehearsal {
  const { launch, presses, settleFrames, frameSeconds, maxFrames, ...session } = options;
  const own: RehearsalOptions = {};
  if (launch !== undefined) own.launch = launch;
  if (presses !== undefined) own.presses = presses;
  if (settleFrames !== undefined) own.settleFrames = settleFrames;
  if (frameSeconds !== undefined) own.frameSeconds = frameSeconds;
  if (maxFrames !== undefined) own.maxFrames = maxFrames;
  return rehearsalOf(() => createSession(defs, scenarioId, session), own);
}

/** The diagnostics of a session made by `createSession` or by `createLocalSession`. */
export function diagnosticsOf(session: LocalSession): SessionDiagnostics {
  const found = diagnostics.get(session);
  if (!found) throw new Error('diagnosticsOf: not a session made by createSession');
  return found;
}
