/**
 * The docking card at the lower left of the HUD: the offer to dock with a ship that is near, the instrument while the two
 * are lined up, and the ship that is docked with the way out of it. It stands in the guide's place for as long as it has
 * something to say. It draws a view it is given (src/app/docking.ts decides what it says).
 */
import { AttrSlot, el, Flag, hiddenFlag, hudButton, TextSlot, ToneSlot } from './dom';

export interface DockingRow {
  label: string;
  value: string;
  tone: 'good' | 'caution' | '';
}

export interface DockingCardView {
  title: string;
  /** One sentence: what to do now, or who steers. */
  text: string;
  tone: 'do' | 'warn' | 'done';
  /** The instrument: where the other port is from the own port's axis (right, up; 1: the edge of what the latches take), and the numbers. */
  scope: { x: number; y: number; ok: boolean; rows: readonly DockingRow[] } | null;
  /** The one thing the key does now; null: nothing. */
  action: { label: string; title: string } | null;
}

export interface DockingCard {
  readonly root: HTMLElement;
  /** The mark in the middle of the picture: where the own port points. */
  readonly sight: HTMLElement;
  show(view: DockingCardView | null): void;
  showSight(on: boolean): void;
}

/** The scope's half width in units of the latches' reach: it is marked by the inner ring. */
const SCOPE_REACH = 4;
const SVG = 'http://www.w3.org/2000/svg';

function svg(tag: string, attrs: Record<string, string>): SVGElement {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

export function createDockingCard(o: { key: string | null; onAction(): void }): DockingCard {
  const title = new TextSlot('');
  const text = new TextSlot('');
  const label = new TextSlot('');
  const action = hudButton([el('b', '', [label.node]), ...(o.key ? [el('span', 'kbd', [o.key])] : [])], 'dk-do', '', () => o.onAction());
  const actionTitle = new AttrSlot(action, 'title');
  const actionShow = hiddenFlag(action);

  const face = svg('svg', { viewBox: '-50 -50 100 100', 'aria-hidden': 'true' });
  const dot = svg('circle', { r: '4.5', class: 'dk-dot' });
  face.append(svg('circle', { r: '48', class: 'dk-edge' }), svg('circle', { r: String(48 / SCOPE_REACH), class: 'dk-ring' }), svg('path', { d: 'M-48 0H-16M16 0H48M0 -48V-16M0 16V48', class: 'dk-cross' }), dot);
  const dotAt = new AttrSlot(dot, 'transform');
  const dotOk = new Flag((on) => dot.classList.toggle('ok', on));
  const rows = Array.from({ length: 5 }, () => {
    const name = new TextSlot('');
    const value = new TextSlot('');
    const cell = el('b', '', [value.node]);
    return { root: el('div', 'dk-row', [el('span', '', [name.node]), cell]), name, value, tone: new ToneSlot(cell) };
  });
  const scope = el('div', 'dk-scope', [face as unknown as Node, el('div', 'dk-rows', rows.map((r) => r.root))]);
  const scopeShow = hiddenFlag(scope);

  const root = el('div', 'panel gcard dock', [el('div', 'gtitle', [title.node]), scope, el('div', 'gtext', [text.node]), action], { 'data-testid': 'docking' });
  const tone = new AttrSlot(root, 'data-tone');
  const shown = hiddenFlag(root);
  shown.set(false);
  const sight = el('div', 'dk-sight');
  const sightShow = hiddenFlag(sight);
  sightShow.set(false);

  return {
    root,
    sight,
    show(v) {
      shown.set(v !== null);
      if (!v) return;
      title.set(v.title);
      text.set(v.text);
      tone.set(v.tone);
      actionShow.set(v.action !== null);
      if (v.action) {
        label.set(v.action.label);
        actionTitle.set(v.action.title);
      }
      scopeShow.set(v.scope !== null);
      if (!v.scope) return;
      // (A port outside the scope stands at its edge, in its direction.)
      const { x, y, ok } = v.scope;
      const k = (48 / SCOPE_REACH) * Math.min(1, SCOPE_REACH / Math.max(1e-6, Math.hypot(x, y)));
      dotAt.set(`translate(${(x * k).toFixed(1)} ${(-y * k).toFixed(1)})`);
      dotOk.set(ok);
      rows.forEach((r, i) => {
        const row = v.scope!.rows[i];
        r.name.set(row?.label ?? '');
        r.value.set(row?.value ?? '');
        r.tone.set(row?.tone ?? '');
      });
    },
    showSight: (on) => sightShow.set(on),
  };
}

export const DOCKING_CSS = `
/* ------------------------------------------------------------- docking */
.hud .guide:has(> .dock:not([hidden])) > .gcard:not(.dock) { display: none; }
/* (The numbers of the approach stand on the card, beside what to do about them.) */
.hud:has(.dock:not([hidden]) .dk-scope:not([hidden])) .fr-trows, .hud:has(.dock:not([hidden]) .dk-scope:not([hidden])) .fr-ports { display: none; }
.hud .dk-scope { display: flex; align-items: center; gap: calc(var(--u) * 1.2); margin: calc(var(--u) * 0.7) 0; }
.hud .dk-scope svg { flex: none; width: calc(var(--u) * 13); height: calc(var(--u) * 13); }
.hud .dk-edge, .hud .dk-ring, .hud .dk-cross { fill: none; stroke: var(--label); stroke-width: 1; opacity: 0.7; }
.hud .dk-ring { stroke: var(--good); opacity: 0.9; }
.hud .dk-dot { fill: var(--caution); }
.hud .dk-dot.ok { fill: var(--good); }
.hud .dk-rows { flex: 1; }
.hud .dk-row { display: flex; justify-content: space-between; line-height: 1.5; font-variant-numeric: tabular-nums; }
.hud .dk-row > span { color: var(--label); }
.hud .dk-do { margin-top: calc(var(--u) * 0.7); }
.hud .dk-do .kbd { margin-left: 0.6em; }
.hud .dk-sight { position: absolute; left: 50%; top: 50%; width: calc(var(--u) * 7); height: calc(var(--u) * 7); transform: translate(-50%, -50%); border: 1px solid var(--accent); border-radius: 50%; opacity: 0.75; pointer-events: none; }
.hud .dk-sight::before, .hud .dk-sight::after { content: ''; position: absolute; background: var(--accent); }
.hud .dk-sight::before { left: 50%; top: 35%; bottom: 35%; width: 1px; }
.hud .dk-sight::after { top: 50%; left: 35%; right: 35%; height: 1px; }
`;
