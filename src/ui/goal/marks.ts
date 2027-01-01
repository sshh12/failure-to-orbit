/** Where the nose belongs, as a bracket on the HUD's ball, and where the lever does, as a mark at the throttle's tape. */
import { AttrSlot, classFlag, el, hiddenFlag } from '../hud/dom';
import { HUD_BALL_LIP, HUD_BALL_RADIUS_FRACTION } from '../navball/navballMath';
import type { MarksView } from './view';

export interface GuideMarks {
  show(view: MarksView | null): void;
}

/** From the middle of the ball's box to a direction one unit aside, %; and how far out the bracket still is on the ball. */
const REACH = (50 * HUD_BALL_RADIUS_FRACTION) / HUD_BALL_LIP;
const RIM = 0.86;
/** Within this of the middle the nose is where it belongs. */
const THERE = 0.03;

export function createGuideMarks(hud: ParentNode): GuideMarks {
  const nose = el('div', 'gmark', [], { 'data-testid': 'guide-nose' });
  const lever = el('div', 'glever', [], { 'data-testid': 'guide-lever' });
  hud.querySelector('.ball')?.append(nose);
  hud.querySelector('.gauge.thr .tube')?.append(lever);
  const noseShow = hiddenFlag(nose);
  const leverShow = hiddenFlag(lever);
  const far = classFlag(nose, 'far');
  const there = classFlag(nose, 'there');
  const noseAt = new AttrSlot(nose, 'style');
  const leverAt = new AttrSlot(lever, 'style');
  noseShow.set(false);
  leverShow.set(false);
  return {
    show(v) {
      noseShow.set(v?.nose != null);
      leverShow.set(v?.lever != null);
      if (v?.nose) {
        const { x, y, z } = v.nose;
        const across = Math.hypot(x, z);
        const out = y < 0 || across > RIM;
        // (What lies behind stands at the rim, on the side the nose is to turn to.)
        const k = out ? RIM / Math.max(across, 1e-6) : 1;
        far.set(out);
        there.set(!out && across < THERE);
        noseAt.set(`left:${(50 + x * k * REACH).toFixed(1)}%;top:${(50 - z * k * REACH).toFixed(1)}%`);
      }
      if (v?.lever != null) leverAt.set(`bottom:${(Math.max(0, Math.min(1, v.lever)) * 100).toFixed(0)}%`);
    },
  };
}
