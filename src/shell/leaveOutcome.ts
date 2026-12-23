/**
 * The flight menu's "If you leave now" (U16; frontend-ux 5.16), computed from the snapshot and
 * the rules in force. What U16 does on an explicit leave: the throttle is closed at the leave tick; then a
 * quiescent vessel becomes passive at its head, and any other is flown to rest by an unattended run with no
 * invented input (no stage fired, no chute opened); a private clock ends with its last pilot. The lines say which of these
 * applies to the craft as it is now, and for how long the ship is kept (`expiry.craftRetention`).
 *
 * Also the page's leave-guard rule (`shouldGuardUnload`): only a flight under way arms the browser's "leave
 * this page?" question; a session without an active vessel (the menu, a lobby) never does.
 */
import type { PadState, UniverseRules } from '@/core/contracts/net';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { NumberFormat } from './format';
import { retentionSentence } from './rulesView';

export interface LeaveOutcome {
  /** The craft's state in one line ("ENGINES FIRING 64 % · SAS PROGRADE"), for the menu's header. */
  status: string;
  /** What happens if the player leaves now, one sentence per effect, most important first. */
  lines: string[];
  /** 'calm' when nothing is lost by leaving now; 'caution' when the craft is under power, in an atmosphere or on an impact course. */
  tone: 'calm' | 'caution';
}

const activeOf = (s: SimSnapshot): VesselSnapshot | null => (s.activeVesselId === null ? null : (s.vessels.find((v) => v.id === s.activeVesselId) ?? null));

/** The page's leave guard: true only while a flight is under way (an active vessel that has left the pad or started elsewhere, and is not lost). */
export function shouldGuardUnload(s: SimSnapshot): boolean {
  if (s.activeVesselId === null || s.mission.failed) return false;
  if (s.staging.nextStage > 0) return true;
  // A session started from a scenario that does not begin on a pad is a flight from its first frame; a session
  // without a scenario (a lobby) has a flight under way once its vessel has fired a stage (above).
  return s.scenario !== null && s.scenario.startKind !== 'pad';
}

/**
 * Whether the craft STILL STANDS ON ITS PAD - has not cleared it - as the pads store states it: true when a pad of the
 * store, 'reserved' or 'occupied', names it (a shared universe keeps a vehicle on its pad's record until it has
 * cleared the pad, src/universe/pads.ts `padCleared`; a `LocalSession` likewise, src/session/local.ts `onPad`); null
 * when none does - it has cleared its pad, or the store watches no pad of its site: not stated.
 */
export function standsOnItsPad(pads: readonly Pick<PadState, 'vesselId' | 'state'>[], vesselId: string | null): true | null {
  if (vesselId === null) return null;
  return pads.some((p) => p.vesselId === vesselId && (p.state === 'reserved' || p.state === 'occupied')) ? true : null;
}

/**
 * `practice`: a LocalSession (offline): nothing of it is kept, and the lines say so instead of the retention rule.
 * `onItsPad`: whether the craft still stands on its pad (`standsOnItsPad`); null or absent = not stated.
 *
 * A CRAFT THAT HAS NOT CLEARED ITS PAD GOES BACK TO THE HANGAR WHEN IT IS LEFT, FLOWN OR NOT, ON EVERY UNIVERSE
 * (request session-switch-14 and the lead's rulings of 2026-12-08: "one rule in every universe"; the line is the
 * pad's clearance, the rules' `pads.clearAltitude` over the pad and `pads.clearDistance` from it). So there is ONE
 * SENTENCE for it, wherever it is short of the clearance: "<name> goes back to the hangar and the pad is released.
 * Nothing is lost, and nothing is added to My Ships." - in its clamps (`situation` 'prelaunch', which can only be on
 * its pad), and OFF ITS CLAMPS AND NOT YET CLEAR, where the situation alone would say "flies on unattended" (50 m up)
 * or "stays where it is" (hopped and down on the pad again): there the pads store says it (`onItsPad`). The status
 * says what the craft is doing; the lines say only what leaving does, and a craft that goes back has nothing else to
 * lose (no throttle line, no retention line). The page's own universe (a `LocalSession`: `detach`, `attach`,
 * `cycleActiveVessel` and a launch from the seat roll such a craft back and free its pad) and a server's (the
 * directory gives the pad up at the leave: src/universe/sessions.ts `leaveSeat` -> pads.ts `padGivenUp`) do it alike.
 * A craft that has cleared its pad keeps the sentences of where it is.
 * HISTORY: from 2026-12-03 a craft that WAS flown "stays on its pad" and was kept in My
 * Ships, and until 2026-12-08 a never-flown one waited on its pad on the
 * page's own universe; both sentences are gone with those behaviours. The fifth argument was `seatFlown` (flown or
 * not) until request shell-menu-15. FOR app-integration-2: where a server holds the pad for the reservation's
 * seconds after a leave, the sentence follows `PadState.state` and those seconds.
 */
export function leaveOutcome(s: SimSnapshot, rules: UniverseRules, fmt: Pick<NumberFormat, 'apsis' | 'duration' | 'number'>, practice = false, onItsPad: true | null = null): LeaveOutcome | null {
  const formatApsis = fmt.apsis;
  const formatDuration = fmt.duration;
  const v = activeOf(s);
  if (!v) return null;
  const r = s.readouts;
  const name = v.name;
  const powered = r.throttle > 0 && r.thrust > 0;
  const lines: string[] = [];
  let caution = false;
  let inPeril = false;
  const statusParts: string[] = [];
  if (powered) statusParts.push(`ENGINES FIRING ${Math.round(r.throttle * 100)} %`);
  if (r.sasEnabled) statusParts.push(`SAS ${r.sasMode.replace(/([A-Z])/g, ' $1').toUpperCase()}`);

  if (v.situation === 'prelaunch' || onItsPad === true) {
    statusParts.unshift(situationWord(v.situation, r, formatApsis));
    // Rolled back at the leave, flown or not, not kept: a craft that has not cleared its pad is no ship of the account.
    lines.push(practice ? `${name} goes back to the hangar. Practice keeps nothing.` : `${name} goes back to the hangar and the pad is released. Nothing is lost, and nothing is added to My Ships.`);
    return { status: statusParts.join(' · '), lines, tone: 'calm' };
  }
  if (powered) {
    caution = true;
    lines.push(`The throttle closes the moment you leave (it is at ${Math.round(r.throttle * 100)} %).`);
  }
  const impact = s.patches.current.find((p) => p.endReason === 'impact');
  statusParts.unshift(situationWord(v.situation, r, formatApsis));
  switch (v.situation) {
    case 'landed':
    case 'splashed':
      lines.push(`${name} stays where it is.`);
      break;
    case 'orbiting':
      lines.push(`${name} stays in its orbit (periapsis ${formatApsis(r.periapsisAltitudeAsl)}).`);
      break;
    case 'escaping':
      lines.push(`${name} coasts on along its escape path.`);
      break;
    case 'flying':
    case 'suborbital': {
      caution = true;
      inPeril = true;
      if (impact) lines.push(`${name} is on a course to the ground and reaches it in ${formatDuration(impact.tEnd - s.ut)}: nobody fires a stage or opens a parachute for you.`);
      else lines.push(`${name} flies on unattended until it comes to rest or is destroyed: nobody fires a stage or opens a parachute for you.`);
      break;
    }
  }
  if (v.crafts.length > 1) {
    lines.push('The assembly stays docked; the helm passes to another pilot aboard, if there is one.');
  }
  // (What a pilot leaves ahead of the live clock is taken back to it by the directory, where nothing is in its way.)
  if (!practice && s.time.clockKind === 'private' && s.time.relation === 'ahead') lines.push('Your clock is ahead of the live one: landed or in a stable orbit, the ship goes home to it once none of your friends is ahead any more and its place there is free. Until then others meet it once the live clock has caught up.');
  // What renews what: the owner's last SESSION, and any session renews every craft.
  lines.push(practice ? 'This is Practice: nothing is kept when you leave.' : `${inPeril ? 'If it survives, it' : 'It'} is saved in My Ships. ${retentionSentence(rules, fmt)}`);
  return { status: statusParts.join(' · '), lines, tone: caution ? 'caution' : 'calm' };
}

/** The first word of the status: where the craft is. (In orbit, the apsides above the body's true surface, as the HUD's orbit block states them: src/ui/model.ts `shownApsides`; request presentation-sweep-12.) */
function situationWord(situation: VesselSnapshot['situation'], r: SimSnapshot['readouts'], formatApsis: NumberFormat['apsis']): string {
  switch (situation) {
    case 'prelaunch':
      return 'ON THE PAD';
    case 'landed':
      return 'LANDED';
    case 'splashed':
      return 'SPLASHED DOWN';
    case 'orbiting':
      return `ORBITING · ${formatApsis(r.apoapsisAltitudeAsl)} × ${formatApsis(r.periapsisAltitudeAsl)}`;
    case 'escaping':
      return 'ESCAPING';
    case 'flying':
      return 'IN THE ATMOSPHERE';
    case 'suborbital':
      return 'SUBORBITAL';
  }
}
