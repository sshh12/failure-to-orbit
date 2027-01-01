/**
 * The menu's screens, second half: My Ships (what is kept, for how long and why; resume, rename, abandon with
 * its confirmation), the rules ("How this universe works": four large read-outs, the detail behind them),
 * Credits and the controls reference (Settings is settingsScreen.ts). See screens.ts for how a screen is built and patched.
 */
import type { PadClass, RemovedShip, SharedShip, ShipRecord } from '@/core/contracts/net';
import { flyableShips, mayDo, ownerChoices, whose } from '@/core/crews';
import { padsOf } from '@/core/defs/sites';
import { clipText, el, focusable, keyCap, playerText, scrollBox, setText, withUnit } from './dom/kit';
import { byHand } from './dom/hands';
import { CREDITS_SECTION } from './library';
import { damageWords, keptWords, newestFirst, removedWords } from './notices';
import { PAD_CLASSES, padHosts } from './pads';
import { formatSpan, isNever, retentionSentence, rulesView, type PadsByClass } from './rulesView';
import { button, NAME_MAX, primary, readout, row, titles, vehicleTitle, type ScreenCtx, type ScreenView } from './screens';

const cap = (s: string): string => (s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s);
export const isolate = (s: string, max = NAME_MAX): string => `⁨${clipText(s, max)}⁩`;

// ---------------------------------------------------------------------------------------------- my ships

export function where(s: ShipRecord, ctx: ScreenCtx): string {
  const body = ctx.deps.defs.bodies[s.bodyId]?.name ?? s.bodyId;
  if (s.orbit && s.situation === 'orbiting') return `Orbiting ${body} · ${withUnit(ctx.deps.format.apsis(s.orbit.apoapsisAltitude))} × ${withUnit(ctx.deps.format.apsis(s.orbit.periapsisAltitude))}`;
  return `${cap(s.situation)} · ${body}`;
}

/** Why a ship cannot be resumed from here, or null when it can. */
export function resumeBlock(s: ShipRecord, shown: boolean, linkUp: boolean): string | null {
  if (!linkUp) return 'The universe cannot be reached now.';
  if (s.sessionState === 'flownElsewhere') return 'It is flown from another tab or device of yours.';
  if (!shown) return 'Its craft cannot be drawn yet: its models are still being built.';
  return null;
}

/** Another pilot flies it, or what it is docked to: one may come aboard all the same, and an owner undock the own craft. */
function helmNote(s: ShipRecord, shared: boolean): string | null {
  if (s.sessionState !== 'flownByOther') return null;
  const pilot = s.flownBy !== null ? isolate(s.flownBy) : 'another pilot';
  return shared || !s.isAssembly ? `${cap(pilot)} flies it now. You can come aboard.` : `It is docked and ${pilot} has the helm. Come aboard and undock to fly it yourself.`;
}

export function shipsScreen(ctx: ScreenCtx): ScreenView {
  const { deps } = ctx;
  const universe = deps.lobby.universe;
  const rules = deps.lobby.stores.rules.get();
  const span = (s: number): string => formatSpan(s, (x, d = 0) => deps.format.number(x, d));
  const offered = new Set(deps.defs.shown);
  const { stores } = deps.lobby;
  const shipsNow = (): readonly ShipRecord[] => flyableShips(stores);
  const sharedNow = (): readonly SharedShip[] => stores.sharedShips?.get() ?? [];
  const sharedOf = (vesselId: string): SharedShip | undefined => sharedNow().find((x) => x.ship.vesselId === vesselId);
  const crewsNow = () => stores.crews?.get() ?? null;
  /** (What the server has not said of the crews it judges itself.) */
  const may = (s: ShipRecord, act: 'take' | 'edit'): boolean => {
    const [x, crews] = [sharedOf(s.vesselId), crewsNow()];
    return !x || (crews ? mayDo({ owner: x.ownerId, access: x.access }, act, crews) : act === 'take');
  };
  const whoseIs = (s: ShipRecord): string => {
    const [x, crews] = [sharedOf(s.vesselId), crewsNow()];
    return x && crews ? whose(x.ownerId, crews) : '';
  };
  const blockOf = (s: ShipRecord): string | null => resumeBlock(s, offered.has(s.vehicleId), ctx.linkUp()) ?? (may(s, 'take') ? null : 'It is not lent to you now.');
  const ships = shipsNow();
  if (!ctx.sel.shipId || !ships.some((s) => s.vesselId === ctx.sel.shipId)) ctx.sel.shipId = ships[0]?.vesselId ?? null;
  const selected = (): ShipRecord | undefined => shipsNow().find((s) => s.vesselId === ctx.sel.shipId);
  const resume = (s: ShipRecord): void => {
    if (blockOf(s) !== null) return;
    ctx.sel.shipId = s.vesselId;
    ctx.resume(s.vesselId, s.name);
  };
  const rename = (): boolean => {
    const s = selected();
    if (!s || !ctx.linkUp() || !may(s, 'edit')) return false;
    ctx.modal({
      name: 'rename',
      title: 'Rename this ship',
      body: ['Everyone sees the name above the craft.'],
      field: { label: 'Name', value: s.name, maxLength: NAME_MAX },
      primary: {
        text: 'Rename',
        run: async (value) => {
          const next = value.trim();
          if (next.length === 0) return 'A ship needs a name.';
          if (next === s.name) return null;
          const r = await universe.rename(s.craftId, next).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
          if (!r.ok) return r.reason ?? 'The name was not accepted.';
          ctx.note(`Renamed to ${isolate(next)}.`);
          return null;
        },
      },
      secondary: { text: 'Keep the name' },
    });
    return true;
  };
  const abandon = (): boolean => {
    const s = selected();
    if (!s || !ctx.linkUp() || !may(s, 'edit')) return false;
    // The rule's effect, in the player's words (frontend-ux 5.12): what happens, when, and that it cannot be undone.
    const standing = s.expiry.rule === 'pads';
    const effect = standing
      ? 'It goes back to the hangar and its pad is free. Nothing is lost.'
      : s.isAssembly
        ? `It stays docked to its station, unowned, and keeps counting against your ${deps.format.number(rules.expiry.shipSlots)} ships until the station is gone.`
        : 'It is gone for good, wherever it is. If another pilot sits in it, it stays, and is nobody\'s.';
    ctx.modal({
      name: 'abandon',
      tone: 'warn',
      irreversible: true,
      title: 'Abandon this ship?',
      body: [el('p', 'sh-body', playerText(s.name, NAME_MAX), ` · ${where(s, ctx)}`), effect],
      primary: {
        text: 'Abandon it',
        run: async () => {
          const r = await universe.abandon(s.craftId).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
          if (!r.ok) return r.reason ?? 'The ship could not be abandoned.';
          ctx.note(`${isolate(s.name)} is abandoned.`);
          return null;
        },
      },
      secondary: { text: 'Keep it' },
    });
    return true;
  };

  /** Gives the ship to a crew, or takes it back. Asked first where the player could not take it back. */
  const give = (s: ShipRecord, owner: string): void => {
    const crew = crewsNow()?.mine.find((c) => c.id === owner);
    const run = async (): Promise<string | null> => {
      const r = await universe.give(s.craftId, owner).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
      if (!r.ok) return r.reason ?? 'The ship keeps its owner.';
      ctx.note(crew ? `${isolate(s.name)} belongs to ${isolate(crew.name)} now: everybody in it can fly it.` : `${isolate(s.name)} is yours alone again.`);
      return null;
    };
    if (!crew || crew.members[crewsNow()!.me] === 'lead') {
      void run().then((no) => no !== null && ctx.note(no));
      return;
    }
    ctx.modal({
      name: 'give',
      tone: 'warn',
      title: `Give it to ${isolate(crew.name)}?`,
      body: ['Everybody in the crew can fly it then. Only the one who leads the crew can give it back to you.'],
      primary: { text: 'Give it to the crew', run },
      secondary: { text: 'Keep it' },
    });
  };

  const slots = el('span', '', '');
  const list = el('div', 'sh-list');
  const sharedList = el('div', 'sh-list');
  const parts = ships.map((s) => {
    const r = row(`ship-${s.vesselId}`, 'sh-none', playerText(s.name, NAME_MAX), '', '', '', () => (goneId === null && s.vesselId === ctx.sel.shipId ? resume(s) : choose(`ship-${s.vesselId}`)), false);
    (sharedOf(s.vesselId) ? sharedList : list).append(r.row);
    return { id: s.vesselId, parts: r };
  });
  const detail = el('div', 'sh-group');
  detail.dataset['testid'] = 'ship-detail';
  const why = el('p', 'sh-body', '');
  const block = el('p', 'sh-body sh-dim', '');
  const facts = el('p', 'sh-body sh-dim', '');
  // "Show on the map" is offered only where a host answers it (review 2, N14: a button and a key that did nothing).
  const canTrack = deps.spectate?.ship === true;
  const says = el('p', 'sh-body sh-dim', 'Abandon gives the ship up for good.');
  const owners = el('div', 'sh-seg');
  const ownerGroup = el('div', 'sh-group', el('div', 'sh-label', 'Whose it is'), owners);
  ownerGroup.dataset['testid'] = 'ship-owner';
  /** "Me or my crew", for a ship the player may give: without a crew there is nothing to choose. */
  const showOwners = (s: ShipRecord | undefined): void => {
    const crews = crewsNow();
    ownerGroup.hidden = !s || !crews || crews.mine.length === 0 || !may(s, 'edit');
    if (ownerGroup.hidden) return;
    const owner = sharedOf(s!.vesselId)?.ownerId ?? crews!.me;
    const choices = ownerChoices(crews!);
    const key = JSON.stringify([s!.craftId, owner, choices, ctx.linkUp()]);
    if (owners.dataset['v'] === key) return;
    owners.dataset['v'] = key;
    owners.replaceChildren(
      ...choices.map((c) => {
        const b = focusable(el('button', 'sh-seg-b', c.owner === crews!.me ? c.name : playerText(c.name, NAME_MAX)), `owner-${c.owner}`, () => c.owner !== owner && give(s!, c.owner));
        b.setAttribute('aria-pressed', String(c.owner === owner));
        b.setAttribute('aria-disabled', String(!ctx.linkUp()));
        return b;
      }),
    );
  };
  const actions = el('div', 'sh-btns', button('ship-rename', 'Rename', () => void rename(), deps.keys.label('KeyR')), button('ship-abandon', 'Abandon ship', () => void abandon(), deps.keys.label('Delete')), ...(canTrack ? [button('ship-track', 'Show on the map', () => void track(), deps.keys.label('KeyF'))] : []));
  const track = (): boolean => {
    const s = selected();
    if (!s) return false;
    deps.intent({ kind: 'trackShip', vesselId: s.vesselId });
    return true;
  };
  const harm = el('p', 'sh-body sh-warn');
  harm.dataset['testid'] = 'ship-damage';
  const detailLabel = el('div', 'sh-label', 'Why it is kept');
  detail.append(harm, detailLabel, why, facts, block, ownerGroup, actions, says);
  const go = primary('ship-resume', 'Fly this ship', '', () => {
    const s = selected();
    const g = goneSelected();
    if (g) boardAgain(g);
    else if (s && goneId === null) resume(s);
  }, deps.keys.label('Enter'));

  // The ships that ended, or stopped being the player's, while she was not aboard, each with its reason, newest first. A line takes the focus and explains itself; it offers something to do only where the craft is still there and nobody's.
  const removedNow = (): RemovedShip[] => newestFirst(deps.lobby.stores.removedShips?.get() ?? []);
  const removed = removedNow();
  /** The removed craft the focus is on, or null while it is on a ship or elsewhere. */
  let goneId: string | null = ships.length === 0 ? (removed[0]?.craftId ?? null) : null;
  const goneSelected = (): RemovedShip | undefined => (goneId === null ? undefined : removedNow().find((r) => r.craftId === goneId));
  /** Why a ship that is no longer the player's cannot be boarded from here, or null when it can. */
  const boardBlock = (r: RemovedShip): string | null => (!r.boardable ? 'You no longer have it' : !ctx.linkUp() ? 'The universe cannot be reached now' : !offered.has(r.vehicleId) ? 'Its craft cannot be drawn yet' : null);
  const boardAgain = (r: RemovedShip): void => {
    if (boardBlock(r) === null) ctx.resume(r.vesselId, r.name);
  };
  const goneList = el('div', 'sh-list');
  const goneParts = removed.map((r) => {
    const p = row(`gone-${r.craftId}`, 'sh-none', playerText(r.name, NAME_MAX), '', '', r.boardable ? 'unowned' : 'ended', () => (goneId === r.craftId ? boardAgain(r) : choose(`gone-${r.craftId}`)));
    if (!r.boardable) p.row.classList.add('sh-static');
    goneList.append(p.row);
    return { id: r.craftId, parts: p };
  });
  const gone = removed.length > 0 ? el('div', 'sh-group', el('div', 'sh-label', 'Ships you no longer have'), goneList) : null;
  if (gone) gone.dataset['testid'] = 'ships-removed';
  /** Under fingers the title leads here before the server has said what there is. */
  const unsaid = (): boolean => byHand() && !ctx.linkUp() && ships.length === 0 && removed.length === 0;
  const shared = ships.some((s) => sharedOf(s.vesselId)) ? el('div', 'sh-group', el('div', 'sh-label', 'Ships you share'), sharedList) : null;
  const none = el('p', 'sh-note', unsaid() ? 'Your ships are shown here when the server answers.' : removed.length > 0 ? 'You have no ship now. A ship you fly is kept here.' : shared ? 'You have no ship of your own. A ship you fly is kept here.' : 'No ship yet. A ship you fly is kept here.');
  if (shared) shared.dataset['testid'] = 'ships-shared';
  const body = scrollBox('ships', ships.some((s) => !sharedOf(s.vesselId)) ? list : none, shared, ships.length > 0 || removed.length > 0 ? detail : null, gone);
  const main = el('div', 'sh-rail-body', titles('My ships', slots), body);
  const live = (): void => {
    const now = deps.wallNow();
    const all = shipsNow();
    const gones = removedNow();
    // The head of the screen says how many ships there are and, to an owner who returns, how many are gone (the list is below, perhaps under the fold).
    setText(slots, unsaid() ? '' : `${deps.format.number(stores.shipSlots?.get() ?? stores.ships.get().length)} of ${deps.format.number(rules.expiry.shipSlots)} ships${gones.length > 0 ? ` · ${deps.format.number(gones.length)} you no longer have` : ''}`);
    for (const p of parts) {
      const s = all.find((x) => x.vesselId === p.id);
      if (!s) continue;
      const k = keptWords(s.expiry, now, rules, deps.format);
      setText(p.parts.sub, `${s.damaged ? 'Damaged · ' : ''}${where(s, ctx)}`);
      const others = whoseIs(s);
      setText(p.parts.value, others === '' ? k.value : isolate(others));
      setText(p.parts.caption, others === '' ? k.caption : k.soon ? `${k.value} ${k.caption}` : '');
      p.parts.value.className = k.soon && others === '' ? 'sh-warn' : '';
      p.parts.mark.className = `sh-mark ${s.sessionState === 'idle' ? 'sh-free' : 'sh-busy'}`;
      p.parts.row.classList.toggle('is-selected', s.vesselId === ctx.sel.shipId && goneId === null);
    }
    for (const p of goneParts) {
      const r = gones.find((x) => x.craftId === p.id);
      if (!r) continue;
      const w = removedWords(r, now, rules, deps.format);
      setText(p.parts.sub, w.label);
      setText(p.parts.value, w.ago);
      p.parts.row.classList.toggle('is-selected', r.craftId === goneId);
    }
    // The detail explains the line in focus: a removed craft (when, and why in the rule's own numbers), else the selected ship.
    const g = goneSelected();
    const damaged = g ? null : selected()?.damaged ?? null;
    setText(harm, damaged ? damageWords(damaged, now, deps.format) : '');
    harm.hidden = damaged === null;
    setText(detailLabel, g ? 'What became of it' : 'Why it is kept');
    const mine = selected();
    actions.hidden = says.hidden = g !== undefined || (mine !== undefined && !may(mine, 'edit'));
    showOwners(g ? undefined : mine);
    if (g) {
      const w = removedWords(g, now, rules, deps.format);
      const key = `${g.craftId}|${w.why}`;
      if (why.dataset['gone'] !== key) {
        why.dataset['gone'] = key;
        why.replaceChildren(w.why);
      }
      const vehicle = deps.defs.vehicles[g.vehicleId];
      setText(facts, `${vehicle ? `${vehicleTitle(ctx, vehicle)} · ` : ''}yours until ${w.ago}`);
      block.hidden = true;
      const no = boardBlock(g);
      setText(go.text, g.boardable ? 'Board it again' : 'Fly this ship');
      go.root.setAttribute('aria-disabled', String(no !== null));
      const under = `gone:${g.craftId}:${no ?? ''}`;
      if (go.sub.dataset['v'] !== under) {
        go.sub.dataset['v'] = under;
        go.sub.replaceChildren(no ?? playerText(g.name, NAME_MAX));
      }
      return;
    }
    setText(go.text, 'Fly this ship');
    why.dataset['gone'] = '';
    const s = selected();
    if (!s) return;
    const b = blockOf(s);
    setText(go.text, may(s, 'take') ? 'Fly this ship' : isolate(whoseIs(s)));
    // What renews what, as ARCHITECTURE 15.5 has it: the server's own reason first, then the rule.
    const reason = s.expiry.reasonText.trim();
    why.replaceChildren(playerText(/[.!?]$/.test(reason) ? reason : `${reason}.`, 160), s.expiry.protectedBy !== null ? ` Kept by ${isolate(s.expiry.protectedBy)}'s visits too.` : '', ` ${retentionSentence(rules, deps.format)}`);
    const vehicle = deps.defs.vehicles[s.vehicleId];
    setText(facts, `${vehicle ? `${vehicleTitle(ctx, vehicle)} · ` : ''}${s.crew > 0 ? `${deps.format.number(s.crew)} crew · ` : ''}Δv left ${withUnit(deps.format.deltaV(s.deltaVRemaining))}${s.nodesSaved > 0 ? ` · ${deps.format.number(s.nodesSaved)} planned burns saved` : ''}`);
    const note = b ?? helmNote(s, sharedOf(s.vesselId) !== undefined);
    setText(block, note ?? '');
    block.hidden = note === null;
    go.root.setAttribute('aria-disabled', String(b !== null));
    // The ship's name under the button is a player's string: an isolated run, as everywhere (found by hostile.spec.ts).
    const at = ` · ${where(s, ctx)}`;
    const under = b !== null ? 'It cannot be flown now' : `name:${s.name}${at}`;
    if (go.sub.dataset['v'] !== under) {
      go.sub.dataset['v'] = under;
      go.sub.replaceChildren(...(b !== null ? [under] : [playerText(s.name, NAME_MAX), at]));
    }
  };
  /** A ship, or a craft that is gone, becomes the one the detail and the keys are about. */
  const choose = (id: string): void => {
    const before = goneId;
    goneId = id.startsWith('gone-') && removedNow().some((r) => r.craftId === id.slice('gone-'.length)) ? id.slice('gone-'.length) : null;
    const sid = id.startsWith('ship-') ? id.slice('ship-'.length) : null;
    const other = sid !== null && sid !== ctx.sel.shipId && shipsNow().some((s) => s.vesselId === sid);
    if (other) ctx.sel.shipId = sid;
    if (other || goneId !== before) live();
  };
  live();
  return {
    main,
    foot: ships.length > 0 || removed.some((r) => r.boardable) ? go.root : null,
    chrome: 'frame',
    bar: 'tabs',
    prompts: () => {
      const s = selected();
      const g = goneSelected();
      if (g && boardBlock(g) === null) return [{ action: 'menu:activate', text: 'Board' }, { action: 'menu:back', text: 'Back' }];
      // A craft that is gone offers nothing but the way back.
      if (!s || goneId !== null) return [{ action: 'menu:back', text: 'Back' }];
      const can = blockOf(s) === null;
      return [...(can ? [{ action: 'menu:activate', text: 'Fly' }] : []), ...(ctx.linkUp() && may(s, 'edit') ? [{ action: 'menu:edit', text: 'Rename' }, { action: 'menu:remove', text: 'Abandon' }] : []), ...(canTrack ? [{ action: 'menu:secondary', text: 'Map' }] : []), { action: 'menu:back', text: 'Back' }];
    },
    // The keys of a ship act on the selected ship, never while the focus is on a craft that is gone.
    actions: { 'menu:secondary': () => canTrack && goneId === null && track(), 'menu:edit': () => goneId === null && rename(), 'menu:remove': () => goneId === null && abandon() },
    focus: ctx.sel.shipId ? `ship-${ctx.sel.shipId}` : removed[0] ? `gone-${removed[0].craftId}` : undefined,
    hero: () => ({ subject: 'earth' }),
    key: () => `${unsaid()}${shipsNow().map((s) => `${s.vesselId}:${s.name}:${sharedOf(s.vesselId)?.ownerId ?? ''}`).join('|')}#${removedNow().map((r) => `${r.craftId}:${r.boardable}`).join('|')}`,
    live,
    onFocus: (id, picked) => picked && choose(id),
  };
}

// ---------------------------------------------------------------------------------------------- the rules

/** Pads a vehicle of each class may use across the launch complex, counted from the site files. */
function padsByClass(ctx: ScreenCtx): PadsByClass {
  const count = (vehicle: PadClass): number => Object.values(ctx.deps.defs.sites).reduce((n, site) => n + padsOf(site).filter((p) => padHosts(p.class, vehicle)).length, 0);
  return Object.fromEntries(PAD_CLASSES.map((c) => [c, count(c)])) as PadsByClass;
}

/**
 * Under fingers a text is read where it was opened: right below the row that was pressed, and a second press shuts it. What is
 * given back opens and shuts it, and says which; null on the desk, whose texts stand beside the list.
 */
function readBelow(reading: HTMLElement): ((row: HTMLElement) => boolean) | null {
  if (!byHand()) return null;
  reading.className = 'sh-below';
  return (row) => {
    const shut = row.nextElementSibling === reading;
    for (const r of Array.from(row.parentElement?.children ?? [])) r.classList.remove('is-selected');
    if (shut) reading.remove();
    else {
      // (A text that stood above this row took its room with it: the row stays under the finger.)
      const scroll = row.closest('.sh-scroll');
      const at = row.getBoundingClientRect().top;
      row.after(reading);
      if (scroll) scroll.scrollTop += row.getBoundingClientRect().top - at;
    }
    return !shut;
  };
}

export function universeScreen(ctx: ScreenCtx): ScreenView {
  const { deps } = ctx;
  const rules = ctx.session.stores.rules.get();
  const view = rulesView(rules, deps.format, (ms) => new Date(ms).toISOString().slice(0, 10), padsByClass(ctx));
  const heads = el('div', 'sh-readouts sh-two');
  heads.dataset['testid'] = 'rule-headlines';
  for (const h of view.headlines) {
    const r = readout(h.label, h.value, h.caption, true).root;
    r.dataset['field'] = h.field;
    heads.append(r);
  }
  if (!ctx.sel.topic || !view.sections.some((s) => s.id === ctx.sel.topic)) ctx.sel.topic = view.sections[0]!.id;
  const list = el('div', 'sh-list');
  const rows = new Map<string, HTMLElement>();
  for (const s of view.sections) {
    const r = row(`rule-${s.id}`, 'sh-none', s.title, s.summary, null, null, () => show(s.id));
    rows.set(s.id, r.row);
    list.append(r.row);
  }
  const reading = el('div', 'sh-reading');
  reading.dataset['scrim'] = '';
  reading.dataset['testid'] = 'rules';
  const opened = readBelow(reading);
  const show = (id: string): void => {
    ctx.sel.topic = id;
    if (opened && !opened(rows.get(id)!)) return;
    for (const [sid, r] of rows) r.classList.toggle('is-selected', sid === id);
    const s = view.sections.find((x) => x.id === id);
    if (!s) return;
    const lines = s.lines.map((l) => {
      const p = el('p', '', l.text);
      if (l.field) p.dataset['field'] = l.field;
      return p;
    });
    const report = s.id === 'shared' ? deps.capacityReport() : null;
    reading.dataset['section'] = s.id;
    const text = [...lines, ...(report ? [el('h3', '', 'Capacity, as measured'), el('p', '', report)] : [])];
    reading.replaceChildren(...(opened ? text : [el('h2', '', s.title), scrollBox(`rules-${s.id}`, ...text)]));
  };
  if (!opened) show(ctx.sel.topic);
  // (The page that leads to a flight has no list of universes, where a desk's leads to this one.)
  const now = byHand() && ctx.state.main === 'hub' ? el('div', 'sh-list', row('universe-now', 'sh-none', 'The universe now', 'Who is online, what flies, what is kept', null, null, () => ctx.send({ type: 'overlay', overlay: 'lobby' })).row) : null;
  const main = el('div', 'sh-rail-body', titles('How this universe works', `${view.heading} · ${view.effective}`), scrollBox('rule-topics', now, heads, list));
  return {
    main,
    stage: opened ? undefined : el('div', '', reading),
    chrome: 'frame',
    bar: ctx.state.main === 'hub' ? 'tabs' : 'none',
    prompts: () => [{ action: 'menu:activate', text: 'Read' }, { action: 'menu:back', text: 'Back' }],
    focus: `rule-${ctx.sel.topic}`,
    hero: () => ({ subject: ctx.state.main === 'hub' ? 'earth' : 'flight' }),
    key: () => `${rules.id}|${rules.version}`,
    onFocus: (id, picked) => {
      if (!opened && picked && id.startsWith('rule-') && id.slice(5) !== ctx.sel.topic) show(id.slice(5));
    },
  };
}

// ---------------------------------------------------------------------------------------------- credits, controls

interface CreditEntry {
  id: string;
  category?: string;
  title: string;
  author: string;
  licence: string;
  attribution: string;
}

/** The entries of the credits section (`visuals/credits`), in file order. */
export function creditEntries(sections: Readonly<Record<string, unknown>>): CreditEntry[] {
  const section = sections[CREDITS_SECTION] as { entries?: CreditEntry[] } | undefined;
  return section?.entries ?? [];
}

export function creditsScreen(ctx: ScreenCtx): ScreenView {
  const entries = creditEntries(ctx.deps.defs.sections);
  const groups = new Map<string, CreditEntry[]>();
  for (const c of entries) {
    const g = c.category ?? 'Other';
    groups.set(g, [...(groups.get(g) ?? []), c]);
  }
  const reading = el('div', 'sh-reading');
  reading.dataset['scrim'] = '';
  reading.dataset['testid'] = 'credits';
  const opened = readBelow(reading);
  const heads = new Map<string, HTMLElement>();
  const nodes: HTMLElement[] = [];
  const parts = new Map<string, HTMLElement[]>();
  for (const [g, list] of groups) {
    const h = el('h3', '', cap(g));
    heads.set(g, h);
    nodes.push(h);
    const from = nodes.length;
    for (const c of list) {
      // Every source's title, its attribution and its licence line, as the file states them.
      const e = el('div', 'sh-credit', el('b', '', c.title), el('span', '', c.attribution), el('i', '', c.licence));
      e.dataset['credit'] = c.id;
      nodes.push(e);
    }
    parts.set(g, nodes.slice(from));
  }
  if (!opened) reading.append(el('h2', '', 'Made with'), scrollBox('credits', ...nodes));
  const list = el('div', 'sh-list');
  for (const [g, items] of groups) {
    const r = row(`credit-${g}`, 'sh-none', cap(g), `${ctx.deps.format.number(items.length)} ${items.length === 1 ? 'source' : 'sources'}`, null, null, () => {
      if (!opened) heads.get(g)?.scrollIntoView({ block: 'start' });
      else if (opened(r.row)) reading.replaceChildren(...parts.get(g)!);
    });
    list.append(r.row);
  }
  const main = el('div', 'sh-rail-body', titles('Credits', 'The data, sound and type this game is made with'), scrollBox('credit-groups', list));
  return {
    main,
    stage: opened ? undefined : el('div', '', reading),
    chrome: 'frame',
    bar: 'tabs',
    prompts: () => [{ action: 'menu:activate', text: 'Go to' }, { action: 'menu:back', text: 'Back' }],
    // (Under fingers the credits are a page of the settings, not a tab.)
    actions: opened ? { 'menu:back': () => (ctx.send({ type: 'tab', tab: 'settings' }), true) } : undefined,
    focus: groups.size > 0 ? `credit-${[...groups.keys()][0]}` : undefined,
    hero: () => ({ subject: 'earth' }),
    onFocus: (id, picked) => {
      if (!opened && picked && id.startsWith('credit-')) heads.get(id.slice(7))?.scrollIntoView({ block: 'start' });
    },
  };
}

/** What each menu action does, in words (the prompt bar names the meaning a screen gives the screen-specific ones). */
const MENU_ACTION_WORDS: Record<string, string> = {
  'menu:up': 'Move up',
  'menu:down': 'Move down',
  'menu:left': 'Move left',
  'menu:right': 'Move right',
  'menu:activate': 'Select',
  'menu:back': 'Back',
  'menu:prevTab': 'Previous tab',
  'menu:nextTab': 'Next tab',
  'menu:secondary': 'The second action of a screen (the bottom bar names it)',
  'menu:edit': 'Rename a ship · leave the launch queue',
  'menu:remove': 'Abandon a ship',
  'menu:stages': 'Hangar: take the stages apart',
  'menu:rotateLeft': 'Hangar: turn the craft left',
  'menu:rotateRight': 'Hangar: turn the craft right',
  'menu:zoomIn': 'Hangar: closer',
  'menu:zoomOut': 'Hangar: further away',
};

export function controlsScreen(ctx: ScreenCtx): ScreenView {
  const { keys } = ctx.deps;
  const reading = el('div', 'sh-reading');
  reading.dataset['scrim'] = '';
  reading.dataset['testid'] = 'controls';
  const nodes: HTMLElement[] = [];
  const table = (rows: { keys: readonly string[]; text: string }[]): HTMLElement => {
    const t = el('div', 'sh-keys');
    for (const r of rows) t.append(el('span', '', ...r.keys.map((k) => keyCap(k))), el('span', '', r.text));
    return t;
  };
  const byGroup = new Map<string, { keys: readonly string[]; text: string }[]>();
  for (const e of keys.flightHelp) byGroup.set(e.group, [...(byGroup.get(e.group) ?? []), { keys: e.keys, text: e.text }]);
  for (const [g, rows] of byGroup) nodes.push(el('h3', '', g), table(rows));
  const menuRows: { keys: readonly string[]; text: string }[] = [];
  const seen = new Set<string>();
  for (const k of keys.menu) {
    if (seen.has(k.action)) continue;
    seen.add(k.action);
    menuRows.push({ keys: keys.menu.filter((x) => x.action === k.action).map((x) => keys.label(x.code)), text: MENU_ACTION_WORDS[k.action] ?? k.action });
  }
  nodes.push(el('h3', '', 'Menu'), table(menuRows));
  reading.append(el('h2', '', 'Keys'), scrollBox('controls', ...nodes));
  const back = button('controls-back', 'Back', () => ctx.send({ type: 'back' }), keys.label('Escape'));
  if (byHand()) {
    // (There is no picture beside the page to write them over.)
    return { main: el('div', 'sh-rail-body', titles('Controls', 'Of a keyboard beside the glass'), scrollBox('controls', ...nodes)), chrome: 'frame', bar: ctx.state.main === 'hub' ? 'tabs' : 'none', prompts: () => [{ action: 'menu:back', text: 'Back' }], hero: () => ({ subject: ctx.state.main === 'hub' ? 'earth' : 'flight' }) };
  }
  const main = el('div', 'sh-rail-body', titles('Controls', 'Every key works without fullscreen. None needs Ctrl, Alt or the Windows key.'), scrollBox('controls-side', el('div', 'sh-btns', back)));
  return { main, stage: el('div', '', reading), chrome: 'frame', bar: ctx.state.main === 'hub' ? 'tabs' : 'none', prompts: () => [{ action: 'menu:down', text: 'Scroll' }, { action: 'menu:back', text: 'Back' }], hero: () => ({ subject: ctx.state.main === 'hub' ? 'earth' : 'flight' }) };
}
