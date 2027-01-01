/**
 * The app shell's own line over the scene, for the states the HUD does not know about: the game is paused (P), the
 * link to the shared universe is not up, and the scripted test pilot is flying (with its phase). Drawn in the HUD's type and colours
 * (src/core/ui/theme.ts), centred, under the HUD's altitude plate and its toasts (the top centre column of the
 * HUD ends about 17 interface units down); hidden when neither applies or the HUD is hidden. The pilot's part
 * can be switched off for clean footage (`?pilotlabel=0`); PAUSED and the link always show.
 */
import { UI_COLORS, UI_FONT_FAMILY } from '@/core/ui/theme';

export interface StatusLine {
  update(state: { paused: boolean; pilotPhase: string | null; hudVisible: boolean; /** What the pilot is told of the link (linkNotice.ts); null: it is up. */ link: string | null }): void;
  /** How far down it stands, CSS px; null: in its own place. */
  at(top: number | null): void;
  readonly element: HTMLElement;
}

const TOP = 'calc(min(1vh, 0.5625vw) * 24)';

export function createStatusLine(container: HTMLElement, options: { pilotLabel?: boolean } = {}): StatusLine {
  const showPilot = options.pilotLabel ?? true;
  const el = document.createElement('div');
  el.setAttribute('data-app-status', '');
  el.setAttribute('role', 'status');
  Object.assign(el.style, {
    position: 'absolute',
    left: '50%',
    top: TOP,
    transform: 'translateX(-50%)',
    display: 'none',
    gap: 'calc(min(1vh, 0.5625vw) * 1.2)',
    alignItems: 'center',
    padding: 'calc(min(1vh, 0.5625vw) * 0.7) calc(min(1vh, 0.5625vw) * 1.6)',
    background: UI_COLORS.panelStrong,
    border: `1px solid ${UI_COLORS.line}`,
    borderRadius: 'calc(min(1vh, 0.5625vw) * 0.6)',
    fontFamily: UI_FONT_FAMILY,
    fontSize: 'max(13px, calc(min(1vh, 0.5625vw) * 1.85))',
    letterSpacing: '0.08em',
    color: UI_COLORS.text,
    pointerEvents: 'none',
    whiteSpace: 'nowrap',
    zIndex: '5',
  } satisfies Partial<CSSStyleDeclaration>);
  el.hidden = true;
  const paused = document.createElement('span');
  paused.textContent = 'PAUSED';
  paused.style.color = UI_COLORS.caution;
  paused.style.fontWeight = '600';
  const pilot = document.createElement('span');
  pilot.style.color = UI_COLORS.label;
  const link = document.createElement('span');
  link.dataset['testid'] = 'link-notice';
  link.style.color = UI_COLORS.caution;
  link.style.fontWeight = '600';
  el.append(paused, link, pilot);
  container.append(el);

  let last = '';
  let stood: number | null = null;
  return {
    element: el,
    at(top) {
      if (top === stood) return;
      stood = top;
      el.style.top = top === null ? TOP : `${top}px`;
    },
    update({ paused: isPaused, pilotPhase: phase, hudVisible, link: linkWords }) {
      const pilotPhase = showPilot ? phase : null;
      const key = `${isPaused}|${pilotPhase}|${hudVisible}|${linkWords}`;
      if (key === last) return;
      last = key;
      paused.style.display = isPaused ? '' : 'none';
      link.style.display = linkWords !== null ? '' : 'none';
      link.textContent = linkWords ?? '';
      pilot.style.display = pilotPhase !== null ? '' : 'none';
      pilot.textContent = pilotPhase !== null ? `TEST PILOT · ${pilotPhase}` : '';
      el.hidden = linkWords === null && (!hudVisible || (!isPaused && pilotPhase === null));
      el.style.display = el.hidden ? 'none' : 'flex';
    },
  };
}
