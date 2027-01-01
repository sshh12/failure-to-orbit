/**
 * The HUD's parts about other pilots: the time chip and the pilot list behind it (top right), the prompt card (top
 * centre), the target's read-outs (left column), what others say and do (beside the altimeter), the quick phrases, and
 * the nameplates over the scene. They draw views they are given (src/app/friends.ts decides what they say).
 */
import { HURRY, noSecondAnswer } from '../touch/second';
import { AttrSlot, el, hiddenFlag, hudButton, INTERACTIVE_ATTR, TextSlot, type Flag } from './dom';

export interface TimeChipView {
  live: boolean;
  label: string;
  /** The ship stands ahead of the live clock: the way back to it is offered. */
  home: boolean;
}

export interface PilotRowView {
  id: string;
  callsign: string;
  /** "now", "12 min ahead"; empty for somebody in the menu. */
  when: string;
  tone: 'now' | 'ahead' | 'behind' | 'none';
  what: string;
  /** They fly something that could be aimed at; `targeted`: it is. */
  flies: boolean;
  targeted: boolean;
  /** The one action that brings the two together; null while they share a time. */
  meet: 'join' | 'invite' | null;
  /** They were invited and have not answered yet. */
  invited: boolean;
}

export interface PromptView {
  id: string;
  text: string;
  yes: string;
}

export interface PhrasesView {
  to: string;
  items: readonly { key: string; text: string }[];
}

export interface FeedLineView {
  id: string;
  /** Who says it (a quick phrase); null for news. */
  who: string | null;
  text: string;
}

export interface TargetView {
  name: string;
  rows: readonly { label: string; value: string; tone?: 'good' | 'caution' }[];
  /** The step between aiming at the ship and lining up with its port; null while neither has one near. */
  ports: { label: string; title: string } | null;
}

export interface FriendsView {
  time: TimeChipView | null;
  /** How many others are online; null where there is nobody to be online (Practice). */
  online: number | null;
  /** The open pilot list. */
  list: { rows: readonly PilotRowView[]; empty: string; link: string | null } | null;
  prompt: PromptView | null;
  phrases: PhrasesView | null;
  feed: readonly FeedLineView[];
  target: TargetView | null;
}

export interface PlateView {
  id: string;
  /** Where the ship is on the screen and where the plate's top left corner stands, CSS px. */
  at: { x: number; y: number };
  x: number;
  y: number;
  /** A small mark at the ship, where it is too far away to be seen. */
  mark: boolean;
  name: string;
  detail: string;
  tone: 'pilot' | 'parked' | 'target';
}

export interface EdgeArrowView {
  x: number;
  y: number;
  /** Direction to the target on the screen, degrees clockwise from the right. */
  angleDeg: number;
  name: string;
  detail: string;
}

export interface PlatesView {
  plates: readonly PlateView[];
  arrow: EdgeArrowView | null;
}

export interface FriendsHudOptions {
  /** Key labels; null = no key. */
  keys: { list: string | null; accept: string | null; address: string | null };
  /** The rules of time, as the chip explains them. */
  timeRules: readonly string[];
  onList(open: boolean): void;
  onTarget(id: string): void;
  onMeet(id: string): void;
  onHome(): void;
  onInviteLink(): void;
  onCrews(): void;
  onAnswer(id: string, accept: boolean): void;
  onPhrase(index: number): void;
  onPhraseTo(): void;
  onClearTarget(): void;
  onPorts(): void;
}

export interface FriendsHud {
  /** Where each part belongs in the HUD: the top right pills, the top centre column, the left column, the root. */
  readonly right: readonly HTMLElement[];
  readonly centre: HTMLElement;
  readonly left: HTMLElement;
  readonly over: readonly HTMLElement[];
  /** Under every panel of the HUD. */
  readonly plates: HTMLElement;
  show(view: FriendsView): void;
  showPlates(view: PlatesView | null): void;
}

const cap = (label: string | null): HTMLElement[] => (label === null ? [] : [el('span', 'kbd', [label])]);

/** The click of a finger comes a moment after it has lifted, ms. */
const CLICK_AFTER = 150;

/** Rebuilds `node` when what it says changes, but not a button of it under a finger: one that is replaced while it is pressed hears no click. */
class Drawn<T> {
  private was = '';
  private readonly down = new Set<number>();
  private until = -Infinity;
  constructor(
    private readonly node: HTMLElement,
    private readonly draw: (v: T) => HTMLElement[],
  ) {
    node.addEventListener('pointerdown', ({ target, pointerId }) => {
      if (!(target as Element).closest('button')) return;
      // (It may lift elsewhere, and another finger before it.)
      const lifts = ['pointerup', 'pointercancel'] as const;
      const over = (e: PointerEvent): void => {
        if (e.pointerId !== pointerId) return;
        for (const type of lifts) window.removeEventListener(type, over);
        this.down.delete(pointerId);
        this.until = performance.now() + CLICK_AFTER;
      };
      this.down.add(pointerId);
      for (const type of lifts) window.addEventListener(type, over);
    });
    node.addEventListener('click', () => (this.until = -Infinity));
  }
  set(v: T): void {
    if (this.down.size > 0 || performance.now() < this.until) return;
    const key = JSON.stringify(v);
    if (key === this.was) return;
    this.was = key;
    this.node.replaceChildren(...this.draw(v));
  }
}

const MEET: Record<'join' | 'invite', { label: string; title: (callsign: string) => string }> = {
  join: { label: 'Join', title: (c) => `Jump ahead to ${c}'s time` },
  invite: { label: 'Invite', title: (c) => `Ask ${c} to jump ahead to your time` },
};

export function createFriendsHud(o: FriendsHudOptions): FriendsHud {
  // ---------------------------------------------------------------------------------------- time and pilots
  const timeLabel = new TextSlot('');
  let explained = false;
  const chip = hudButton([el('i', 'fr-dot'), el('b', '', [timeLabel.node])], 'pill fr-chip', '', () => {
    explained = !explained;
    pinned.set(String(explained));
  });
  chip.removeAttribute('title');
  chip.dataset['testid'] = 'time-chip';
  const why = el('div', 'panel fr-why', [el('b', '', ['How time works here']), el('ol', '', o.timeRules.map((t) => el('li', '', [t])))], { role: 'tooltip' });
  const chipBox = el('div', 'fr-time', [chip, why]);
  const pinned = new AttrSlot(chipBox, 'data-open');
  const live = new AttrSlot(chipBox, 'data-live');
  const chipShow = hiddenFlag(chipBox);
  const home = hudButton([el('b', '', ['Back to live'])], 'pill fr-home', 'Take your ship back to the live clock, from the ground or from a stable orbit', () => o.onHome());
  home.dataset['testid'] = 'go-home';
  const homeShow = hiddenFlag(home);

  const online = new TextSlot('');
  let listOpen = false;
  const pilotsButton = hudButton(['Pilots', el('b', '', [online.node]), ...cap(o.keys.list)], 'pill fr-online', 'Who is online', () => o.onList(!listOpen));
  pilotsButton.dataset['testid'] = 'pilots-button';
  const pilotsShow = hiddenFlag(pilotsButton);

  // --------------------------------------------------------------------------------------------- the list
  const rows = el('div', 'fr-rows');
  const drawnRows = new Drawn<{ rows: readonly PilotRowView[]; empty: string }>(rows, (v) =>
    v.rows.length === 0
      ? [el('p', 'fr-note', [v.empty])]
      : v.rows.map((r) => {
          const target = hudButton([r.targeted ? 'Targeted' : 'Target'], `fr-target${r.targeted ? ' on' : ''}`, r.targeted ? `${r.callsign}'s ship is your target` : `Aim at ${r.callsign}'s ship`, () => o.onTarget(r.id));
          const buttons = [
            ...(r.flies ? [target] : []),
            ...(r.meet ? [hudButton([r.invited ? 'Invited' : MEET[r.meet].label], `fr-meet ${r.meet}`, MEET[r.meet].title(r.callsign), () => o.onMeet(r.id))] : []),
          ];
          // (The lines change places, and say the same.)
          for (const b of buttons) b.dataset['act'] = r.id;
          const row = el('div', 'fr-row', [
            el('div', 'fr-who', [el('b', '', [r.callsign]), el('span', `fr-when ${r.tone}`, [r.when])]),
            el('div', 'fr-what', [r.what]),
            el('div', 'fr-acts', buttons),
          ]);
          row.dataset['pilot'] = r.callsign;
          return row;
        }),
  );
  const link = el('input', 'fr-link', [], { readonly: '', 'aria-label': 'The link for your friends', [INTERACTIVE_ATTR]: '' });
  link.addEventListener('focus', () => link.select());
  // (Typing keys stay in the field: the game's own listen on the window.)
  link.addEventListener('keydown', (e) => e.stopPropagation());
  const linkShow = hiddenFlag(link);
  const invite = hudButton([el('b', '', ['Invite friends'])], 'fr-invite', 'Copy a link: whoever opens it launches next to you', () => o.onInviteLink());
  invite.dataset['testid'] = 'invite-friends';
  const crews = hudButton([el('b', '', ['Crews'])], 'fr-invite', 'Who you share ships with', () => o.onCrews());
  crews.dataset['testid'] = 'crews';
  const close = hudButton(['Close', ...cap(o.keys.list)], 'gclose', 'Close the list', () => o.onList(false));
  const list = el('div', 'panel fr-list', [el('div', 'ghead', [el('span', 'gname', ['Pilots online']), close]), rows, el('div', 'fr-foot', [invite, crews, link])], { [INTERACTIVE_ATTR]: '' });
  list.dataset['testid'] = 'pilot-list';
  const listShow = hiddenFlag(list);

  // ------------------------------------------------------------------------------------------ the prompt
  const promptText = new TextSlot('');
  const yes = new TextSlot('');
  let promptId = '';
  /** The question that a finger came down on. */
  let promptUnder: string | null = null;
  const meant = noSecondAnswer();
  const answer = (yes: boolean): void => {
    const under = promptUnder;
    promptUnder = null;
    if ((under ?? promptId) === promptId && meant(promptId)) o.onAnswer(promptId, yes);
  };
  const accept = hudButton([el('b', '', [yes.node]), ...cap(o.keys.accept)], 'fr-yes', '', () => answer(true));
  accept.removeAttribute('title');
  const answers = el('div', 'fr-acts', [accept, hudButton(['Not now'], 'fr-no', 'Decline', () => answer(false))]);
  const prompt = el('div', 'panel fr-prompt', [el('div', 'fr-ask', [promptText.node]), answers], { role: 'alertdialog' });
  prompt.addEventListener('pointerdown', () => (promptUnder = promptId));
  prompt.dataset['testid'] = 'prompt';
  const promptShow = hiddenFlag(prompt);

  // ---------------------------------------------------------------------------------------- the phrases
  const phraseTo = new TextSlot('');
  const phraseItems = el('div', 'fr-phrases');
  const drawnPhrases = new Drawn<PhrasesView['items']>(phraseItems, (items) => items.map((p, i) => hudButton([el('span', 'kbd', [p.key]), p.text], 'fr-phrase', '', () => o.onPhrase(i))));
  const phrases = el('div', 'panel fr-say', [el('div', 'ghead', [el('span', 'gname', ['Say to']), hudButton([el('b', '', [phraseTo.node]), ...cap(o.keys.address)], 'fr-to', 'Say it to somebody else', () => o.onPhraseTo())]), phraseItems]);
  phrases.dataset['testid'] = 'phrases';
  const phrasesShow = hiddenFlag(phrases);

  // ------------------------------------------------------------------------------------------- the feed
  const lines = el('div', 'fr-lines', [], { role: 'log', 'aria-live': 'polite' });
  const drawnFeed = new Drawn<readonly FeedLineView[]>(lines, (all) =>
    all.map((l) => {
      const line = el('div', `fr-line${l.who !== null ? ' said' : ''}`, l.who !== null ? [el('b', '', [`${l.who}:`]), ` ${l.text}`] : [l.text]);
      line.dataset['line'] = l.id;
      return line;
    }),
  );
  const feed = el('div', 'fr-feed', [lines, phrases]);

  // ----------------------------------------------------------------------------------------- the target
  const targetName = new TextSlot('');
  const targetRows = el('div', 'fr-trows');
  const drawnTarget = new Drawn<TargetView['rows']>(targetRows, (all) => all.map((r) => el('div', 'row', [el('span', 'lbl', [r.label]), el('span', `val${r.tone ? ` t-${r.tone}` : ''}`, [r.value])])));
  const portsLabel = new TextSlot('');
  const ports = hudButton([portsLabel.node], 'fr-ports', '', () => o.onPorts());
  const portsTitle = new AttrSlot(ports, 'title');
  const portsShow = hiddenFlag(ports);
  const target = el('div', 'panel fr-aim', [el('div', 'ptitle', [el('span', '', ['Target']), hudButton(['Clear'], 'gclose', 'Aim at nothing', () => o.onClearTarget())]), el('div', 'fr-tname', [targetName.node]), targetRows, ports]);
  target.dataset['testid'] = 'target-panel';
  const targetShow = hiddenFlag(target);

  // ------------------------------------------------------------------------------------- the nameplates
  const plates = el('div', 'fr-plates', [], { 'data-show': 'external interior', 'aria-hidden': 'true' });
  interface Plate {
    root: HTMLElement;
    mark: HTMLElement;
    markShow: Flag;
    show: Flag;
    tone: AttrSlot;
    name: TextSlot;
    detail: TextSlot;
    place: AttrSlot;
    markPlace: AttrSlot;
  }
  const pool: Plate[] = [];
  const px = (x: number, y: number): string => `transform:translate(${Math.round(x)}px,${Math.round(y)}px)`;
  const plateAt = (i: number): Plate => {
    let p = pool[i];
    if (!p) {
      const name = new TextSlot('');
      const detail = new TextSlot('');
      const mark = el('i', 'fr-mark');
      const root = el('div', 'fr-plate', [el('b', '', [name.node]), el('span', '', [detail.node])]);
      plates.append(mark, root);
      p = { root, mark, markShow: hiddenFlag(mark), show: hiddenFlag(root), tone: new AttrSlot(root, 'data-tone'), name, detail, place: new AttrSlot(root, 'style'), markPlace: new AttrSlot(mark, 'style') };
      pool.push(p);
    }
    return p;
  };
  const arrowHead = el('i', 'fr-arrowhead');
  const arrowName = new TextSlot('');
  const arrowDetail = new TextSlot('');
  const arrowPlate = el('div', 'fr-plate', [el('b', '', [arrowName.node]), el('span', '', [arrowDetail.node])], { 'data-tone': 'target' });
  const arrow = el('div', 'fr-arrow', [arrowHead, arrowPlate]);
  arrow.dataset['testid'] = 'target-arrow';
  const arrowShow = hiddenFlag(arrow);
  const arrowSays = hiddenFlag(arrowPlate);
  const arrowPlace = new AttrSlot(arrow, 'style');
  const arrowTurn = new AttrSlot(arrowHead, 'style');
  plates.append(arrow);
  const platesShow = hiddenFlag(plates);
  platesShow.set(false);

  return {
    right: [home, chipBox, pilotsButton],
    centre: prompt,
    left: target,
    over: [feed, list],
    plates,
    show(v) {
      chipShow.set(v.time !== null);
      homeShow.set(v.time?.home === true);
      if (v.time) {
        timeLabel.set(v.time.label);
        live.set(String(v.time.live));
      }
      pilotsShow.set(v.online !== null);
      online.set(String(v.online ?? ''));
      listOpen = v.list !== null;
      listShow.set(listOpen);
      if (v.list) {
        drawnRows.set({ rows: v.list.rows, empty: v.list.empty });
        linkShow.set(v.list.link !== null);
        if (v.list.link !== null && link.value !== v.list.link) link.value = v.list.link;
      }
      promptShow.set(v.prompt !== null);
      if (v.prompt) {
        // (A second tap at the last one does nothing here: the buttons are seen to come.)
        if (v.prompt.id !== promptId) answers.animate?.([{ opacity: 0.3 }, { opacity: 1 }], HURRY.ms);
        promptId = v.prompt.id;
        promptText.set(v.prompt.text);
        yes.set(v.prompt.yes);
      }
      phrasesShow.set(v.phrases !== null);
      if (v.phrases) {
        phraseTo.set(v.phrases.to);
        drawnPhrases.set(v.phrases.items);
      }
      drawnFeed.set(v.feed);
      targetShow.set(v.target !== null);
      if (v.target) {
        targetName.set(v.target.name);
        drawnTarget.set(v.target.rows);
        portsShow.set(v.target.ports !== null);
        if (v.target.ports) {
          portsLabel.set(v.target.ports.label);
          portsTitle.set(v.target.ports.title);
        }
      }
    },
    showPlates(v) {
      platesShow.set(v !== null);
      if (!v) return;
      v.plates.forEach((p, i) => {
        const slot = plateAt(i);
        slot.show.set(true);
        slot.tone.set(p.tone);
        slot.name.set(p.name);
        slot.detail.set(p.detail);
        slot.place.set(px(p.x, p.y));
        slot.markShow.set(p.mark);
        if (p.mark) slot.markPlace.set(px(p.at.x, p.at.y));
      });
      for (let i = v.plates.length; i < pool.length; i++) {
        pool[i]!.show.set(false);
        pool[i]!.markShow.set(false);
      }
      arrowShow.set(v.arrow !== null);
      if (v.arrow) {
        arrowPlace.set(px(v.arrow.x, v.arrow.y));
        arrowTurn.set(`transform:rotate(${Math.round(v.arrow.angleDeg)}deg)`);
        arrowSays.set(v.arrow.name !== '');
        arrowName.set(v.arrow.name);
        arrowDetail.set(v.arrow.detail);
      }
    },
  };
}
