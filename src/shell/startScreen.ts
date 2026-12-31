/**
 * THE WAY TO A FLIGHT UNDER FINGERS (dom/hands.ts): the title has one button, and the page behind it leads to a flight with
 * one more. What a launch needs (a callsign, a craft, a free pad) is chosen already and stands there with "Change", which
 * opens the pages the desk's menu walks through one after the other. Whoever has a ship is shown the way back to it first;
 * whoever came by a friend's link flies to that friend. The rest of the menu stands in the tabs.
 */
import type { ShipRecord } from '@/core/contracts/net';
import type { ClientStores, SpawnRequest } from '@/core/contracts/session';
import { flyableShips, ownShips } from '@/core/crews';
import { clipText, el, playerText, scrollBox, setText } from './dom/kit';
import { findFriend, friendPad, friendSlot, friendWords, sitesIn } from './friend';
import { callsignChoice, callsignField, callsignReady, needsIdentity, type IdentityFlow } from './identity';
import type { MenuVehicle } from './library';
import { linkTone } from './link';
import { newestFirst, removedWords } from './notices';
import { padRows, recommendedPad, type PadRow } from './pads';
import * as S from './screens';
import { isolate, resumeBlock, where } from './screensMore';
import { sameRequest } from './spawnFlow';

/** What the page remembers while the menu is open. */
export interface StartMemory {
  /** The friend whose link opened the page has been taken up: a player who goes alone after that goes alone. */
  invited: boolean;
  /** Launch was pressed before it could be made: it is made as soon as the server answers and knows the pilot. It ends with the page. */
  asked: boolean;
  /** It was a pilot with a callsign who asked: nobody else's name is made for that. */
  named: boolean;
  /** Suggested callsigns that this press found taken. */
  taken: number;
  /** The callsign is being typed. */
  naming: boolean;
  /** The pad that stood here when the page of the pads was opened: it stands again unless one was taken there. */
  before: Pick<S.Selection, 'siteId' | 'padId' | 'padTaken'> | null;
  /** The ship that was flown last. */
  flown: string | null;
  /** The list of ships as it stood before the server had said a word of them; null: it may have. */
  untold: readonly ShipRecord[] | null;
}
export const newStart = ({ link, ships }: Pick<ClientStores, 'link' | 'ships'>): StartMemory => ({ invited: false, asked: false, named: false, taken: 0, naming: false, before: null, flown: null, untold: link.get().state === 'online' ? null : ships.get() });

export interface StartExtras {
  memory: StartMemory;
  flow: IdentityFlow;
  /** The callsign is made. */
  named(): void;
  /** The card for whoever has flown before, on another device; null where none can be recovered. */
  pilot: (() => void) | null;
  /** Out of practice, back to the shared universe. */
  live(): void;
  /** The pad of a launch that had to wait, with the craft on it; null while there is none. */
  ready(): { request: SpawnRequest; held(): string | null; go(): void; giveUp(): void } | null;
  /** This page is what the player looks at, with no card over it. */
  inView(): boolean;
}

/** So many suggested callsigns are tried by one press. */
const NAMES = 5;
/** How long a launch waits for what the server says right after it has let the pilot in (where the friend is, what ships there are), ms. */
const TOLD_MS = 3000;

/** The picture the menu's cards are made of: the first craft on its pad. It stands until the scene draws the craft itself. */
const PICTURE = 'hub-practice';

const chosen = (ctx: S.ScreenCtx): MenuVehicle | null => {
  const { defs } = ctx.deps;
  const id = ctx.sel.vehicleId;
  return (id !== null && defs.shown.includes(id) ? defs.vehicles[id] : undefined) ?? S.offeredVehicles(defs)[0] ?? null;
};

/** The craft of the next flight on its pad, live; until it is drawn, a picture of it where there is one. */
function craftInView(ctx: S.ScreenCtx): { hero(): S.Hero; picture: HTMLElement | null; live(): void } {
  const vehicle = chosen(ctx);
  const hero = (): S.Hero => ({ subject: 'turntable', vehicleId: vehicle?.id ?? null });
  const url = vehicle?.id === S.offeredVehicles(ctx.deps.defs)[0]?.id ? ctx.deps.cards?.[PICTURE] : undefined;
  const picture = url === undefined ? null : el('div', 'sh-pic');
  if (picture) picture.style.backgroundImage = `url("${encodeURI(url!)}")`;
  return { hero, picture, live: () => picture && (picture.dataset['drawn'] = String(ctx.heroDrawn(hero()))) };
}

/** The title with buttons: `go` leads on, to the ships of a pilot who has a callsign with the second. */
export function startTitle(ctx: S.ScreenCtx, go: (tab: 'play' | 'ships') => void): S.ScreenView {
  const view = S.titleScreen(ctx);
  const stage = view.stage!;
  const begin = stage.querySelector<HTMLElement>('.sh-begin')!;
  const fly = S.primary('title-fly', 'Fly', null, () => go('play'), null);
  begin.replaceChildren(fly.root, ...(ctx.deps.identity?.callsign() != null ? [S.button('title-ships', 'My ships', () => go('ships'))] : []));
  begin.dataset['occupy'] = 'bottom';
  stage.querySelector<HTMLElement>('.sh-title-mark')!.dataset['occupy'] = 'top';
  const craft = craftInView(ctx);
  if (craft.picture) stage.prepend(craft.picture);
  const live = (): void => {
    view.live?.();
    craft.live();
  };
  live();
  // (The callsign may be read from the browser's store after the page is drawn.)
  return { ...view, hero: craft.hero, live, key: () => String(ctx.deps.identity?.callsign() != null) };
}

export function startScreen(ctx: S.ScreenCtx, x: StartExtras): S.ScreenView {
  const { deps, sel } = ctx;
  const { memory } = x;
  const { stores } = ctx.session;
  if (!memory.invited) {
    memory.invited = true;
    sel.friend = deps.friends?.join ?? null;
  }
  if (memory.before) {
    if (!sel.padTaken) Object.assign(sel, memory.before);
    memory.before = null;
  }
  const vehicle = chosen(ctx);
  sel.vehicleId = vehicle?.id ?? null;
  const offered = new Set(deps.defs.shown);
  const link = () => deps.lobby.stores.link.get();
  /** Only a pilot with a callsign stands in line for a place: here it is made for that as well. */
  const joins = (): boolean => isUnnamed() && link().state === 'online' && S.lobbyWord(deps.lobby.stores, deps.identity) === 'queued';
  const closed = (): string | null => (ctx.practice ? null : joins() ? 'The lobby is full. Launch puts you in line for a place.' : S.liveClosedReason(ctx));
  /** The server is on its way: a launch that is asked for now is made when it answers. */
  const connecting = (): boolean => linkTone(link().state, ctx.practice) === 'stale';
  const friend = ctx.practice ? null : sel.friend;
  /** The ship to go back to: the one she still sits in, else the one she flew last. A line that is lost for a moment takes nothing of what is known. */
  const shipNow = (): ShipRecord | null => {
    if (ctx.practice || isUnnamed() || (closed() !== null && !connecting())) return null;
    const all = flyableShips(deps.lobby.stores).filter((s) => offered.has(s.vehicleId));
    const mine = new Set(ownShips(deps.lobby.stores));
    const last = (s: ShipRecord): number => (s.vesselId === memory.flown ? Infinity : s.lastFlownWallMs);
    return all.find((s) => s.sessionState === 'flownHere') ?? all.filter((s) => mine.has(s) && resumeBlock(s, true, true) === null).sort((a, b) => Math.sign(last(b) - last(a)) || 0)[0] ?? null;
  };
  const isUnnamed = (): boolean => !ctx.practice && needsIdentity(deps.identity, x.flow);
  const unnamed = isUnnamed();
  if (unnamed && memory.named) memory.asked = memory.named = false;
  const ready = x.ready();
  const own = ready === null ? shipNow() : null;
  /** The page leads with the ship, or, where it is about a friend or a launch that waits, has it in a line. */
  const ship = friend === null && ctx.spawn.pending() === null ? own : null;
  /** A pad the player took goes before a friend's. */
  const ownPad = sel.padTaken === true;
  /** When the server let the player in, for this page. */
  let since: number | null = null;
  /** It has not yet said who is there, or whether the pilot has a ship to go back to. */
  const seeks = (): boolean =>
    ((friend !== null && !ownPad && stores.roster.get().length === 0) || (!ctx.practice && !unnamed && deps.lobby.stores.ships.get() === memory.untold)) && (since === null || performance.now() - since < TOLD_MS);

  // ---- the launch: the craft, and the pad that is free for it now
  const fits = vehicle ? S.classOfVehicle(ctx, vehicle) : null;
  const pads = (): { to: { site: string; pad: string } | null; row: PadRow | null; count: number } => {
    if (!fits) return { to: null, row: null, count: 0 };
    const { cls, fit } = fits;
    const states = stores.pads.get();
    const tick = S.liveTickOf(ctx);
    const rows = padRows(sitesIn(deps.defs), states, cls, tick, fit).filter((r) => r.usable);
    const taken = rows.find((r) => r.siteId === sel.siteId && r.padId === sel.padId);
    const to = friend !== null && !ownPad ? friendPad(deps.defs, findFriend(stores.roster.get(), friend), states, cls, tick, fit) : taken && (ownPad || taken.free || taken.state === null) ? { site: taken.siteId, pad: taken.padId } : recommendedPad(sitesIn(deps.defs), states, cls, tick, fit);
    return { to, row: rows.find((r) => r.siteId === to?.site && r.padId === to?.pad) ?? null, count: rows.length };
  };
  const nameOf = (v: MenuVehicle): string => sel.craftName.trim().slice(0, S.NAME_MAX).trim() || S.shortName(v);
  const request = (): SpawnRequest | null => {
    const { to } = pads();
    if (!vehicle || !to) return null;
    return { vehicleId: vehicle.id, site: to.site, pad: to.pad, name: nameOf(vehicle), slot: friend !== null ? friendSlot(findFriend(stores.roster.get(), friend)) : { kind: 'live' } };
  };
  const launch = (): void => {
    const r = request();
    if (!r) return;
    memory.asked = false;
    memory.naming = false;
    Object.assign(sel, { siteId: r.site, padId: r.pad, slot: r.slot });
    ctx.launch(r);
  };
  const fly = (): void => {
    const why = closed();
    if (why === null && !unnamed && (act !== 'launch' || !seeks())) return launch();
    // (Beside another button nothing would say that this one waits.)
    if (act !== 'launch') return ctx.note(why ?? '');
    memory.asked = !memory.asked;
    memory.named = !unnamed;
    memory.taken = 0;
    live();
  };
  /** A page of the desk's flow, for this one choice. */
  const open = (step: 'pad' | 'briefing'): void => {
    const { to } = pads();
    if (to) [sel.siteId, sel.padId] = [to.site, to.pad];
    if (step === 'pad') {
      memory.before = { siteId: sel.siteId, padId: sel.padId, padTaken: ownPad };
      sel.padTaken = false;
    }
    if (friend === null) sel.slot = { kind: 'live' };
    ctx.spawn.acknowledge();
    ctx.send({ type: 'launch' });
    ctx.send({ type: 'step', step });
  };

  // ---- the callsign of a pilot who has none
  const choice = unnamed && deps.identity ? callsignChoice(ctx, deps.identity, x.flow, () => paint(), x.named) : null;
  if (choice && x.flow.name === '' && x.flow.typedAt === 0) x.flow.name = deps.identity!.generate();
  const typed = choice ? callsignField(x.flow, choice) : null;
  // (No account is made of half a name: Launch is pressed again when it stands.)
  typed?.field.addEventListener('input', () => (memory.asked = false), { capture: true });
  const naming = el('div', 'sh-fieldset');
  const callsign = choice
    ? S.row('callsign-change', 'sh-none', '', 'Your callsign: others see it', 'Change', null, () => {
        memory.naming = true;
        memory.asked = false;
        paint();
        typed!.field.focus();
        typed!.field.select();
      })
    : null;
  // (Another name than the one that stood there when Launch was pressed.)
  naming.addEventListener('click', (e) => void ((e.target as HTMLElement).closest('button') && (memory.asked = false)), { capture: true });
  if (typed && choice) naming.append(el('div', 'sh-label', 'Your callsign'), typed.field, typed.verdict, el('div', 'sh-btns', S.button('callsign-generate', 'Suggest another', () => choice.set(deps.identity!.generate()))));
  /** (A name nobody typed is not the player's to defend: when it is taken, another is suggested.) */
  const paint = (): void => {
    if (!choice || !typed || !callsign) return;
    const { flow } = x;
    if (!memory.naming && flow.phase === 'choose') {
      // (The server says it when the name is made. Any other failure keeps the name: an answer that was lost is asked for again with it.)
      if (flow.check?.status === 'taken' || (/\btaken\b/i.test(flow.error ?? '') && memory.taken < NAMES)) {
        memory.taken++;
        choice.set((flow.check?.status === 'taken' ? flow.check.suggestions[0] : undefined) ?? deps.identity!.generate());
        return;
      }
      if (flow.error !== null || flow.check?.status === 'invalid') memory.naming = true;
    }
    if (flow.error !== null || flow.check?.status === 'invalid') memory.asked = false;
    typed.paint();
    callsign.row.hidden = memory.naming;
    naming.hidden = !memory.naming;
    setText(callsign.row.querySelector('.sh-row-main > .sh-clip')!, flow.name.toUpperCase());
    live();
  };

  // ---- the page
  const head = (title: Node | string, text: Node | string | null): HTMLElement => el('div', 'sh-start-head', el('h1', '', title), text === null ? null : el('p', '', text));
  const craft = vehicle ? S.row('craft-change', 'sh-none', S.vehicleTitle(ctx, vehicle), S.vehicleLine(ctx, vehicle), 'Change', `${deps.format.number(S.offeredVehicles(deps.defs).length)} craft`, () => ctx.send({ type: 'tab', tab: 'hangar' })) : null;
  const pad = S.row('pad-change', 'sh-none', '', '', 'Change', '', () => open('pad'));
  // (Not before there is a pilot to stand a craft ready for.)
  const details = vehicle && !unnamed ? S.row('details', 'sh-none', '', 'Its name, where you start, and standing it ready for later', 'Open', null, () => open('briefing')) : null;
  const list = el('div', 'sh-list', callsign?.row, craft?.row, pad.row);

  const notice = el('div', 'sh-plate');
  notice.dataset['testid'] = 'start-notice';
  const noticeText = el('p', 'sh-body', '');
  notice.append(noticeText);
  const gone = !ctx.practice ? newestFirst(deps.lobby.stores.removedShips?.get() ?? [])[0] : undefined;
  const lost = gone ? S.row('ship-lost', 'sh-none', playerText(gone.name, S.NAME_MAX), '', 'Why', null, () => ((sel.shipId = null), ctx.send({ type: 'tab', tab: 'ships' }))) : null;

  const goBack = (s: ShipRecord): void => {
    const why = closed();
    if (why !== null) ctx.note(why);
    else ctx.resume(s.vesselId, s.name);
  };
  const back = own && !ship ? S.row('return', 'sh-none', playerText(own.name, S.NAME_MAX), '', 'Return', null, () => goBack(own)) : null;

  let title: HTMLElement;
  const where_ = el('span', '', '');
  if (ready) title = head('Your pad is ready', where_);
  else if (ctx.practice) title = head('Practice', 'Your own pads, no network. Nothing is kept.');
  else if (friend !== null) title = head(el('span', '', 'Fly with ', playerText(friend, 24)), where_);
  else if (ship) title = head(playerText(ship.name, S.NAME_MAX), where_);
  else if (unnamed) title = head('Your first flight', 'All is chosen for you. Launch, or change it.');
  else title = head('A new flight', null);

  /** Whoever looks at something else first presses Launch again. */
  const instead = (run: () => void) => (): void => {
    memory.asked = false;
    run();
  };
  // (A pad of the one universe is none of the other's.)
  const practise = instead(() => ((sel.padTaken = false), ctx.startPractice()));
  const newOne = S.button('launch-commit', '', fly);
  const links = el('div', 'sh-btns sh-links');
  if (ready) links.append(S.button('pad-give-up', 'Give the pad up', () => x.ready()?.giveUp()));
  if (ctx.practice) links.append(S.button('leave-practice', 'Back to the shared universe', instead(() => ((sel.padTaken = false), x.live()))));
  else {
    const invites = deps.friends?.join ?? null;
    if (friend !== null) links.append(S.button('fly-alone', 'Fly on your own', instead(() => ((sel.friend = null), (sel.slot = { kind: 'live' }), ctx.rebuild()))));
    else if (invites !== null) links.append(S.button('fly-with', `Fly with ${isolate(invites, 24)}`, instead(() => ((sel.friend = invites), (sel.padTaken = false), ctx.rebuild()))));
    if (unnamed && x.pilot) links.append(S.button('have-pilot', 'I already have a pilot', instead(x.pilot)));
    if (deps.practice) links.append(S.button('practice', 'Practise offline', practise));
    if (!unnamed && deps.friends) links.append(S.button('invite-friends', 'Invite friends', instead(() => S.inviteFriends(ctx))));
    if (!unnamed && deps.crews) links.append(S.button('crews', 'Crews', instead(() => deps.crews!.open())));
  }

  // ---- the one button, by what can be done now
  type Act = 'pad' | 'launch' | 'return' | 'practise' | 'takeBack' | 'reload' | 'queue';
  const actNow = (): Act => {
    if (x.ready() !== null) return 'pad';
    if (ctx.spawn.pending() !== null) return 'queue';
    if (ctx.practice || closed() === null || ship) return ship ? 'return' : 'launch';
    // (A link that is slow to come goes on trying: what was asked for stands.)
    if (connecting() || joins() || (memory.asked && (link().state === 'offline' || link().state === 'maintenance' || S.lobbyWord(deps.lobby.stores, deps.identity) === 'maintenance'))) return 'launch';
    if (link().state === 'takenOver' && deps.takeBack) return 'takeBack';
    if (link().state === 'incompatible') return 'reload';
    return deps.practice ? 'practise' : 'launch';
  };
  const act = actNow();
  // (The page has something better to offer than what was asked for: the player says which.)
  if (act !== 'launch' || ctx.practice) memory.asked = false;
  const main = S.primary(
    { pad: 'pad-go', launch: 'launch-commit', return: 'return', practise: 'practise-now', takeBack: 'take-back', reload: 'reload', queue: 'queue-open' }[act],
    { pad: 'Go to the pad', launch: 'Launch', return: 'Return to it', practise: 'Practise offline', takeBack: 'Play here instead', reload: 'Load the new version', queue: 'In the queue' }[act],
    '',
    {
      pad: () => x.ready()?.go(),
      launch: fly,
      return: () => ship && goBack(ship),
      practise,
      takeBack: () => deps.takeBack?.(),
      reload: () => location.reload(),
      queue: () => {
        const r = ctx.spawn.pending();
        if (r) [sel.vehicleId, sel.siteId, sel.padId, sel.slot] = [r.vehicleId, r.site, r.pad, r.slot];
        ctx.send({ type: 'launch' });
        ctx.send({ type: 'step', step: 'briefing' });
      },
    }[act],
    null,
  );

  // (Another subject is read from its top.)
  const first = ship !== null || ready !== null;
  const waits = ctx.spawn.pending();
  const body = scrollBox(`start-${ctx.practice ? 'practice' : (friend ?? 'own')}`, title, notice, back || lost ? el('div', 'sh-list', back?.row, lost?.row) : null, first ? el('div', 'sh-start-new', el('div', 'sh-label', 'A new flight'), newOne) : null, callsign ? naming : null, list, waits && !first ? el('div', 'sh-btns', newOne) : null, details ? el('div', 'sh-list', details.row) : null, links.firstElementChild ? links : null);
  const view = craftInView(ctx);
  /** The page was made for this ship, or for none. */
  const madeFor = own?.vesselId;
  /** What a press waits for. */
  const waitWords = (): string => (link().state === 'queued' || joins() ? 'When there is a place for you' : 'When the server answers');
  const live = (): void => {
    view.live();
    const why = closed();
    if (why === null) since ??= performance.now();
    if (!unnamed && isUnnamed()) memory.asked = false;
    // (A server that is slow to answer is waking up: how long that takes nobody can say.)
    notice.hidden = why === null;
    if (why !== null) setText(noticeText, why);
    notice.dataset['tone'] = why !== null && !connecting() ? 'warn' : '';
    if (gone && lost) {
      const w = removedWords(gone, deps.wallNow(), deps.lobby.stores.rules.get(), deps.format);
      setText(lost.sub, `${w.label} while you were away, ${w.ago}`);
    }
    const at = (s: ShipRecord): string => `${s.sessionState === 'flownHere' ? 'You are still aboard · ' : ''}${where(s, ctx)}`;
    if (own && back) setText(back.sub, at(own));
    if (ready) {
      const held = ready.held();
      setText(where_, held === null ? 'Your craft stands on it.' : `Your craft stands on it. It is held for you for ${held} more.`);
    } else if (ship) setText(where_, at(ship));
    else if (friend !== null) {
      // (Who is online is told to a pilot with a callsign only.)
      const words = friendWords(friend, findFriend(stores.roster.get(), friend), deps.defs, ctx.linkUp());
      setText(where_, unnamed ? `${friend} invited you. If they are online, you launch next to them.` : `${words.where}.${ownPad ? '' : ` ${words.what}`}`);
    }
    const { row, to, count } = pads();
    const site = to ? deps.defs.sites[to.site] : undefined;
    const state = row ? S.padStateWords(ctx, row) : null;
    setText(pad.row.querySelector('.sh-row-main > .sh-clip')!, row?.name ?? 'No pad takes this craft');
    setText(pad.sub, site ? `${site.name}${row?.state && state ? ` · ${state.value === 'Free' ? 'free now' : `${state.value.toLowerCase()}, ${state.caption}`}` : ''}` : '');
    setText(pad.caption, `${deps.format.number(count)} ${count === 1 ? 'pad' : 'pads'}`);
    if (vehicle && details) setText(details.row.querySelector('.sh-row-main > .sh-clip')!, clipText(nameOf(vehicle), S.NAME_MAX));
    // (Beside its heading the craft is named right below.)
    if (vehicle) setText(newOne, first ? 'Launch' : `Launch ${S.vehicleTitle(ctx, vehicle)}`);
    newOne.setAttribute('aria-disabled', String(to === null));
    // (What is in the queue already is not launched again.)
    const next = request();
    newOne.hidden = waits !== null && next !== null && sameRequest(waits, next);
    const making = x.flow.phase === 'creating' || x.flow.confirmed;
    if (act === 'launch') {
      const soon = memory.asked && !making;
      setText(main.text, soon ? 'Launching soon' : making ? 'One moment' : 'Launch');
      setText(main.sub, soon ? `${why === null && friend !== null ? `Looking for ${friend}` : waitWords()}. Tap to stay.` : why !== null ? waitWords() : (row?.name ?? ''));
      main.root.setAttribute('aria-disabled', String(to === null || making || (choice !== null && !callsignReady(x.flow))));
      if (memory.asked && (why === null || joins()) && to !== null && x.inView()) {
        if (choice) choice.confirm();
        // (Not from within the drawing of the page that it leaves; and by then the player may be on the way back to a ship.)
        else if (!seeks() && shipNow()?.vesselId === madeFor) queueMicrotask(() => memory.asked && x.inView() && launch());
      }
    } else if (act === 'pad' && ready) setText(main.sub, ready.request.name);
    else if (act === 'return' && ship) {
      const words = why !== null ? waitWords() : ship.name;
      main.root.setAttribute('aria-disabled', String(why !== null));
      if (main.sub.dataset['v'] !== words) {
        main.sub.dataset['v'] = words;
        main.sub.replaceChildren(why !== null ? words : playerText(ship.name, S.NAME_MAX));
      }
    } else if (act === 'queue') setText(main.sub, ctx.spawn.phase().kind === 'queued' ? S.queueWords(ctx, ctx.spawn.phase() as Parameters<typeof S.queueWords>[1]).place : 'Waiting for the answer');
    else if (act === 'practise') setText(main.sub, 'Your own pads. Nothing is kept.');
    if (why === null || joins()) choice?.live();
  };
  paint();
  live();
  const page = el('div', 'sh-rail-body sh-start', body);
  return {
    main: page,
    foot: main.root,
    stage: el('div', '', view.picture),
    chrome: 'frame',
    bar: 'tabs',
    prompts: () => [{ action: 'menu:activate', text: 'Select' }, { action: 'menu:back', text: 'Back' }],
    focus: main.root.dataset['focus'],
    hero: view.hero,
    key: () => [ctx.practice, closed() !== null, actNow(), x.ready() === null && shipNow()?.vesselId, isUnnamed(), friend, sel.vehicleId, deps.lobby.stores.removedShips?.get().length].join('|'),
    live,
  };
}
