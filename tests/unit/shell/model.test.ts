/**
 * The shell's pure models: the state machine (every state reachable, back from every screen), pads and waits
 * per class (counts from the site files, rates from the rules), the rules screen (default and staging render
 * different numbers with no code change), the solar view, the leave line and the leave guard.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, LaunchSiteDef, PadDef } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, type PadState } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { createShellMachine, DEPLOY_STEPS, HUB_TABS, INITIAL_SHELL_STATE, MAIN_STATES, stateName, transition, type ShellState } from '@/shell/machine';
import { classOutlook, launchesPerHour, padHosts, padRows, padTakes, usableClasses } from '@/shell/pads';
import { formatSpan, retentionSentence, rulesView } from '@/shell/rulesView';
import { solarViewAt } from '@/shell/solar';
import { createFakeSession } from '@/core/fakes/fakeSession';
import { leaveOutcome, shouldGuardUnload } from '@/shell/leaveOutcome';
import { formatApsis, formatDuration, formatNumber } from '@/ui/format';
import { loadLibrary } from '../../../tools/sim/realWorld';

const fmt = { number: formatNumber };

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const go = (events: Parameters<typeof transition>[1][]): ShellState => {
  const m = createShellMachine();
  for (const e of events) expect(m.send(e), JSON.stringify(e)).toBe(true);
  return m.state();
};

describe('the state machine', () => {
  it('walks the whole deploy flow: boot, gate, title, hub, deploy (three steps), transit, flight, flight menu, leaving, hub', () => {
    const m = createShellMachine();
    const seq = [
      { type: 'booted' },
      { type: 'gatePassed' },
      { type: 'begin' },
      { type: 'launch' },
      { type: 'step', step: 'pad' },
      { type: 'step', step: 'briefing' },
      { type: 'commit' },
      { type: 'seated' },
      { type: 'openFlightMenu' },
      { type: 'leave' },
      { type: 'left' },
    ] as const;
    for (const e of seq) expect(m.send(e), e.type).toBe(true);
    expect(m.visited()).toEqual(['boot', 'gate', 'title', 'hub/play', 'deploy/vehicle', 'deploy/pad', 'deploy/briefing', 'transit', 'flight', 'flightMenu', 'leaving', 'hub/play']);
    const mains = new Set(m.visited().map((n) => n.split('/')[0]));
    for (const s of MAIN_STATES) expect(mains.has(s), s).toBe(true);
  });

  it('back from every screen goes one level up, and never leaves a flight', () => {
    const hub = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }]);
    for (const tab of HUB_TABS.filter((t) => t !== 'play')) {
      const at = transition(hub, { type: 'tab', tab })!;
      expect(stateName(transition(at, { type: 'back' })!)).toBe('hub/play');
    }
    expect(stateName(transition(hub, { type: 'back' })!)).toBe('title');
    let deploy = transition(hub, { type: 'launch' })!;
    deploy = transition(deploy, { type: 'step', step: 'briefing' })!;
    const names: string[] = [];
    for (let s: ShellState | null = deploy; s; s = transition(s, { type: 'back' })) names.push(stateName(s));
    expect(names.slice(0, DEPLOY_STEPS.length + 2)).toEqual(['deploy/briefing', 'deploy/pad', 'deploy/vehicle', 'hub/play', 'title']);
    const flight = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'launch' }, { type: 'step', step: 'briefing' }, { type: 'commit' }, { type: 'seated' }]);
    expect(stateName(transition(flight, { type: 'back' })!)).toBe('flightMenu');
    expect(stateName(transition(transition(flight, { type: 'back' })!, { type: 'back' })!)).toBe('flight');
  });

  it('the page with everything chosen launches at once, and a page of one choice leads back to it in one step', () => {
    const start = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }]);
    expect(stateName(transition(start, { type: 'commit' })!)).toBe('transit');
    for (const step of DEPLOY_STEPS) {
      const deploy = transition(start, { type: 'launch' })!;
      expect(stateName(transition(transition(deploy, { type: 'step', step }) ?? deploy, { type: 'home' })!)).toBe('hub/play');
    }
    expect(transition(transition(start, { type: 'tab', tab: 'ships' })!, { type: 'commit' })).toBeNull();
  });

  it('side states overlay the main state; practice ends with the flight; a block takes no other event', () => {
    let s = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'side', side: 'practice', on: true }, { type: 'side', side: 'reconnecting', on: true }]);
    expect(s.main).toBe('hub');
    expect(s.side).toEqual(['reconnecting', 'practice']);
    s = transition(s, { type: 'side', side: 'reconnecting', on: false })!;
    s = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'side', side: 'practice', on: true }, { type: 'launch' }, { type: 'step', step: 'briefing' }, { type: 'commit' }, { type: 'seated' }, { type: 'openFlightMenu' }, { type: 'leave' }, { type: 'left' }]);
    expect(s.side).toEqual([]);
    const blocked = transition(INITIAL_SHELL_STATE, { type: 'side', side: 'blocked', on: true })!;
    expect(transition(blocked, { type: 'booted' })).toBeNull();
  });

  it('a refused launch rises back to the pad screen, a refused resume to My Ships', () => {
    const launch = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'launch' }, { type: 'step', step: 'briefing' }, { type: 'commit' }]);
    expect(stateName(transition(launch, { type: 'spawnFailed' })!)).toBe('deploy/pad');
    const resume = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'resume' }]);
    expect(stateName(transition(resume, { type: 'spawnFailed' })!)).toBe('hub/ships');
  });

  it('whoever boards the craft that stands ready on a pad goes to it from the list of pads', () => {
    const pads = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'launch' }, { type: 'step', step: 'pad' }]);
    const boards = transition(pads, { type: 'resume' })!;
    expect(stateName(boards)).toBe('transit');
    expect(stateName(transition(boards, { type: 'seated' })!)).toBe('flight');
  });

  it('a modal card locks the menu: no tab, back, launch or overlay leaves it; only its release (review blocker 1)', () => {
    const identity = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'overlay', overlay: 'identity' }, { type: 'lock', name: 'identity' }]);
    expect(stateName(identity)).toBe('hub/play/identity');
    const tries: Parameters<typeof transition>[1][] = [{ type: 'tab', tab: 'credits' }, { type: 'back' }, { type: 'launch' }, { type: 'overlay', overlay: null }, { type: 'resume' }, { type: 'begin' }, { type: 'depart' }];
    for (const e of tries) expect(transition(identity, e), e.type).toBeNull();
    // The link's side states are still recorded under the card.
    expect(transition(identity, { type: 'side', side: 'reconnecting', on: true })!.lock).toBe('identity');
    const released = transition(identity, { type: 'unlock' })!;
    expect(released.lock).toBeNull();
    expect(stateName(transition(released, { type: 'tab', tab: 'credits' })!)).toBe('hub/credits');
    expect(transition(released, { type: 'unlock' })).toBeNull();
  });

  it('the host can end a flight: from the flight and from its menu the camera rises back; a ready pad departs from anywhere in the menu', () => {
    const flight = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'launch' }, { type: 'step', step: 'briefing' }, { type: 'commit' }, { type: 'seated' }]);
    expect(transition(flight, { type: 'ended' })!.main).toBe('leaving');
    const menu = transition(flight, { type: 'openFlightMenu' })!;
    const leaving = transition(menu, { type: 'ended' })!;
    expect(leaving.main).toBe('leaving');
    expect(stateName(transition(leaving, { type: 'left' })!)).toBe('hub/play');
    const hub = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'tab', tab: 'settings' }]);
    expect(transition(hub, { type: 'ended' })).toBeNull();
    expect(transition(hub, { type: 'depart' })!.main).toBe('transit');
    expect(transition(transition(hub, { type: 'back' })!, { type: 'depart' })!.main).toBe('transit');
  });

  it('a flight the host ends while a card holds the flight menu is over: the card lets go, the camera rises back, and no key enters the dead flight (review 2, N4; probe M3)', () => {
    const flight = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'launch' }, { type: 'step', step: 'briefing' }, { type: 'commit' }, { type: 'seated' }]);
    const card = transition(transition(flight, { type: 'openFlightMenu' })!, { type: 'lock', name: 'calibrate' })!;
    expect(card.lock).toBe('calibrate');
    // Under the card the player's own steps are refused, as before.
    expect(transition(card, { type: 'closeFlightMenu' })).toBeNull();
    expect(transition(card, { type: 'leave' })).toBeNull();
    // The host's ending is not: it applies, and the lock is gone with it.
    const ended = transition(card, { type: 'ended' })!;
    expect(ended.main).toBe('leaving');
    expect(ended.lock).toBeNull();
    expect(transition(ended, { type: 'closeFlightMenu' })).toBeNull();
    expect(stateName(transition(ended, { type: 'left' })!)).toBe('hub/play');
    // In the menu a card still holds against it (there is no flight to end).
    const hubCard = go([{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }, { type: 'lock', name: 'abandon' }]);
    expect(transition(hubCard, { type: 'ended' })).toBeNull();
  });

  it('the history of visited states is bounded', () => {
    const m = createShellMachine();
    for (const e of [{ type: 'booted' }, { type: 'gatePassed' }, { type: 'begin' }] as const) m.send(e);
    for (let i = 0; i < 2000; i++) m.send({ type: 'tab', tab: HUB_TABS[(i % (HUB_TABS.length - 1)) + 1]! });
    expect(m.visited().length).toBeLessThanOrEqual(256);
  });
});

// A complex of synthetic pads (counts and classes are the test's, not the release complex's): what the
// functions do with one pad, with eight and with twenty-five.
const pad = (id: string, cls: PadDef['class']): PadDef => ({ id, name: id.toUpperCase(), offsetEnu: [0, 0], azimuthDeg: 90, class: cls, flatRadius: 100, blendRadius: 200, mountHeight: 10, structures: [] });
const site = (id: string, pads: PadDef[]): LaunchSiteDef => ({ id, name: id, bodyId: 'earth', location: { latDeg: 19, lonDeg: -155, padElevation: 'terrain' }, pads, recoveryZones: [] });
const state = (s: LaunchSiteDef, p: PadDef, taken: boolean, freeInS: number | null, live = 0): PadState => ({
  siteId: s.id,
  padId: p.id,
  class: p.class,
  state: taken ? 'occupied' : 'free',
  accountId: null,
  callsign: null,
  vesselId: null,
  freeAtTick: taken && freeInS !== null ? live + freeInS * TICKS_PER_SECOND : null,
  nextLiveTick: freeInS === null ? null : live + freeInS * TICKS_PER_SECOND,
  nextCohortTick: null,
  range: 'open',
  rangeFromTick: null,
  vehicleId: null,
  access: null,
});

describe('pads and waits per class', () => {
  it('a pad hosts its class and anything smaller', () => {
    expect(padHosts('heavy', 'light')).toBe(true);
    expect(padHosts('light', 'heavy')).toBe(false);
    expect(usableClasses('medium')).toEqual(['medium', 'heavy']);
  });

  for (const n of [1, 8, 25]) {
    it(`counts the pads each class may use from the site files (${n} pads)`, () => {
      const classes: PadDef['class'][] = ['light', 'medium', 'heavy'];
      const pads = Array.from({ length: n }, (_, i) => pad(`p${i}`, classes[i % 3]!));
      const a = site('a', pads.slice(0, Math.ceil(n / 2)));
      const b = site('b', pads.slice(Math.ceil(n / 2)));
      const states = [...padsOfSite(a), ...padsOfSite(b)].map(([s, p]) => state(s, p, false, 0));
      const heavy = pads.filter((p) => p.class === 'heavy').length;
      const mediumUp = pads.filter((p) => p.class !== 'light').length;
      expect(classOutlook([a, b], states, 'heavy', 0, DEFAULT_UNIVERSE_RULES).padCount).toBe(heavy);
      expect(classOutlook([a, b], states, 'medium', 0, DEFAULT_UNIVERSE_RULES).padCount).toBe(mediumUp);
      expect(classOutlook([a, b], states, 'light', 0, DEFAULT_UNIVERSE_RULES).padCount).toBe(n);
      expect(padRows([a, b], states, 'light', 0)).toHaveLength(n);
    });
  }

  it('the wait is the shortest live wait of the class; the cohort is offered past the rules wait; a full horizon is said plainly', () => {
    const p1 = pad('h1', 'heavy');
    const p2 = pad('l1', 'light');
    const s1 = site('s', [p1, p2]);
    const rules = DEFAULT_UNIVERSE_RULES;
    const over = rules.time.cohortOfferWait * 2;
    const busy = [{ ...state(s1, p1, true, over), nextCohortTick: 99 * TICKS_PER_SECOND }, state(s1, p2, false, 0)];
    const heavy = classOutlook([s1], busy, 'heavy', 0, rules);
    expect(heavy.liveWaitSeconds).toBe(over);
    expect(heavy.offerCohort).toBe(true);
    expect(classOutlook([s1], busy, 'light', 0, rules).liveWaitSeconds).toBe(0);
    const full = [state(s1, p1, true, null), state(s1, p2, true, null)];
    expect(classOutlook([s1], full, 'heavy', 0, rules).horizonFull).toBe(true);
    const unknown = classOutlook([s1], [], 'heavy', 0, rules);
    expect(unknown.horizonFull).toBe(false);
    expect(unknown.liveWaitSeconds).toBeNull();
  });

  it('a pad takes a vehicle only when its own limits take its mass and diameter (padLimitsOf with the rules in force)', () => {
    const rules = DEFAULT_UNIVERSE_RULES;
    const big = rules.pads.classLimits.heavy;
    const narrow = { ...pad('h2', 'heavy'), maxDiameter: big.maxDiameter / 2 };
    const s1 = site('s', [pad('h1', 'heavy'), narrow]);
    const states = padsOfSite(s1).map(([s, p]) => state(s, p, false, 0));
    const fit = { massWet: big.maxLiftoffMass * 0.9, diameter: big.maxDiameter * 0.9, rules, tolerance: { massShare: 1e-6, diameter: 0.01 } };
    // Compared as the validation compares: within its tolerance a limit is met (a 9.50 m stack on a 9.5 m pad).
    expect(padTakes({ maxLiftoffMass: 1000, maxDiameter: 9.5 }, { ...fit, massWet: 1000, diameter: 9.5 + 0.005 })).toBe(true);
    expect(padTakes({ maxLiftoffMass: 1000, maxDiameter: 9.5 }, { ...fit, massWet: 1000, diameter: 9.5 + 0.02 })).toBe(false);
    expect(padRows([s1], states, 'heavy', 0, fit).map((r) => r.usable)).toEqual([true, false]);
    expect(classOutlook([s1], states, 'heavy', 0, rules, fit).padCount).toBe(1);
    // Over the class limit itself: no pad of the class takes it.
    expect(classOutlook([s1], states, 'heavy', 0, rules, { ...fit, massWet: big.maxLiftoffMass * 1.1 }).padCount).toBe(0);
    // Without a fit only the class counts (the outlook of a class, not of a vehicle).
    expect(classOutlook([s1], states, 'heavy', 0, rules).padCount).toBe(2);
  });

  it('launches per hour are pads x 3600 / cycle, and unknown without a cycle', () => {
    expect(launchesPerHour(6, 150)).toBe(144);
    expect(launchesPerHour(6, null)).toBeNull();
  });
});

function padsOfSite(s: LaunchSiteDef): [LaunchSiteDef, PadDef][] {
  return s.pads.map((p) => [s, p]);
}

describe('the rules screen', () => {
  it('renders the default and the staging documents with different numbers and no code change', () => {
    const date = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
    const a = rulesView(defs.rules!['default']!, fmt, date);
    const b = rulesView(defs.rules!['staging']!, fmt, date);
    const text = (v: typeof a): string[] => v.sections.flatMap((s) => s.lines.map((l) => `${l.field}|${l.text}`));
    const ta = text(a);
    const tb = text(b);
    expect(ta.length).toBe(tb.length);
    const differ = ta.filter((l, i) => l !== tb[i]).map((l) => l.split('|')[0]);
    expect(differ).toContain('expiry.craftRetention');
    expect(differ).toContain('expiry.debrisRetention');
    expect(ta.find((l) => l.startsWith('expiry.craftRetention'))).toContain(formatSpan(defs.rules!['default']!.expiry.craftRetention, formatNumber));
    expect(tb.find((l) => l.startsWith('expiry.craftRetention'))).toContain(formatSpan(defs.rules!['staging']!.expiry.craftRetention, formatNumber));
    // The four large read-outs differ with the document too.
    expect(a.headlines.map((h) => h.id)).toEqual(['kept', 'pressure', 'docked', 'clock']);
    expect(a.headlines[0]!.value).not.toBe(b.headlines[0]!.value);
    const local = rulesView(defs.rules!['local']!, fmt, date);
    expect(text(local).find((l) => l.startsWith('expiry.craftRetention'))).toContain('kept for ever');
    expect(local.headlines[0]!.value).toBe('For ever');
  });

  it('states the expiry rules as ARCHITECTURE 15.5 has them: what renews what, the pressure rule, docking, the clock', () => {
    const r = DEFAULT_UNIVERSE_RULES;
    const v = rulesView(r, fmt, String);
    const ships = v.sections.find((s) => s.id === 'ships')!;
    const line = (field: string): string => ships.lines.find((l) => l.field === field)!.text;
    const span = (s: number): string => formatSpan(s, formatNumber);
    // What renews what: the owner's last VISIT (session), and any visit renews every ship; never "after you last fly it".
    expect(line('expiry.craftRetention')).toContain(`${span(r.expiry.craftRetention)} after your last visit`);
    expect(line('expiry.craftRetention')).toContain('renews all of them');
    expect(v.sections.flatMap((s) => s.lines.map((l) => l.text)).join(' ')).not.toMatch(/last fl(y|ew)/);
    // As the directory counts it since protocol 5: no date while the owner is online, the time from the visit's end.
    expect(line('expiry.craftRetention')).toContain('Nothing expires while you are online');
    expect(line('expiry.craftRetention')).toContain('kept while its owner is online');
    expect(v.headlines.find((h) => h.id === 'kept')!.caption).toContain('after your last visit ends');
    expect(retentionSentence(r, fmt)).toContain(`${span(r.expiry.craftRetention)} after your last visit ends`);
    // The pressure rule: its threshold, the cap it is a share of, what goes first and who is safe.
    const pressure = line('expiry.pressureStart');
    for (const part of [`${formatNumber(r.expiry.pressureStart * 100)}`, formatNumber(r.expiry.lobbyObjectCap), span(r.expiry.pressureFloor), 'longest left first', 'No launch is refused']) expect(pressure, part).toContain(part);
    // Docking's effect: never removed alone; a station is kept as long as an owner aboard comes back in time.
    const all = ships.lines.map((l) => l.text).join(' ');
    expect(all).toContain('never removed alone');
    expect(line('expiry.structureRetention')).toContain(span(r.expiry.structureRetention));
    // What is past its time is not deleted: its owner has it back by coming back first.
    expect(all).toContain('come back before anybody has taken it and it is simply yours again');
    expect(line('expiry.shipSlots')).toContain(formatNumber(r.expiry.structureSlots));
    // Which clock.
    expect(line('expiry.outageExtensionThreshold')).toContain('real time');
    expect(line('expiry.shipSlots')).toContain(formatNumber(r.expiry.shipSlots));
    // The four read-outs carry the same four statements.
    expect(v.headlines.find((h) => h.id === 'kept')!.caption).toContain('Any visit renews every ship');
    expect(v.headlines.find((h) => h.id === 'pressure')!.value).toContain(span(r.expiry.pressureFloor));
    expect(v.headlines.find((h) => h.id === 'clock')!.value).toBe('Real time');
  });

  it('states launches per hour per class from the pad counts and the mean cycle of the rules', () => {
    const r = DEFAULT_UNIVERSE_RULES;
    const pads = { light: 5, medium: 3, heavy: 2 };
    const line = (rules: typeof r): string => rulesView(rules, fmt, String, pads).sections.find((s) => s.id === 'pads')!.lines.find((l) => l.field === 'pads.meanCycle')!.text;
    for (const n of Object.values(pads)) expect(line(r)).toContain(`${formatNumber(Math.round((n * 3600) / r.pads.meanCycle))} launches an hour from ${n} pads`);
    const slower = { ...r, pads: { ...r.pads, meanCycle: r.pads.meanCycle * 2 } };
    expect(line(slower)).toContain(`${formatNumber(Math.round((pads.heavy * 3600) / slower.pads.meanCycle))} launches an hour from ${pads.heavy} pads`);
    expect(line(slower)).not.toBe(line(r));
  });

  it('every number in the text is a field of the document: a changed field changes the line', () => {
    const base = DEFAULT_UNIVERSE_RULES;
    const changed = { ...base, pads: { ...base.pads, reservationHold: base.pads.reservationHold + 37 } };
    const line = (r: typeof base): string => rulesView(r, fmt, String).sections.find((s) => s.id === 'pads')!.lines.find((l) => l.field === 'pads.reservationHold')!.text;
    expect(line(changed)).not.toBe(line(base));
    expect(line(changed)).toContain(formatSpan(base.pads.reservationHold + 37));
  });

  it('formats spans in words', () => {
    expect(formatSpan(90)).toBe('90 s');
    expect(formatSpan(14 * 86400)).toBe('14 days');
    expect(formatSpan(Number.MAX_SAFE_INTEGER)).toBe('never');
  });
});

describe('the solar view of a site', () => {
  it('reads noon with the sun overhead, midnight below, dawn east and dusk west', () => {
    const body = { qFixedToRoot: quat.identity(), spinRoot: { x: 0, y: 0, z: 7.29e-5 }, sunDir: { x: 1, y: 0, z: 0 } };
    const noon = solarViewAt(body, 0, 0);
    expect(noon.localSolarHours).toBeCloseTo(12, 6);
    expect(noon.sunElevationDeg).toBeCloseTo(90, 6);
    expect(solarViewAt(body, 0, 180).localSolarHours).toBeCloseTo(0, 6);
    const east = solarViewAt(body, 0, 90);
    expect(east.localSolarHours).toBeCloseTo(18, 6);
    expect(east.phase).toBe('dusk');
    const west = solarViewAt(body, 0, -89);
    expect(west.localSolarHours).toBeCloseTo(6 + 1 / 15, 6);
    expect(west.phase).toBe('dawn');
  });
});

describe('the leave line and the leave guard', () => {
  const fmtLeave = { apsis: formatApsis, duration: formatDuration, number: formatNumber };
  it('only a flight under way arms the guard; the menu (no active vessel) and a lobby session without a flight never do', () => {
    const pad = createFakeSession(defs, { scene: 'pad' });
    const s0 = pad.snapshot();
    expect(shouldGuardUnload(s0)).toBe(s0.scenario !== null && s0.scenario.startKind !== 'pad');
    expect(shouldGuardUnload({ ...s0, activeVesselId: null, scenario: null })).toBe(false);
    expect(shouldGuardUnload({ ...s0, scenario: null })).toBe(false);
    expect(shouldGuardUnload({ ...s0, staging: { ...s0.staging, nextStage: 1 } })).toBe(true);
    expect(shouldGuardUnload({ ...s0, staging: { ...s0.staging, nextStage: 1 }, mission: { ...s0.mission, failed: true } })).toBe(false);
    const orbit = createFakeSession(defs, { scene: 'lowOrbit' }).snapshot();
    expect(shouldGuardUnload({ ...orbit, scenario: { id: 'x', startKind: 'state', stagesAlreadyFired: 0 }, staging: { ...orbit.staging, nextStage: 0 } })).toBe(true);
  });

  it('states what leaving does on the pad and in orbit, with the rules numbers', () => {
    const rules = defs.rules!['default']!;
    const pad = leaveOutcome(createFakeSession(defs, { scene: 'pad' }).snapshot(), rules, fmtLeave)!;
    // On the pad the craft is rolled back, not kept: the line never says both (review finding 14).
    expect(pad.lines.join(' ')).toContain('goes back to the hangar');
    expect(pad.lines.join(' ')).not.toContain('kept for');
    expect(pad.tone).toBe('calm');
    const orbit = leaveOutcome(createFakeSession(defs, { scene: 'lowOrbit' }).snapshot(), rules, fmtLeave)!;
    expect(orbit.status).toContain('ORBITING');
    expect(orbit.lines[0]).toContain('stays in its orbit');
    // What renews what, as ARCHITECTURE 15.5 has it: the last visit, and any visit renews all.
    expect(orbit.lines[orbit.lines.length - 1]).toContain(`${formatSpan(rules.expiry.craftRetention, formatNumber)} after your last visit`);
    // Warped ahead: where it is, is where others find it later. Its own clock ends with its pilot, so nothing "holds".
    const ship = createFakeSession(defs, { scene: 'lowOrbit' }).snapshot();
    const ahead = leaveOutcome({ ...ship, time: { ...ship.time, clockKind: 'private', relation: 'ahead' } }, rules, fmtLeave)!;
    expect(ahead.lines.join(' ')).toContain('the ship goes home to it');
    expect(ahead.lines.join(' ')).not.toContain('holds');
    // Falling: nothing promises that there will be a ship to come back to.
    const falling = leaveOutcome({ ...ship, vessels: ship.vessels.map((v) => ({ ...v, situation: 'suborbital' as const })) }, rules, fmtLeave)!;
    expect(falling.lines[falling.lines.length - 1]).toMatch(/^If it survives, it is saved in My Ships/);
    // Practice keeps nothing, and says only that.
    const practiceOrbit = leaveOutcome(createFakeSession(defs, { scene: 'lowOrbit' }).snapshot(), defs.rules!['local']!, fmtLeave, true)!;
    expect(practiceOrbit.lines.join(' ')).toContain('nothing is kept');
    expect(practiceOrbit.lines.join(' ')).not.toMatch(/is kept\.|saved in My Ships/);
    const practicePad = leaveOutcome(createFakeSession(defs, { scene: 'pad' }).snapshot(), defs.rules!['local']!, fmtLeave, true)!;
    expect(practicePad.lines.join(' ')).toContain('Practice keeps nothing');
    // In the air, short of having cleared the pad: nothing is said of a pad it no longer stands on.
    const practiceAir = leaveOutcome(createFakeSession(defs, { scene: 'ascent' }).snapshot(), defs.rules!['local']!, fmtLeave, true, true)!;
    expect(practiceAir.lines.join(' ')).toContain('Practice keeps nothing');
    expect(practiceAir.lines.join(' ')).not.toMatch(/\bpad\b/);
    const menu = createFakeSession(defs, { scene: 'pad' }).snapshot();
    expect(leaveOutcome({ ...menu, activeVesselId: null }, rules, fmtLeave)).toBeNull();
  });

  it('states the apsides above the true surface of the body, as the HUD does (request presentation-sweep-12)', () => {
    // Over a flattened body the two pairs differ by the bulge: an orbit 774 km above the equator of a gas giant
    // is 2,355 km above its reference radius. The line shows the pair the altimeter and the HUD's orbit block show.
    const rules = defs.rules!['default']!;
    const snap = createFakeSession(defs, { scene: 'lowOrbit' }).snapshot();
    const bulged = { ...snap, readouts: { ...snap.readouts, apoapsisAltitude: 2_355_000, periapsisAltitude: 2_300_000, apoapsisAltitudeAsl: 774_000, periapsisAltitudeAsl: 719_000 } };
    const line = leaveOutcome(bulged, rules, fmtLeave)!;
    expect(line.status).toContain(`${formatApsis(774_000)} × ${formatApsis(719_000)}`);
    expect(line.lines[0]).toContain(`periapsis ${formatApsis(719_000)}`);
    expect(`${line.status} ${line.lines.join(' ')}`).not.toContain(formatApsis(2_355_000));
    expect(`${line.status} ${line.lines.join(' ')}`).not.toContain(formatApsis(2_300_000));
  });
});
