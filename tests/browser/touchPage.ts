/** The glass of any scheme on an empty page, for the seats no flight of the game has yet, and the cards of a flight for what is hard to come by in one. */
import { calledIn, cardForThumbs, dockingForThumbs, useWord, type Called } from '@/app/thumbWords';
import { definitionsAhead } from '@/app/defsAhead';
import { profileOf } from '@/core/defs/controls';
import { loadDefs } from '@/core/defs/loader';
import { CONDITIONS } from '@/input/hands';
import { glassOf, joinScheme } from '@/input/schemes';
import { createDockingCard, createGlass, createGuideCard, createHolding, type DockingCardView, type GuideCardView } from '@/ui';
import { DOCKING_CSS } from '@/ui/hud/docking';
import { FRIENDS_CSS } from '@/ui/hud/friendsStyles';
import { HUD_CSS } from '@/ui/hud/hudStyles';
import { createPhoneHud } from '@/ui/hud/layouts/phone';
import { PHONE_CSS } from '@/ui/hud/layouts/phoneStyles';

/** Draws what a person with this profile has under their thumbs in a mode, on the whole page. */
export async function mount(id: string, mode: string): Promise<void> {
  await glassOn(id, mode, true);
}

async function glassOn(id: string, mode: string, bare: boolean): Promise<{ host: HTMLElement; holding: ReturnType<typeof createHolding>; called: Called; glass: ReturnType<typeof createGlass>; items: ReturnType<typeof glassOf> }> {
  const defs = await loadDefs(definitionsAhead('/defs'));
  const scheme = joinScheme(defs.schemes![profileOf(defs, id).scheme]!, defs.schemes!['common']!);
  document.body.replaceChildren();
  const host = document.body.appendChild(document.createElement('div'));
  host.style.cssText = 'position:fixed;inset:0;background:linear-gradient(#27415e,#8a7a5c)';
  const holding = createHolding(host);
  holding.look();
  const glass = createGlass();
  host.append(glass.root);
  const items = glassOf(scheme.modes.find((m) => m.id === mode)!, new Set(CONDITIONS));
  glass.lay(items, holding.now!.screen, null);
  glass.setVisible(true);
  glass.setBare(bare);
  glass.draw({ grips: [], pushes: {}, levers: {}, on: new Set(), lead: null, way: 0, aim: null, holding: null, ring: null });
  return { host, holding, called: calledIn(scheme), glass, items };
}

const guide = (title: string, text: string, key: GuideCardView['key']): GuideCardView => ({ tone: 'do', heading: 'Launch', stages: ['1', '2', '3', '4', '5'], stage: 1, title, text, key, progress: null, goals: [] });
const rows: NonNullable<DockingCardView['scope']>['rows'] = [['Distance', '4.20 m'], ['Backing off', '0.12 m/s'], ['To the side', '0.62 m'], ['Angle', '1.2°'], ['Roll', '0.4°']].map(([label, value]) => ({ label: label!, value: value!, tone: 'caution' as const }));
const ALONGSIDE = { title: "Docking with Ada's Kestrel", tone: 'warn', scope: { x: 1.5, y: 0.8, ok: false, rows }, action: { label: 'Stop docking', title: '' } } as const;

/** What a card has to say, short and long. */
const CARDS = {
  guide: (called) => cardForThumbs(guide('Open the throttle', 'Full power. The engines light when you fire the first stage.', { verb: 'Press', caps: ['Thr ↑'] }), called),
  'guide-long': (called) => cardForThumbs(guide('Slow the fall: point backwards', 'Orbit is out of reach, and from here the fall would be too hard for the crew. The engines can slow the ship first.', { verb: 'Press', caps: ['Hold › Retro'] }), called),
  'guide-mode': (called) => cardForThumbs(guide('Open the throttle', '', { verb: 'Press', caps: ['Thr ↑'] }), called, () => 'Slide'),
  dock: (called) => dockingForThumbs({ ...ALONGSIDE, text: 'Stop here and slide toward the dot with Slide ← Slide → Slide ↑ Slide ↓.' }, called),
  'dock-mode': (called) => dockingForThumbs({ ...ALONGSIDE, text: 'Stop here and slide toward the dot with Slide ← Slide → Slide ↑ Slide ↓.' }, called, 'Slide'),
  'dock-offer': (called) => dockingForThumbs({ title: 'Ada is near', text: '142 m from port to port.', tone: 'do', scope: null, action: { label: 'Dock', title: '' } }, called),
} satisfies Record<string, (called: Called) => GuideCardView | DockingCardView>;
export type CardName = keyof typeof CARDS;

/** Draws one card of a rocket's flight in the hands with the controls about it; tells the parts of it that cannot all be seen, and the size its text has. */
export async function mountCard(name: CardName): Promise<{ hidden: string[]; text: number; twice: string[] }> {
  const { host, holding, called, glass, items } = await glassOn('rocket', name.startsWith('dock') ? 'slide' : 'turn', false);
  const style = document.createElement('style');
  style.textContent = HUD_CSS + FRIENDS_CSS + DOCKING_CSS + PHONE_CSS;
  document.head.append(style);
  const part = (cls: string): HTMLElement => Object.assign(document.createElement('div'), { className: cls });
  const hud = part('hud');
  host.append(hud);
  const [ball, centre] = [part('ball'), part('tc')];
  hud.append(ball, centre);
  const phone = createPhoneHud(hud, { ball, centre, feed: null, columns: [] }, () => undefined);
  hud.append(phone.root);
  const card = createGuideCard({ guideKey: 'F1', autopilotKey: 'F4', onDismiss: () => undefined, onAutopilot: () => undefined });
  const docking = createDockingCard({ key: '=', onAction: () => undefined });
  phone.card(card.root);
  card.root.prepend(docking.root);
  phone.arrange(holding.now!.screen, holding.now!.text);
  const view = CARDS[name](called);
  const act = 'action' in view && view.action ? useWord(view.action.label) : null;
  if (act !== null) glass.lay(items.map((c) => (c.act === 'use' ? { ...c, label: act } : c)), holding.now!.screen, null);
  if ('stages' in view) {
    docking.show(null);
    card.show(view);
  } else docking.show(view);
  await document.fonts.ready;
  phone.read({ s: { activeVesselId: null, vessels: [], warp: { index: 0 }, staging: { stages: [], nextStage: 0 }, readouts: {} }, viewer: null } as never);
  const box = (name.startsWith('dock') ? docking.root : card.root.querySelector('[data-testid="guide"]'))!.parentElement!.parentElement!.getBoundingClientRect();
  const seen = [...hud.querySelectorAll<HTMLElement>('.gtitle, .gtext, .gkeys, .dk-scope svg, .dk-rows, .dk-do')].filter((e) => e.getClientRects().length > 0);
  const hidden = seen.filter((e) => ((r) => r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5)(e.getBoundingClientRect())).map((e) => `.${e.className.toString() || 'dot'}: ${Math.round(e.getBoundingClientRect().bottom - box.bottom)} below`);
  const words = [...host.querySelectorAll<HTMLElement>('button, [data-slot]')].filter((e) => e.getClientRects().length > 0).map((e) => e.innerText.trim());
  const twice = act === null ? [] : words.filter((w) => w === act || w === (view as DockingCardView).action!.label).slice(1);
  return { hidden, twice, text: Number(hud.querySelector<HTMLElement>('.ph-cards')!.style.getPropertyValue('--text')) };
}
