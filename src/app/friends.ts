/**
 * The other pilots, between the frame loop and the HUD: who is online and how to get to the same time, their ships as
 * targets, what they say, and the words for all of it. It reads the server's word (the roster, the prompts, the feed)
 * and the snapshot, and acts through the player's own commands.
 */
import { activeVesselOf, isShip, partKeyOf, shipTitle, targetVesselOf } from '@/core/access/snapshotAccess';
import type { ButtonAction, CommandResult, PlayerCommands } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import { QUICK_PHRASES, TICKS_PER_SECOND, type FeedEvent, type RosterEntry, type TargetRef } from '@/core/contracts/net';
import type { ClientStores, UniverseCommands } from '@/core/contracts/session';
import type { PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { placeText } from '@/core/pilots';
import { spanText, whenText } from '@/core/spans';
import type { Binding, FlightInputFrame } from '@/input';
import { formatDeg, formatDistance, formatDuration, formatSpeed, type FriendsView, type PilotRowView, type TargetView } from '@/ui';
import { keyOf } from './assist';
import type { CrewDesk } from './crews';

export const WARP_WARNING_KEY = 'fto.warpWarning.v1';

/** The rules of time, as the clock on the HUD explains them. */
export const TIME_RULES = [
  'There is one live clock. Everyone starts on it.',
  'Warping takes you into the future, alone. Your ship leaves the live clock and nobody else is dragged along.',
  'You can always jump forward to someone: join a friend who is ahead of you, invite one who is behind. Once you are landed or in a stable orbit you can come home to the live clock.',
] as const;

export interface FriendsOptions {
  defs: DefLibrary;
  /** The shared universe; null in a page without one. */
  net: { stores: Pick<ClientStores, 'link' | 'roster' | 'prompts' | 'feed' | 'rules'>; universe: Pick<UniverseCommands, 'quick'> } | null;
  /** The player's crews; absent: the page has none. */
  crews?: Pick<CrewDesk, 'open' | 'invitation' | 'answer'> | null;
  /** The flight is one in the shared universe (not Practice). */
  shared(): boolean;
  me(): string | null;
  commands(): PlayerCommands;
  bindings: readonly Binding[];
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  notify(message: string, tone?: 'caution' | 'info'): void;
  /** The link that brings a friend to this pilot, and the clipboard. */
  inviteLink(callsign: string): string;
  copy(text: string): Promise<void>;
}

export interface Friends {
  /** Before anything reads the frame's keys: takes those that are for the list, the phrases and the prompts. */
  input(f: FlightInputFrame, s: SimSnapshot, now: number): FlightInputFrame;
  /** After the advance. `flying`: the player has a ship; `now`: the page's clock, s. */
  update(s: SimSnapshot, now: number, flying: boolean): void;
  readonly view: FriendsView;
  openList(open: boolean): void;
  aimAt(accountId: string): void;
  clearTarget(): void;
  /** Between the target ship and its docking port. */
  aimAtPort(): void;
  meet(accountId: string): void;
  /** Back to the live clock with the ship. */
  goHome(): void;
  /** On the way there: asked for, away between the two clocks (no ship is in view), arrived in this frame. The picture is blended over the step. */
  readonly homing: 'asked' | 'away' | 'arrived' | null;
  answer(promptId: string, accept: boolean): void;
  copyLink(): void;
  openCrews(): void;
  openPhrases(open: boolean): void;
  say(index: number): void;
  sayTo(): void;
}

/** How long a line of the feed stands, s, and how many do at once. */
const LINE_TIME = 12;
const LINES = 4;
/** Lines of one moment are read as news, not as a wall: older ones give way. */
const VIEW_PERIOD = 0.1;
/** How long the picture waits for the ship on the live clock, s: with others aboard it takes their answers, and no picture is kept for those. */
const HOMING_TIME = 5;
/** Phrases on a page of the palette; the key behind them turns the page. */
const PAGE = 8;
/** Pilots named one by one; more are counted. */
const NAMED = 3;
/** From here a docking port can be aimed at, and read-outs of the approach are shown, m. */
const PORT_RANGE = 500;

const NOBODY = 'Nobody else is online. Send a friend the link below: it launches them next to you.';
const OFFLINE = 'Practice is offline: nobody else is here. Choose Launch in the menu to fly with others.';

const EMPTY: FriendsView = { time: null, online: null, list: null, prompt: null, phrases: null, feed: [], target: null };

const PHRASES = Object.entries(QUICK_PHRASES);

const names = (all: readonly string[]): string => {
  const said = all.length > NAMED ? [...all.slice(0, NAMED - 1), `${all.length - NAMED + 1} others`] : all;
  return said.length < 2 ? (said[0] ?? '') : `${said.slice(0, -1).join(', ')} and ${said[said.length - 1]}`;
};

/** A free docking port of a ship that a peer's could take, with its key. */
function freePort(v: VesselSnapshot): string | null {
  const free = (p: PartSnapshot): boolean => p.modules.some((m) => m.type === 'dockingPort' && (m.state === 'ready' || m.state === 'disabled'));
  const ready = (p: PartSnapshot): boolean => p.modules.some((m) => m.type === 'dockingPort' && m.state === 'ready');
  const part = v.parts.find(ready) ?? v.parts.find(free);
  return part ? partKeyOf(v, part) : null;
}

export function createFriends(o: FriendsOptions): Friends {
  const { defs, net } = o;
  let snapshot: SimSnapshot | null = null;
  let now = 0;
  let view = EMPTY;
  let viewDue = 0;
  let listOpen = false;
  let link: string | null = null;
  let phrases: { page: number; to: string | null } | null = null;

  /** The pilot whose ship the player wants to aim at: it comes into view when the two share a time. */
  let wanted: string | null = null;
  /** Requests on their way to the server, by id: what to say to the answer. */
  const asked = new Map<number, { yes: string | null; no(): void }>();
  /** Pilots who were invited, until when, s. */
  const invited = new Map<string, number>();
  let feed: { event: FeedEvent; until: number }[] = [];
  /** The lines that were there before the flight are no news; null: not in a shared flight. */
  let read: Set<string> | null = null;
  let warned = false;
  /** The pilot was told that the last warp ended away from the live clock. */
  let toldApart = false;
  /** Until when the way home is waited for, s, and whether the last frame was ahead of the live clock. */
  let homingUntil = 0;
  let homing: Friends['homing'] = null;
  let wasAhead = false;
  try {
    warned = o.storage?.getItem(WARP_WARNING_KEY) === 'seen';
  } catch {
    // (A browser that refuses its storage is warned again in its next visit.)
  }

  const roster = (): readonly RosterEntry[] => (o.shared() && net ? net.stores.roster.get() : []);
  const pilot = (accountId: string): RosterEntry | undefined => roster().find((e) => e.accountId === accountId);
  const aimed = (): string | null => (snapshot ? targetVesselOf(snapshot.readouts) : null);
  const titleOf = (v: VesselSnapshot, s: SimSnapshot): string => shipTitle(v, activeVesselOf(s)?.helm.accountId ?? null);
  const inView = (vesselId: string | null): VesselSnapshot | undefined => (vesselId === null ? undefined : snapshot?.vessels.find((v) => v.id === vesselId && v.presence === 'solid'));
  const sameTime = (e: RosterEntry): boolean => e.clockId !== null && e.clockId === snapshot?.time.clockId;
  const key = (action: ButtonAction): string => keyOf(o.bindings, action) ?? '';

  const send = (what: string, r: CommandResult | undefined, then: { yes: string | null; no?(): void }): boolean => {
    if (!r?.ok) {
      o.notify(r?.reason ?? `${what} is not possible here`);
      return false;
    }
    if (r.pending && r.cmdId !== undefined) asked.set(r.cmdId, { yes: then.yes, no: then.no ?? (() => undefined) });
    else if (then.yes !== null) o.notify(then.yes, 'info');
    return true;
  };

  const aim = (ref: TargetRef | null): boolean => {
    const r = o.commands().setTarget(ref);
    if (!r.ok) o.notify(r.reason ?? 'This ship cannot be a target');
    return r.ok;
  };

  const ships = (s: SimSnapshot): VesselSnapshot[] => {
    const me = activeVesselOf(s);
    if (!me) return [];
    return s.vessels
      .filter((v) => v.id !== me.id && v.presence === 'solid' && isShip(v))
      .map((v) => ({ v, d: v3.len(v3.sub(v.rRoot, me.rRoot)) }))
      .sort((a, b) => Number(b.v.helm.accountId !== null) - Number(a.v.helm.accountId !== null) || a.d - b.d)
      .map((x) => x.v);
  };

  const nextTarget = (s: SimSnapshot): void => {
    wanted = null;
    const all = ships(s);
    if (all.length === 0) return o.notify(o.shared() ? `No other ship is in view. Press ${key('toggleRoster')} to see who is online` : 'No other ship is in view', 'info');
    // Behind the last ship comes no target at all, so that the key also lets go.
    const next = all[all.findIndex((v) => v.id === aimed()) + 1];
    if (aim(next ? { kind: 'vessel', id: next.id } : null)) o.notify(next ? `Target: ${titleOf(next, s)}` : 'No target', 'info');
  };

  /** An invitation into a crew waits behind what has to be answered soon. */
  const crewPrompt = (): { id: string; crew: string; text: string } | null => {
    const asks = o.crews?.invitation;
    return asks ? { ...asks, id: `crew ${asks.crew}` } : null;
  };
  const promptNow = (): FriendsView['prompt'] => {
    const p = net?.stores.prompts.get()[0];
    if (p) return { id: p.id, text: p.text, yes: p.kind === 'invite' ? 'Join them' : p.kind === 'notice' ? 'Understood' : 'Agree' };
    const crew = crewPrompt();
    return crew && { id: crew.id, text: crew.text, yes: 'Join' };
  };

  const answer = (promptId: string, accept: boolean): void => {
    const crew = crewPrompt();
    if (crew?.id === promptId) {
      void o.crews!.answer(crew.crew, accept).then((no) => {
        if (no !== null) o.notify(no);
        viewDue = 0;
      });
      return;
    }
    const p = net?.stores.prompts.get().find((x) => x.id === promptId);
    if (!p) return;
    const from = p.fromCallsign;
    send('An answer', o.commands().replyProposal?.(promptId, accept), { yes: accept && p.kind === 'invite' && from !== null ? `You are at ${from}'s time now` : null });
  };

  const openPhrases = (open: boolean): void => {
    if (!open || phrases) phrases = null;
    else if (roster().length === 0) o.notify(o.shared() ? 'Nobody else is online to talk to' : OFFLINE, 'info');
    else {
      const other = inView(aimed())?.helm.accountId ?? null;
      phrases = { page: 0, to: other !== null && pilot(other) ? other : null };
    }
    viewDue = 0;
  };

  const say = (index: number): void => {
    if (!phrases) return;
    if (index === PAGE) phrases = { ...phrases, page: phrases.page + 1 };
    else {
      const said = PHRASES[(phrases.page * PAGE) % PHRASES.length + index];
      if (said) net?.universe.quick(said[0], phrases.to);
      phrases = null;
    }
    viewDue = 0;
  };

  const sayTo = (): void => {
    if (!phrases) return;
    const to = [null, ...roster().map((e) => e.accountId)];
    phrases = { ...phrases, to: to[(to.indexOf(phrases.to) + 1) % to.length] ?? null };
    viewDue = 0;
  };

  const openList = (open: boolean): void => {
    if (open && !o.shared()) return o.notify(OFFLINE, 'info');
    listOpen = open;
    if (!open) link = null;
    viewDue = 0;
  };

  /** The digit an action's key shows (1..9), while the phrases are open. */
  const digitOf = (action: ButtonAction): number | null => {
    const code = o.bindings.find((b) => b.kind === 'button' && b.action === action && /^Digit[1-9]$/.test(b.code))?.code;
    return code ? Number(code.slice(5)) : null;
  };

  /** The pilots a warp would leave behind: those who fly at the player's time, the nearest first. */
  const company = (s: SimSnapshot): string[] => {
    const me = activeVesselOf(s);
    const distance = (e: RosterEntry): number => {
      const v = inView(e.vesselId);
      return v && me ? v3.len(v3.sub(v.rRoot, me.rRoot)) : Infinity;
    };
    return roster()
      .filter((e) => e.vesselId !== null && !e.aboard && sameTime(e))
      .map((e) => ({ e, d: distance(e) }))
      .sort((a, b) => (a.d === b.d ? 0 : a.d - b.d))
      .map(({ e }) => e.callsign);
  };

  const rowOf = (e: RosterEntry, s: SimSnapshot): PilotRowView => {
    const same = sameTime(e);
    const v = inView(e.vesselId);
    const me = activeVesselOf(s);
    const flies = e.vesselId !== null && !e.aboard;
    const ship = e.shipName ?? (e.vehicleId === null ? null : (defs.vehicles[e.vehicleId]?.name ?? e.vehicleId));
    const place = e.aboard ? 'aboard your ship' : placeText(e, defs);
    const away = v && me && !e.aboard ? ` · ${formatDistance(v3.len(v3.sub(v.rRoot, me.rRoot)))} away` : '';
    const text = `${ship && !e.aboard ? `${ship} · ` : ''}${place}${away}`;
    const meet = flies && !same ? (e.timeOffset >= 0 ? 'join' : 'invite') : null;
    return {
      id: e.accountId,
      callsign: e.callsign,
      when: e.clockId === null ? '' : whenText(same, e.timeOffset),
      tone: e.clockId === null ? 'none' : same ? 'now' : e.timeOffset >= 0 ? 'ahead' : 'behind',
      what: text.charAt(0).toUpperCase() + text.slice(1),
      flies,
      targeted: flies && (e.vesselId === aimed() || wanted === e.accountId),
      meet,
      invited: invited.has(e.accountId),
    };
  };

  const targetView = (s: SimSnapshot): TargetView | null => {
    const t = s.readouts.target;
    if (!t || t.ref.kind === 'body') return null;
    const other = s.vessels.find((v) => v.id === targetVesselOf(s.readouts));
    const rows: TargetView['rows'][number][] = [{ label: 'Distance', value: formatDistance(t.range) }];
    const d = s.readouts.docking;
    if (d && d.phase !== 'far') {
      const near = Math.abs(d.axial) < 50;
      const row = (label: string, value: string, ok: boolean): void => void rows.push({ label, value, ...(ok ? { tone: 'good' as const } : near ? { tone: 'caution' as const } : {}) });
      rows[0] = { label: 'Ahead of the port', value: formatDistance(d.axial) };
      row('Off its axis', formatDistance(Math.hypot(...d.lateral)), d.within.lateral);
      row('Angle off', formatDeg(Math.hypot(...d.angleDeg)), d.within.angle);
      row('Roll off', formatDeg(Math.abs(d.rollDeg)), d.within.roll);
      row(d.closing >= 0 ? 'Closing' : 'Backing off', formatSpeed(Math.abs(d.closing)), d.within.closing);
      row('Sideways', formatSpeed(d.lateralSpeed), d.within.lateralSpeed);
    } else {
      rows.push({ label: t.rangeRate <= 0 ? 'Closing' : 'Opening', value: formatSpeed(Math.abs(t.rangeRate)) });
      if (t.relSpeed !== null) rows.push({ label: 'Relative speed', value: formatSpeed(t.relSpeed) });
      const passes = t.closestApproaches.filter((a) => a.ut > s.ut).sort((a, b) => a.ut - b.ut);
      const nearest = [...passes].sort((a, b) => a.distance - b.distance)[0];
      const pass = (label: string, a: (typeof passes)[number]): void => void rows.push({ label, value: `${formatDistance(a.distance)} in ${formatDuration(a.ut - s.ut)}` });
      if (passes[0] && passes[0] !== nearest) pass('Next pass', passes[0]);
      if (nearest) pass('Closest', nearest);
      if (t.relativeInclination !== null && t.range > PORT_RANGE) rows.push({ label: 'Plane angle', value: formatDeg((t.relativeInclination * 180) / Math.PI) });
    }
    const me = activeVesselOf(s);
    const atPort = t.ref.kind === 'port';
    const ports = atPort
      ? { label: 'Aim at the whole ship', title: 'Let go of the docking port and fly from the cabin again' }
      : other && me && t.range < PORT_RANGE && freePort(other) !== null && freePort(me) !== null
        ? { label: 'Line up with its docking port', title: 'Aim at its docking port and fly from yours' }
        : null;
    return { name: other ? titleOf(other, s) : t.name, rows, ports };
  };

  const compose = (s: SimSnapshot, flying: boolean): FriendsView => {
    if (!flying) return EMPTY;
    const target = targetView(s);
    if (!o.shared() || !net) return { ...EMPTY, target };
    const others = roster();
    const ahead = s.time.offset / TICKS_PER_SECOND;
    // (A schedule a moment off the live clock's is the live clock's to a reader.)
    const live = s.time.relation === 'live' || Math.abs(ahead) < 1;
    const cut = net.stores.link.get().state !== 'online';
    const to = phrases?.to ? pilot(phrases.to) : undefined;
    const order = (e: RosterEntry): number => (e.clockId === null ? 2 : sameTime(e) ? 0 : 1);
    return {
      time: cut ? { live: false, label: 'No connection', home: false } : { live, label: live ? 'LIVE' : `${spanText(ahead)} ${ahead < 0 ? 'behind' : 'ahead of'} live`, home: !live && ahead > 0 },
      online: others.length,
      list: listOpen ? { rows: [...others].sort((a, b) => order(a) - order(b) || a.callsign.localeCompare(b.callsign)).map((e) => rowOf(e, s)), empty: NOBODY, link } : null,
      prompt: promptNow(),
      phrases: phrases
        ? {
            to: to ? to.callsign : 'everybody',
            items: [...PHRASES.slice((phrases.page * PAGE) % PHRASES.length, ((phrases.page * PAGE) % PHRASES.length) + PAGE).map(([, text], i) => ({ key: String(i + 1), text })), { key: String(PAGE + 1), text: 'More' }],
          }
        : null,
      feed: feed.map(({ event: e }) => {
        const who = e.kind === 'quick' ? (e.callsigns[0] ?? null) : null;
        return { id: e.id, who: who !== null && who === o.me() ? 'You' : who, text: e.text };
      }),
      target,
    };
  };

  /** What the server said since the last look. */
  const readFeed = (): void => {
    const all = net!.stores.feed.get();
    if (!read) {
      read = new Set(all.map((e) => e.id));
      return;
    }
    const me = o.me();
    for (const e of all) {
      if (read.has(e.id)) continue;
      read.add(e.id);
      // (An invitation that came to nothing can be made again.)
      if (e.kind === 'notice') for (const c of roster()) if (e.text.startsWith(c.callsign)) invited.delete(c.accountId);
      // What the player does is no news to the player; what the player says is: it was heard.
      if (e.kind !== 'quick' && me !== null && e.callsigns.length === 1 && e.callsigns[0] === me) continue;
      feed.push({ event: e, until: now + LINE_TIME });
      viewDue = 0;
    }
    if (read.size > 4 * (all.length + 50)) read = new Set(all.map((e) => e.id));
  };

  const answers = (s: SimSnapshot): void => {
    if (asked.size === 0) return;
    for (const e of s.events) {
      if (e.type !== 'commandResult') continue;
      const q = asked.get(e.cmdId);
      if (!q) continue;
      asked.delete(e.cmdId);
      if (e.ok) {
        if (q.yes !== null) o.notify(q.yes, 'info');
      } else {
        q.no();
        o.notify(e.reason ?? 'The server refused it');
      }
      viewDue = 0;
    }
  };

  /** The wanted ship is aimed at when it comes into view: the pilots share a time from then on. */
  const followWanted = (): void => {
    if (wanted === null) return;
    const e = pilot(wanted);
    if (!e || e.vesselId === null) {
      wanted = null;
      return;
    }
    if (aimed() === e.vesselId) return;
    // (Another target than theirs was chosen since.)
    if (aimed() !== null) wanted = null;
    else if (inView(e.vesselId)) o.commands().setTarget({ kind: 'vessel', id: e.vesselId });
  };

  return {
    input(f, s, at) {
      snapshot = s;
      now = at;
      const pressed = new Set(f.pressed);
      const take = (a: ButtonAction): boolean => pressed.delete(a);
      if (phrases) {
        for (const a of f.pressed) {
          const digit = digitOf(a);
          if (digit === null) continue;
          pressed.delete(a);
          say(digit - 1);
          break;
        }
        if (phrases && take('toggleNavballMode')) sayTo();
        if (phrases && (take('flightMenu') || take('openQuickComms'))) openPhrases(false);
      } else if (listOpen && take('flightMenu')) openList(false);
      if (take('openQuickComms')) openPhrases(true);
      if (take('toggleRoster')) openList(!listOpen);
      if (take('cycleTarget')) nextTarget(s);
      if (take('acceptPrompt')) {
        const p = o.shared() ? promptNow() : null;
        if (p) answer(p.id, true);
        else o.notify('Nobody has invited you', 'info');
      }
      if (!warned && pressed.has('warpUp') && o.shared() && s.warp.factor <= 1) {
        const left = company(s);
        if (left.length > 0) {
          warned = true;
          pressed.delete('warpUp');
          o.notify(`Warping takes you ahead of ${names(left)}. They can join you later, and you can come back once you are landed or in a stable orbit. Press “${key('warpUp')}” again to warp.`);
          try {
            o.storage?.setItem(WARP_WARNING_KEY, 'seen');
          } catch {
            // (Warned again in the next visit.)
          }
        }
      }
      return pressed.size === f.pressed.size ? f : { ...f, pressed };
    },

    update(s, at, flying) {
      snapshot = s;
      now = at;
      const shared = flying && o.shared() && net !== null;
      if (!shared) {
        read = null;
        feed = [];
        listOpen = false;
        link = null;
        phrases = null;
        wanted = null;
        asked.clear();
        invited.clear();
        homingUntil = 0;
        homing = null;
        wasAhead = false;
      } else {
        readFeed();
        answers(s);
        followWanted();
        const ahead = s.time.offset / TICKS_PER_SECOND;
        const back = wasAhead && s.time.relation === 'live';
        homing = homingUntil <= at ? null : back ? 'arrived' : activeVesselOf(s) ? 'asked' : 'away';
        if (back) {
          homingUntil = 0;
          viewDue = 0;
          o.notify('You are on the live clock again', 'info');
        }
        wasAhead = s.time.relation !== 'live' && (ahead >= 1 || wasAhead);
        if (s.time.relation === 'live') toldApart = false;
        else if (!toldApart && ahead >= 1 && s.warp.factor <= 1 && roster().length > 0 && company(s).length === 0) {
          toldApart = true;
          o.notify(`You are ${spanText(ahead)} ahead of the live clock. To meet others, press “${key('toggleRoster')}” and invite them to your time, or go back to live`);
        }
        for (const [id, until] of invited) {
          const e = pilot(id);
          if (e && sameTime(e)) o.notify(`${e.callsign} joined you: you share one time now`, 'info');
          if (!e || sameTime(e) || until < at) invited.delete(id);
        }
        feed = feed.filter((l) => l.until > at).slice(-LINES);
      }
      if (at < viewDue && viewDue - at <= VIEW_PERIOD) return;
      viewDue = at + VIEW_PERIOD;
      view = compose(s, flying);
    },

    get view() {
      return view;
    },
    openList,
    aimAt(id) {
      const e = pilot(id);
      if (!e || e.vesselId === null) return;
      viewDue = 0;
      if (wanted === id || aimed() === e.vesselId) {
        wanted = null;
        aim(null);
        return;
      }
      if (inView(e.vesselId)) {
        wanted = id;
        aim({ kind: 'vessel', id: e.vesselId });
        return;
      }
      // Their ship is not at the player's time, or too far off to be seen: aimed at as soon as it comes into view.
      if (aimed() !== null) aim(null);
      wanted = id;
      const when = whenText(false, e.timeOffset);
      o.notify(sameTime(e) ? `${e.callsign}'s ship is out of view. It becomes your target when it comes near` : e.timeOffset >= 0 ? `${e.callsign} is ${when} of you. Join them and their ship is your target` : `${e.callsign} is ${when} you. Invite them and their ship is your target when they arrive`, 'info');
    },
    clearTarget() {
      wanted = null;
      if (snapshot?.readouts.target?.ref.kind === 'port') o.commands().setControlPoint?.(null);
      aim(null);
      viewDue = 0;
    },
    aimAtPort() {
      const s = snapshot;
      const ref = s?.readouts.target?.ref;
      const me = s ? activeVesselOf(s) : null;
      const other = inView(aimed());
      if (!ref || !me || !other) return;
      if (ref.kind === 'port') {
        if (aim({ kind: 'vessel', id: other.id })) send('Flying from the cabin', o.commands().setControlPoint?.(null), { yes: null });
      } else {
        const theirs = freePort(other);
        const own = freePort(me);
        if (theirs !== null && own !== null && aim({ kind: 'port', vesselId: other.id, portId: theirs })) send('Flying from the docking port', o.commands().setControlPoint?.(own), { yes: null });
      }
      viewDue = 0;
    },
    meet(id) {
      const e = pilot(id);
      if (!e || e.clockId === null) return;
      viewDue = 0;
      if (e.timeOffset >= 0) {
        if (send('A jump', o.commands().jump?.({ clockId: e.clockId }), { yes: `You are at ${e.callsign}'s time now` }) && wanted === null && aimed() === null) wanted = id;
      } else if (invited.has(id)) o.notify(`${e.callsign} has your invitation and has not answered yet`, 'info');
      else if (send('An invitation', o.commands().invite?.(id), { yes: `${e.callsign} is invited to your time`, no: () => invited.delete(id) })) {
        invited.set(id, now + net!.stores.rules.get().time.inviteTime);
        if (wanted === null && aimed() === null) wanted = id;
      }
    },
    goHome() {
      if (homingUntil > now) return;
      if (send('Going home', o.commands().home?.(), { yes: null, no: () => (homingUntil = 0) })) homingUntil = now + HOMING_TIME;
    },
    get homing() {
      return homing;
    },
    answer,
    copyLink() {
      const callsign = o.me();
      if (callsign === null) return;
      link = o.inviteLink(callsign);
      viewDue = 0;
      o.copy(link).then(
        () => o.notify('Link copied. Whoever opens it launches next to you.', 'info'),
        () => o.notify('The browser did not copy the link: select it in the list and copy it', 'caution'),
      );
    },
    openCrews: () => o.crews?.open(),
    openPhrases,
    say,
    sayTo,
  };
}
