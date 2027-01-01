/** A report in a player's words: how each scene ran, and what to change. */
import type { PerfReport, RoundReport, SceneReport } from '@/core/perf/report';

/** A picture that stands no longer than this is one of a smooth game, ms: forty a second. */
const SMOOTH_MS = 25;
const PLAYABLE_MS = 35;
/** Of the pace the game holds itself to on a device (`quality.hz`), a picture may be this much late. */
const LATE = 1.25;
const HITCH_SHARE = 0.01;
/** The graphics card or the page's script is what a frame waits for from this share of it on. */
const BOUND = 0.7;
const WARMED = 1.2;

const fps = (ms: number): number => (ms > 0 ? Math.round(1000 / ms) : 0);
/** Pictures a second the game allowed itself; null: as many as the screen asks for. */
const paceOf = (s: SceneReport): number | null => s.quality['hz'] || null;
const smoothMs = (s: SceneReport): number => Math.max(SMOOTH_MS, (LATE * 1000) / (paceOf(s) ?? Infinity));
const isSmooth = (s: SceneReport): boolean => s.frame[1] <= smoothMs(s);
const word = (s: SceneReport): string => (isSmooth(s) ? 'smooth' : s.frame[0] <= Math.max(PLAYABLE_MS, smoothMs(s)) ? 'playable' : 'slow');
const CUT: Record<NonNullable<SceneReport['cut']>, string> = { loading: 'measured while it was still loading', hidden: 'the page was out of sight', lost: 'the graphics card was lost', cancelled: 'not finished', failed: 'could not be shown' };

/** One line a scene: pictures a second, its worst, and a word. */
export function sceneLine(s: SceneReport, name: string): string {
  if (s.frames === 0) return `${name}: ${s.cut === 'loading' ? 'did not load in time' : s.cut ? CUT[s.cut] : 'not measured'}`;
  return `${name}: ${fps(s.frame[0])} pictures a second, ${word(s)}, longest wait ${Math.round(s.frame[3])} ms${s.cut ? ` (${CUT[s.cut]})` : ''}`;
}

export const settingName = (r: Pick<RoundReport, 'renderer' | 'setting'>): string => (r.renderer === 'lite' ? 'Lite graphics' : `Full graphics, ${r.setting}`);

const measured = (r: RoundReport): SceneReport[] => r.scenes.filter((s) => s.frames > 0);
const worst = (r: RoundReport): number => Math.max(0, ...measured(r).map((s) => s.frame[1]));

/** What to change, the most useful first; never empty for a test that measured something. */
export function adviceOf(r: PerfReport): string[] {
  const own = r.rounds.find((x) => x.own);
  const scenes = own ? measured(own) : [];
  if (!own || scenes.length === 0) return ['Nothing could be measured. Close other programs and tabs, and run the test again with the page in front.'];
  const out: string[] = [];
  const slow = scenes.filter((s) => !isSmooth(s));
  const share = (of: (s: SceneReport) => number): number => slow.filter((s) => of(s) > BOUND * s.frame[0]).length / Math.max(1, slow.length);
  if (r.device.software) out.push('The browser draws without your graphics card. Turn on "Use graphics acceleration when available" in the browser\'s settings and start it again.');
  if (slow.length > 0) {
    const better = r.rounds.filter((x) => !x.own && measured(x).length > 0 && worst(x) < 0.85 * worst({ ...own, scenes: own.scenes.filter((s) => x.scenes.some((y) => y.id === s.id)) })).sort((a, b) => worst(a) - worst(b));
    if (better[0]) out.push(`${settingName(better[0])} ran better here than your own setting. Choose it under Settings, Graphics.`);
    else if (share((s) => s.gpu.all?.[0] ?? 0) >= 0.5 && own.renderer !== 'lite') out.push('Your graphics card is the slow part. Choose a lower preset or lite graphics under Settings, Graphics.');
    else if (share((s) => s.cpu['all']?.[0] ?? 0) >= 0.5) out.push('The processor is the slow part. Close other programs and tabs.');
    else if (own.renderer !== 'lite') out.push('Choose a lower preset under Settings, Graphics, or make the window smaller.');
    else if (!r.device.software) out.push('The game already draws the least it can on this device. Close other programs and tabs, and plug the device in: many draw slower on battery.');
  }
  // (Said where it is the reason for a low number, so that nobody looks for one.)
  const held = scenes.flatMap((s) => (isSmooth(s) && s.frame[1] > SMOOTH_MS ? [paceOf(s)!] : []));
  if (held.length > 0) out.push(`The game limits itself to ${Math.min(...held)} pictures a second on this device, so that it runs evenly.`);
  const frames = scenes.reduce((n, s) => n + s.frames, 0);
  if (slow.length === 0 && scenes.reduce((n, s) => n + s.stalls[1], 0) > HITCH_SHARE * frames) out.push('The game runs well but stops for a moment now and then. That is often another program or a tab at work.');
  const first = own.scenes[0]!;
  if (own.again && own.again.frames > 0 && first.frames > 0 && own.again.frame[0] > WARMED * first.frame[0]) out.push('This device gets slower as it gets warm. Plug it in, give it air, or limit the graphics a little.');
  if (out.length === 0) out.push('Everything ran smoothly. There is nothing to change.');
  return out;
}
