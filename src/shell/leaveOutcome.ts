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
import type { PadState, ShipRecord, UniverseRules } from '@/core/contracts/net';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { NumberFormat } from './format';
import { formatSpan, retentionSentence } from './rulesView';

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

/** How many vehicles of the player stand ready on their pads with nobody aboard, besides `vesselId`: the directory says so of each ship (`ExpiryView.rule`). */
export function standingReady(ships: readonly Pick<ShipRecord, 'vesselId' | 'sessionState' | 'expiry'>[], vesselId: string | null): number {
  return ships.filter((s) => s.vesselId !== vesselId && s.sessionState === 'idle' && s.expiry.rule === 'pads').length;
}

/**
 * `practice`: a LocalSession (offline): nothing of it is kept, and the lines say so instead of the retention rule.
 * `onItsPad`: whether the craft still stands on its pad (`standsOnItsPad`); null or absent = not stated.
 *
 * A CRAFT THAT HAS NOT CLEARED ITS PAD is no ship to keep. On a shared universe one that still stands there with its
 * engines out, at everybody's time, stands ready for its pilot's return (`pads.preparedStay`), unless as many of the pilot's
 * as may do so already (`standing`: `standingReady`); any other goes back to the
 * hangar and its pad is free: `situation` 'prelaunch' says it stands there, and off its clamps, where the situation alone
 * would say "flies on unattended" or "stays where it is", the pads store does (`onItsPad`). The page's own universe
 * (`ownUniverse`, and Practice) has one pilot and pads of its own: always the hangar.
 */
export function leaveOutcome(s: SimSnapshot, rules: UniverseRules, fmt: Pick<NumberFormat, 'apsis' | 'duration' | 'number'>, practice = false, onItsPad: true | null = null, ownUniverse = false, standing = 0): LeaveOutcome | null {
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
    const stands = v.situation === 'prelaunch' && !powered && s.time.relation === 'live' && standing < rules.pads.preparedPerAccount;
    lines.push(!practice && !ownUniverse && stands ? `${name} stands ready on its pad: come back to it within ${formatSpan(rules.pads.preparedStay, (x, d = 0) => fmt.number(x, d))}. If a launch waits for the pad it goes back to the hangar. Nothing is lost.` : practice ? `${name} goes back to the hangar. Practice keeps nothing.` : `${name} goes back to the hangar and the pad is released. Nothing is lost, and nothing is added to My Ships.`);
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
