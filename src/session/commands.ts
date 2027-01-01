/**
 * The pilot's discrete commands (`PlayerCommands`). A command on the vessel is an input of the pilot's seat,
 * applied by the island at the clock's tick; planning commands are the view's; the warp level is the
 * session's ladder. (The session's debug interface is its own: `makeDebug` of local.ts.)
 */
import { SAS_MODES, SAS_TARGET_MODES, type CommandResult, type NavballMode, type NodeEdit, type PlayerCommands, type SasMode } from '@/core/contracts/controls';
import { MAX_PHYSICS_WARP_INDEX, WARP_LEVELS } from '@/core/contracts/defs';
import type { TargetRef } from '@/core/contracts/net';
import { dockFace, findPartByKey, type Vessel } from '@/sim/vessel';
import type { DefLibrary } from '@/core/contracts/defs';
import type { AdvanceReport, SeatCommand } from '@/sim/island';
import type { Planning } from '@/sim/view/planning';
import type { Presenter } from '@/sim/view/presenter';
import type { PilotSeat } from '@/sim/view/seat';

const ok: CommandResult = { ok: true };
const refuse = (reason: string): CommandResult => ({ ok: false, reason });

/** What the pilot's commands read and call of their session. */
export interface CommandHost {
  readonly defs: DefLibrary;
  readonly view: Pick<Presenter, 'present' | 'empty' | 'target' | 'targetHold' | 'entry'>;
  readonly seat: Pick<PilotSeat, 'input' | 'sendReference' | 'dropNode' | 'setTarget'>;
  readonly plan: Planning;
  readonly ladder: { readonly index: number; readonly max: number; readonly limitedBy: string | null };
  /** The pilot's vessel (null while the session has none: a universe nobody has entered), and every vessel of the session. */
  readonly active: Vessel | null;
  readonly roster: readonly Vessel[];
  readonly ut: number;
  /** Set to -1 when the warp limits must be looked at again. */
  warpStamp: number;
  touch(): void;
  /** What an input of the seat that was applied at once did. */
  absorb(report: AdvanceReport, ut0: number): void;
  setWarpIndex(index: number, reason: string | null): void;
  ensurePatches(): void;
  refreshWarp(): void;
}

/**
 * The commands of the seat, of the plan and of the warp level. `cycleActiveVessel` and the time requests are
 * the session's own (local.ts: they are about every island of the session and about its clock).
 */
export function makeCommands(w: CommandHost): Omit<PlayerCommands, 'cycleActiveVessel'> {
  /** A command of the seat on the active vessel: applied by the island now. */
  const seat = (command: SeatCommand, fallback: string): CommandResult => {
    const active = w.active;
    if (!w.view.present || active === null) return refuse('No vessel');
    const receipt = w.seat.input({ kind: 'command', command });
    const outcome = receipt.outcome;
    if (!outcome || !outcome.ok) return refuse(outcome?.reason ?? receipt.reason ?? fallback);
    if (receipt.report) w.absorb(receipt.report, w.ut);
    w.touch();
    return ok;
  };
  const structural = (kind: 'stage' | 'abort', why: string, fallback: string): CommandResult => {
    if (!w.view.present) return refuse('No vessel');
    if (w.ladder.index > MAX_PHYSICS_WARP_INDEX) w.setWarpIndex(0, why);
    const r = seat({ kind }, fallback);
    if (!r.ok) return r;
    w.plan.stageInfoDirty = true;
    w.plan.patchesDirty = true;
    w.warpStamp = -1;
    return ok;
  };
  return {
    stage: (): CommandResult => structural('stage', 'Staging', 'Staging refused'),
    abort: (): CommandResult => structural('abort', 'Abort', 'Abort refused'),
    setSasEnabled: (on: boolean): CommandResult => seat({ kind: 'sas', on }, 'No SAS on this vessel'),
    setSasMode: (mode: SasMode): CommandResult => {
      if (!w.view.present) return refuse('No vessel');
      // The three target modes hold on the selected vessel or port ('portAlign': on a port, with a port as the control part).
      if ((SAS_TARGET_MODES as readonly SasMode[]).includes(mode)) {
        if (w.view.target() === null) return refuse('No vessel or port target');
        if (w.view.targetHold(mode) === null) return refuse(mode === 'portAlign' ? 'No docking port to align' : 'No direction to the target');
        return seat({ kind: 'sasMode', mode }, 'Unknown SAS mode');
      }
      if (!SAS_MODES.includes(mode)) return refuse('Unknown SAS mode');
      if (mode === 'maneuver' && w.plan.nodes.length === 0) return refuse('No maneuver node');
      return seat({ kind: 'sasMode', mode }, 'Unknown SAS mode');
    },
    setRcsEnabled: (on: boolean): CommandResult => seat({ kind: 'rcs', on }, 'No RCS'),
    toggleLegs: (): CommandResult => seat({ kind: 'legs' }, 'No landing legs'),
    toggleLights: (): CommandResult => seat({ kind: 'lights' }, 'No lights'),
    setFineControl: (on: boolean): CommandResult => seat({ kind: 'fineControl', on }, 'No fine control'),
    armTower: (on: boolean): CommandResult => seat({ kind: 'tower', on }, 'No escape tower'),
    // Docking: the island executes the three for the pilot at the helm.
    armPort: (portId: string, armed: boolean): CommandResult => seat({ kind: 'armPort', portId, armed }, 'No such docking port'),
    undock: (portId: string): CommandResult => {
      if (!w.view.present) return refuse('No vessel');
      // (The vessel divides: an integrated step, as for a stage.)
      if (w.ladder.index > MAX_PHYSICS_WARP_INDEX) w.setWarpIndex(0, 'Undocking');
      const r = seat({ kind: 'undock', portId }, 'Undock refused');
      if (!r.ok) return r;
      w.plan.stageInfoDirty = true;
      w.plan.patchesDirty = true;
      w.warpStamp = -1;
      return ok;
    },
    setControlPoint: (partKey: string | null): CommandResult => seat({ kind: 'controlPoint', partKey }, 'Not a part to control from'),
    setNavballMode: (mode: NavballMode): CommandResult => {
      // 'target' shows the velocity relative to the selected vessel or port.
      if (mode === 'target' && w.view.target() === null) return refuse('No vessel or port target');
      if (mode !== 'surface' && mode !== 'orbit' && mode !== 'target') return refuse('Unknown navball mode');
      const why = w.plan.chooseNavball(mode);
      if (why !== null) return refuse(why);
      // (With nobody in the universe the mode is the plan's alone: there is no seat whose reference could follow it.)
      if (!w.view.empty) w.seat.sendReference();
      w.touch();
      return ok;
    },
    setWarpLevel: (index: number): CommandResult => {
      if (!Number.isFinite(index)) return refuse('Invalid warp level');
      const want = Math.max(0, Math.min(WARP_LEVELS.length - 1, Math.round(index)));
      if (want <= w.ladder.index) {
        w.setWarpIndex(want, null);
        return ok;
      }
      w.ensurePatches();
      w.warpStamp = -1;
      w.refreshWarp();
      const allowed = Math.min(want, w.ladder.max);
      const reason = allowed < want ? (w.ladder.limitedBy ?? 'Warp limited') : null;
      w.setWarpIndex(Math.max(allowed, w.ladder.index), reason);
      w.warpStamp = -1;
      if (allowed < want) return { ok: allowed > MAX_PHYSICS_WARP_INDEX || want <= MAX_PHYSICS_WARP_INDEX, reason: reason ?? undefined } as CommandResult;
      return ok;
    },
    addNode: (ut: number): string => {
      const id = w.plan.addNode(ut, w.ut);
      w.warpStamp = -1;
      w.touch();
      return id;
    },
    setNode: (id: string, edit: NodeEdit): CommandResult => {
      const why = w.plan.setNode(id, edit);
      if (why !== null) return refuse(why);
      w.warpStamp = -1;
      w.touch();
      return ok;
    },
    removeNode: (id: string): CommandResult => {
      if (!w.plan.nodes.some((n) => n.id === id)) return refuse('No such node');
      w.seat.dropNode(id, false);
      return ok;
    },
    setTarget: (ref: TargetRef | null): CommandResult => {
      // (A target is selected from a vessel: with nobody in the universe there is none to select it from.)
      if (w.view.empty) return refuse('No vessel');
      // A body, a vessel of this clock, or a docking port of one. A refused target leaves the one that was selected.
      if (ref !== null && ref.kind === 'body' && !w.defs.bodies[ref.id]) return refuse('Unknown body');
      if (ref !== null && ref.kind !== 'body') {
        const id = ref.kind === 'vessel' ? ref.id : ref.vesselId;
        const vessel = w.roster.find((x) => x.id === id && w.view.entry(x) !== null);
        if (!vessel) return refuse('Unknown vessel');
        if (vessel === w.active) return refuse('A vessel cannot target itself');
        if (ref.kind === 'port') {
          const part = vessel.parts[findPartByKey(vessel, ref.portId)];
          if (!part || dockFace(part) === null) return refuse('Unknown docking port');
        }
      }
      w.seat.setTarget(ref);
      return ok;
    },
  };
}

