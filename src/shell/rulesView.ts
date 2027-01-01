/**
 * "How this universe works" (frontend-ux 5.13): the rules screen's text, built from the
 * rules document in force (`UniverseRules`). Every number on it is a field of the document, read here and
 * written with the game's one number rule (`NumberFormat.number`); none is a literal, so a universe with other
 * rules (staging, local) renders its own numbers with no code change. A duration a document states as the
 * largest exact number ("nothing expires" in the local rules) reads as "never".
 *
 * What the screen must state is ARCHITECTURE 15.5's table, in the player's words: WHAT RENEWS WHAT (any visit
 * of the owner renews every ship of the owner), THE PRESSURE RULE (above a share of the cap the ships of the
 * players least likely to return are kept for a shorter time, down to two floors), DOCKING'S EFFECT (a docked
 * ship is never removed alone; an assembly lives as long as its most recently active owner) and WHICH CLOCK
 * (the wall clock). Those four are the `headlines`: four large read-outs first, the detail behind them in
 * `sections`.
 */
import type { PadClass, UniverseRules } from '@/core/contracts/net';
import type { NumberFormat } from './format';

export interface RuleLine {
  /** The rules field the line states (dotted path into `UniverseRules`), for tests and the "changed" mark; '' for a line that states none. */
  field: string;
  text: string;
}

export type RuleSectionId = 'ships' | 'time' | 'collisions' | 'docking' | 'pads' | 'leaving' | 'shared';

export interface RuleSection {
  id: RuleSectionId;
  title: string;
  /** One line under the title in the topic list. */
  summary: string;
  lines: RuleLine[];
}

/** One of the four large read-outs: a label, the value with its unit, and one line of what it means. */
export interface RuleHeadline {
  id: 'kept' | 'pressure' | 'docked' | 'clock';
  field: string;
  label: string;
  value: string;
  caption: string;
}

export interface RulesView {
  /** "Rules default · version 3" and when it took effect. */
  heading: string;
  effective: string;
  headlines: RuleHeadline[];
  sections: RuleSection[];
}

/** Pads a vehicle of each class may use across the launch complex (from the site files), for the launches-per-hour line. */
export type PadsByClass = Record<PadClass, number>;

const NBSP = ' ';

/**
 * What a player notices of the Earth's frame: the Earth's orbit
 * follows the equinox of date (its own seasons), every other body the J2000 frame, so the Earth stands ahead of
 * its real place by the general precession, 0.4 to 0.7 degrees between 2030 and 2050, and a transfer window
 * falls about a day from the real calendar date. The figures are the ephemeris' (solar-system-sim's review 1,
 * finding 11), not rules of a universe: they are stated here once, in that package's words.
 */
const EARTH_FRAME_NOTE =
  'The planets and moons follow fitted orbits of the real solar system. The Earth keeps the calendar of its own seasons, which puts it up to 0.7 degrees ahead of its real place through 2050: launch windows to other planets fall within about a day of the real dates.';

/** True for a duration that a document states as "never" (local rules: the largest number a double carries exactly). */
export const isNever = (seconds: number): boolean => !Number.isFinite(seconds) || seconds >= Number.MAX_SAFE_INTEGER;

/** The plain grouping used when no formatter is handed in (tests of the span words alone). */
const plain = (x: number, decimals = 0): string => x.toFixed(decimals);
type Num = (x: number, decimals?: number) => string;

/** A number with as many decimals as it needs and at most two ("1 500", "2.5", "0.04"), by the number rule. */
const tidy = (x: number, num: Num): string => {
  const a = Math.abs(x);
  const d = a >= 10 || Number.isInteger(x) ? 0 : a >= 1 ? 1 : 2;
  const rounded = Number(x.toFixed(d));
  return num(rounded, Number.isInteger(rounded) ? 0 : d);
};

/** A span of time in words: "45 s", "15 min", "2 h", "14 days", "250 years"; "never" for a document's never. */
export function formatSpan(seconds: number, num: Num = plain): string {
  if (isNever(seconds)) return 'never';
  const a = Math.abs(seconds);
  if (a < 120) return `${tidy(seconds, num)}${NBSP}s`;
  if (a < 2 * 3600) return `${tidy(seconds / 60, num)}${NBSP}min`;
  if (a < 2 * 86400) return `${tidy(seconds / 3600, num)}${NBSP}h`;
  if (a < 2 * 365.25 * 86400) return `${tidy(seconds / 86400, num)}${NBSP}days`;
  return `${tidy(seconds / (365.25 * 86400), num)}${NBSP}years`;
}

/** A distance in words: "50 m", "1.5 km", "100 AU" above a hundredth of an astronomical unit. */
export function formatReach(m: number, num: Num = plain): string {
  const AU = 149_597_870_700;
  if (m >= 0.01 * AU) return `${tidy(m / AU, num)}${NBSP}AU`;
  if (m >= 1000) return `${tidy(m / 1000, num)}${NBSP}km`;
  return `${tidy(m, num)}${NBSP}m`;
}

const line = (field: string, text: string): RuleLine => ({ field, text });

/** Launch slots per wall hour of `pads` pads at a mean cycle of `cycle` seconds; null without a cycle. */
const perHour = (pads: number, cycle: number): number | null => (cycle > 0 && Number.isFinite(cycle) ? (pads * 3600) / cycle : null);

export function rulesView(rules: UniverseRules, fmt: Pick<NumberFormat, 'number'>, formatWallDate: (wallMs: number) => string, pads: PadsByClass | null = null): RulesView {
  const num: Num = (x, d = 0) => fmt.number(x, d);
  const n = (x: number): string => tidy(x, num);
  const span = (s: number): string => formatSpan(s, num);
  const reach = (m: number): string => formatReach(m, num);
  const tonnes = (kg: number): string => `${n(kg / 1000)}${NBSP}t`;
  const metres = (m: number): string => `${n(m)}${NBSP}m`;
  const speed = (mps: number): string => `${n(mps)}${NBSP}m/s`;
  const share = (x: number): string => `${n(x * 100)}${NBSP}%`;
  const t = rules.time;
  const e = rules.expiry;
  const p = rules.pads;
  const d = rules.disconnect;
  const c = rules.contact;
  const k = rules.docking;
  const keptFor = isNever(e.craftRetention) ? 'for ever' : span(e.craftRetention);
  const never = isNever(e.craftRetention);

  const padLines: RuleLine[] = [
    line('pads.reservationHold', `A pad you choose is held for you for ${span(p.reservationHold)}: the briefing and the flight down.`),
    line('pads.maxStay', `On the pad you have ${span(p.maxStay)}, and ${span(p.stayExtension)} more while your engines run. Stay longer and the craft is rolled back to the hangar: nothing is lost, the pad goes to the next launch.`),
    line('pads.preparedStay', `Step out of a craft that still stands on its pad and it stands ready there for you, for ${span(p.preparedStay)} at a time. You can also have one stood ready ahead of time, for you, your linked pilots or anyone: ${n(p.preparedPerAccount)} at a time. When launches wait for the pad you are told, and have ${span(p.preparedNotice)} to board one you ordered.`),
    line('pads.disconnectGrace', `Lose the connection before you have reached the craft and it is rolled back after ${span(p.disconnectGrace)}.`),
    line('pads.clearAltitude', `The pad is free again once you are above ${reach(p.clearAltitude)} and ${reach(p.clearDistance)} away, plus ${span(p.safingTime)} to make it safe.`),
    line('pads.classLimits', `Pads come in three sizes. Light: up to ${tonnes(p.classLimits.light.maxLiftoffMass)} and ${metres(p.classLimits.light.maxDiameter)} across. Medium: ${tonnes(p.classLimits.medium.maxLiftoffMass)} and ${metres(p.classLimits.medium.maxDiameter)}. Heavy: ${tonnes(p.classLimits.heavy.maxLiftoffMass)} and ${metres(p.classLimits.heavy.maxDiameter)}. A pad takes its size and anything smaller.`),
  ];
  if (pads) {
    const rate = (cls: PadClass): string => {
      const r = perHour(pads[cls], p.meanCycle);
      return r === null ? `${n(pads[cls])} pads` : `${n(Math.round(r))} launches an hour from ${n(pads[cls])} pads`;
    };
    padLines.push(line('pads.meanCycle', `One launch takes a pad about ${span(p.meanCycle)}. That gives a light craft ${rate('light')}, a medium craft ${rate('medium')} and a heavy craft ${rate('heavy')}.`));
  } else padLines.push(line('pads.meanCycle', `One launch takes a pad about ${span(p.meanCycle)}.`));
  padLines.push(
    line('time.cohortOfferWait', `When every pad of your size is taken you wait in a visible queue: your place, an estimate, and a way out. From a wait of ${span(t.cohortOfferWait)} you may instead start ahead of everyone on a clock of your own group (groups of ${span(t.cohortBucket)}, up to ${span(t.cohortHorizon)} ahead).`),
    line('pads.towRadius', `You may walk, drive, land and park near a pad. Only what stands on its mount blocks it. When a launch is about to begin, craft that stand near with nobody aboard are towed to the pad's parking row; nothing you own is deleted. Wreckage is cleared.`),
    line('pads.rangeSafetyAltitude', `The range destroys one thing only: a launch from a pad that fails and falls on a pad where another vehicle stands, below ${reach(p.rangeSafetyAltitude)}, ${span(p.rangeWarning)} after it was warned. Once you have been above ${reach(p.rangeTop)} or have landed, it leaves you alone.`),
  );

  return {
    heading: `Rules ${rules.id} · version ${n(rules.version)}`,
    effective: rules.effectiveWallMs > 0 ? `in force since ${formatWallDate(rules.effectiveWallMs)}` : 'in force since this universe began',
    headlines: [
      {
        id: 'kept',
        field: 'expiry.craftRetention',
        label: 'Your ships are kept',
        value: never ? 'For ever' : span(e.craftRetention),
        caption: never ? 'Nothing here expires.' : 'after your last visit ends. Any visit renews every ship you own; after that a ship stays where it is, and whoever takes it first has it.',
      },
      {
        id: 'pressure',
        field: 'expiry.pressureFloor',
        label: 'When the universe is crowded',
        value: never ? 'No change' : `Safe for ${span(e.pressureFloor)}`,
        caption: never ? 'Ships are never removed for space.' : `Above ${share(e.pressureStart)} full, what was left behind goes: debris, wrecks, then ships nobody came back to. Never one whose owner was here that lately.`,
      },
      {
        id: 'docked',
        field: 'expiry.structureRetention',
        label: 'A docked ship',
        value: 'Stays docked',
        caption: never ? 'It is never removed alone.' : `It is never removed alone. A station is kept for ${span(e.structureRetention)} after the last visit of any owner aboard.`,
      },
      {
        id: 'clock',
        field: 'expiry.outageExtensionThreshold',
        label: 'The clock that counts',
        value: 'Real time',
        caption: `Wall-clock days, whatever your ship's own clock says. An outage over ${span(e.outageExtensionThreshold)} is added back.`,
      },
    ],
    sections: [
      {
        id: 'ships',
        title: 'Your ships stay',
        summary: never ? 'Kept for ever' : `Kept ${keptFor} after your last visit`,
        lines: [
          line(
            'expiry.craftRetention',
            never
              ? 'Your ships are kept for ever.'
              : `Every ship you own is kept for ${keptFor} after your last visit. Nothing expires while you are online: a ship's entry then says "kept while its owner is online", and the ${keptFor} begin when your visit ends. Any visit renews all of them at once: you do not have to fly each one.`,
          ),
          line('expiry.structureRetention', isNever(e.structureRetention) ? 'Stations and structures are kept for ever.' : `Stations and structures, and what is docked to one, are kept for ${span(e.structureRetention)} after the last visit of any owner aboard.`),
          line('expiry.shipSlots', `You can own ${n(e.shipSlots)} ships and, apart from them, ${n(e.structureSlots)} structures. One you abandon while it is docked counts until its station is gone. One launch more is refused and told which of them you left longest ago; nothing is removed for it.`),
          line('', 'A docked ship is never removed alone, and the visits of any owner aboard keep all of it.'),
          line('', "A ship past its time stays where it is: come back before anybody has taken it and it is simply yours again. A ship you abandon is gone at once; one that is docked, or that another pilot sits in, stays and is nobody's. Whoever boards a ship that is nobody's has it."),
          line(
            'expiry.pressureStart',
            never
              ? 'Ships are never removed to make space.'
              : `Crowding: above ${share(e.pressureStart)} of ${n(e.lobbyObjectCap)} stored objects, what was left behind goes, the longest left first: debris, wrecks, ships nobody owns, and then ships and at last stations whose owners' time has run out. Never one whose owner was here in the last ${span(e.pressureFloor)}. No launch is refused for space while any of that remains.`,
          ),
          line('expiry.outageExtensionThreshold', `These deadlines run in real time (the wall clock), not on a ship's own clock. An outage longer than ${span(e.outageExtensionThreshold)} extends every deadline by its length.`),
          line('expiry.debrisRetention', `Debris (a piece that is no craft any more) is removed ${span(e.debrisRetention)} after it has drifted clear of every craft, and you may have ${n(e.debrisPerAccount)} pieces at most. A wreck, what is left of a craft nobody can fly any more, is removed after ${span(e.wreckRetention)}.`),
          line('expiry.lostDistance', `A craft more than ${reach(e.lostDistance)} from the centre of the system is lost.`),
          line('expiry.accountRetention', isNever(e.accountRetention) ? 'A callsign with no ships is kept for ever.' : `A callsign with no ships is deleted ${span(e.accountRetention)} after its last visit.`),
        ],
      },
      {
        id: 'time',
        title: 'Time and warp',
        summary: `1x near others · warp alone or by agreement`,
        lines: [
          line('time.physicsWarpMax', `Near other craft time runs at 1x. Under thrust or in an atmosphere warp is held to ${n(t.physicsWarpMax)}x.`),
          line('time.launchRangeRadius', `Within ${reach(t.launchRangeRadius)} of a launch site and below ${reach(t.launchRangeAltitude)} there is no warp.`),
          line('time.readyCheckTime', `Warp among several players is a proposal: everyone has ${span(t.readyCheckTime)} to agree.`),
          line('time.encounterLeadTime', `Warp ends ${span(t.encounterLeadTime)} before you would pass within ${metres(t.encounterMargin)} of another craft.`),
          line('time.leadCap', `Alone you may run ahead of the live clock, never more than ${span(t.leadCap)}. Landed or in a stable orbit you can come home to it.`),
          line('time.homeInterval', `From orbit you can come home once every ${span(t.homeInterval)}.`),
          line('time.advanceLimitDefault', t.advanceLimitDefault > 0 ? `You may take another pilot's parked ship up to ${span(t.advanceLimitDefault)} ahead with you, a station part up to ${span(t.advanceLimitStation)}, unless its owner says otherwise.` : `Ahead of the live clock other pilots' parked ships are not touched: they stay in the present.`),
        ],
      },
      {
        id: 'collisions',
        title: 'Collisions are real',
        summary: `Parts break above ${speed(c.defaultCrashTolerance)}`,
        lines: [
          line('contact.defaultCrashTolerance', `Craft hit each other. A part breaks in a contact faster than ${speed(c.defaultCrashTolerance)} unless it is built for more.`),
          line('contact.hypervelocitySpeed', `Above ${speed(c.hypervelocitySpeed)} of closing speed both craft are destroyed.`),
          line('contact.fragmentLifetime', `A collision leaves at most ${n(c.maxFragmentsPerCollision)} pieces; those under ${n(c.fragmentMassLimit)}${NBSP}kg are gone after ${span(c.fragmentLifetime)}.`),
          line('', 'Blocking a player hides their name and messages. Their craft stays solid.'),
        ],
      },
      {
        id: 'docking',
        title: 'Docking and shared control',
        summary: `Up to ${n(k.maxCraftPerAssembly)} craft in one station`,
        lines: [
          line('docking.hardDockDwell', `Ports latch when they are held together for ${span(k.hardDockDwell)}: within ${n(k.hardDockOffset * 1000)}${NBSP}mm, ${n(k.hardDockAngleDeg)}° and ${n(k.hardDockSpeed * 1000)}${NBSP}mm/s.`),
          line('', 'Anybody may dock with your ship and come aboard. Only you fly it, until you let anyone: My ships, “Who may fly it”.'),
          line('', 'One pilot flies a docked station. When they leave it, the helm passes to another pilot aboard.'),
          line('docking.maxCraftPerAssembly', `A station holds at most ${n(k.maxCraftPerAssembly)} craft and ${n(k.maxPartsPerAssembly)} parts.`),
          line('docking.portCooldownTime', `After undocking, the two ports refuse each other for ${span(k.portCooldownTime)} or until they are ${metres(k.portCooldownDistance)} apart.`),
        ],
      },
      {
        id: 'pads',
        title: 'Pads and launches',
        summary: `${span(p.maxStay)} on the pad · a visible queue when full`,
        lines: padLines,
      },
      {
        id: 'leaving',
        title: 'Leaving and lost connections',
        summary: `Your flight is carried for ${span(d.reconnectGrace)}`,
        lines: [
          line('disconnect.lossTimeout', `A connection counts as lost after ${span(d.lossTimeout)} of silence.`),
          line('disconnect.engineCheck', `Your stick is released at once and the SAS holds the craft steady. The engines burn on only while it would come down within the ${span(d.reconnectGrace)} your flight is carried for; otherwise they stop within ${span(d.engineCheck)}.`),
          line('disconnect.reconnectGrace', `The server carries your flight for ${span(d.reconnectGrace)}. After that, or when you leave, the throttle closes. A ship in orbit stays in its orbit; any other flies on unattended until it is at rest or destroyed. Nobody stages or opens a parachute for you.`),
        ],
      },
      {
        id: 'shared',
        title: 'One shared universe',
        summary: 'The server decides every outcome',
        lines: [
          line('', 'The server simulates everything. What you see is what everyone sees, and nothing is decided on your machine.'),
          line('', EARTH_FRAME_NOTE),
          line('expiry.lobbyObjectCap', `A universe holds at most ${n(e.lobbyObjectCap)} stored objects.`),
          line('limits.commandsPerSecond', `No cheats exist. A connection may send ${n(rules.limits.commandsPerSecond)} commands and ${n(rules.limits.inputsPerSecond)} control inputs a second.`),
          line('limits.accountsPerAddressPerHour', `At most ${n(rules.limits.accountsPerAddressPerHour)} new callsigns per address per hour.`),
        ],
      },
    ],
  };
}

/**
 * The retention rule as one sentence for a screen that states it in passing (My Ships, the briefing, the flight
 * menu): what renews what, exactly as ARCHITECTURE 15.5 has it.
 */
export function retentionSentence(rules: UniverseRules, fmt: Pick<NumberFormat, 'number'>): string {
  if (isNever(rules.expiry.craftRetention)) return 'Your ships are kept.';
  // The directory counts from the END of the owner's last session: while a session exists nothing of the owner's lapses.
  return `Your ships are kept for ${formatSpan(rules.expiry.craftRetention, (x, d = 0) => fmt.number(x, d))} after your last visit ends; any visit renews all of them.`;
}
