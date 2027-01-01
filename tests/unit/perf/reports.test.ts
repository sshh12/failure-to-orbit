/** What a player reads after the performance test, what its operator reads of many, and the probe's run as such a report. */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { readReport, type PerfReport } from '@/core/perf/report';
import { adviceOf, sceneLine } from '@/perf/advice';
import { newReport as newProbe } from '@/probe/report';
import { perfReportOf } from '@/probe/send';
import { comparison, overview, readKept, type Kept } from '../../../tools/dev/perf-reports';
import { perfReport, sceneReport } from '../../support/perfReport';

const own = (ms: number, more: Partial<PerfReport['rounds'][number]> = {}): PerfReport['rounds'][number] => ({ renderer: 'full', setting: 'high', own: true, scenes: [sceneReport('menu', ms), sceneReport('pad', ms)], again: sceneReport('menu', ms), ...more });

describe('what a player is told to change', () => {
  it('is nothing when everything ran smoothly', () => {
    expect(adviceOf(perfReport(1, { rounds: [own(16)] }))).toEqual(['Everything ran smoothly. There is nothing to change.']);
  });
  it('is the browser when it draws without the graphics card', () => {
    const r = perfReport(1, { rounds: [own(80)] });
    r.device.software = true;
    expect(adviceOf(r)[0]).toContain('graphics acceleration');
  });
  it('is another setting when that one ran better, the graphics when the card is the slow part, other programs when the processor is', () => {
    const lite = { renderer: 'lite', setting: 'automatic', own: false, scenes: [sceneReport('pad', 17)], again: null };
    expect(adviceOf(perfReport(1, { rounds: [own(50), lite] }))[0]).toContain('Lite graphics ran better');
    const card = own(50, { scenes: [sceneReport('pad', 50, { gpu: { by: 'timestamps', all: [45, 48], passes: {} } })] });
    expect(adviceOf(perfReport(1, { rounds: [card] }))[0]).toContain('graphics card is the slow part');
    const script = own(50, { scenes: [sceneReport('pad', 50, { cpu: { all: [42, 50] } })] });
    expect(adviceOf(perfReport(1, { rounds: [script] }))[0]).toContain('processor is the slow part');
  });
  it('is not a complaint where the game holds itself to thirty pictures a second and keeps to it', () => {
    const held = (ms: number, script = 3): PerfReport => perfReport(1, { rounds: [{ renderer: 'lite', setting: 'automatic', own: true, scenes: [sceneReport('menu', ms, { frame: [ms, ms, ms, ms], cpu: { all: [script, script] }, quality: { hz: 30 } })], again: null }] });
    const kept = held(33.3);
    expect(sceneLine(kept.rounds[0]!.scenes[0]!, 'The menu')).toContain('30 pictures a second, smooth');
    expect(adviceOf(kept)).toEqual(['The game limits itself to 30 pictures a second on this device, so that it runs evenly.']);
    const missed = held(66);
    expect(sceneLine(missed.rounds[0]!.scenes[0]!, 'The menu')).toContain('slow');
    expect(adviceOf(missed).join()).toContain('Close other programs');
  });
  it('names the heat when the first scene is slower at the end', () => {
    expect(adviceOf(perfReport(1, { rounds: [own(16, { again: sceneReport('menu', 22) })] })).join()).toContain('slower as it gets warm');
  });
});

const kept = (k: number, commit: string, ms: number, more: Partial<PerfReport> = {}): Kept => ({ at: '2030-01-01T00:00:00.000Z', commit, report: perfReport(k, { rounds: [own(ms)], ...more }) });
const part = (text: string, title: string): string[] => text.split('\n\n').find((x) => x.startsWith(title))!.split('\n').slice(2);

describe("the operator's tables", () => {
  const phone = perfReport(9).device;
  const weak = { device: { ...phone, browser: 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36', vendor: 'arm', architecture: 'valhall' } };

  it('put the slowest device, scene and pass first, and name the tests that ended early', () => {
    const text = overview([kept(1, 'aaa', 16), kept(2, 'aaa', 60, weak), kept(3, 'bbb', 64, { ...weak, at: 'Low over the sea', ended: null })], 20);
    expect(text).toContain('3 reports of 2 devices, 2 commits');
    expect(part(text, 'BY DEVICE')[0]).toContain('arm valhall, Android, Chrome 143');
    expect(part(text, 'BY DEVICE')[1]).toContain('intel gen-12lp, Windows, Chrome 143');
    expect(part(text, 'BY COMMIT')[0]).toMatch(/^bbb/);
    expect(part(text, 'BY PASS')[0]).toMatch(/^core\.gbuffer\s+arm/);
    expect(part(text, 'THE FIRST SCENE ONCE MORE')).toHaveLength(3);
    expect(part(text, 'THE START OF THE PAGE')[0]).toMatch(/^picture/);
    expect(part(text, 'TESTS THAT DID NOT')).toEqual([expect.stringContaining('page gone: Low over the sea')]);
  });

  it('compare two commits only where the same device drew the same scene, the greatest loss first', () => {
    const text = comparison([kept(1, 'aaa111', 16), kept(2, 'bbb222', 16), kept(3, 'aaa111', 40, weak), kept(4, 'bbb222', 60, weak), kept(5, 'aaa111', 5, { device: { ...phone, vendor: 'amd' } })], 'aaa', 'bbb', 20);
    const rows = part(text, 'FRAME, MIDDLE');
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatch(/^arm.*1\/1\s+40\s+60\s+50$/);
    expect(rows.at(-1)).toMatch(/^intel.*16\s+16\s+0$/);
  });

  it('compare commits by their whole names too, and say when there is no report of one', () => {
    const [a, b] = ['a1b2c3d4e5f6'.padEnd(40, '0'), 'b1b2c3d4e5f6'.padEnd(40, '0')];
    const page = readKept({ reports: [{ at: 'x', commit: a, report: perfReport(1) }, { at: 'x', commit: b, report: perfReport(2) }], next: null });
    const text = comparison(page.kept, a, b, 20);
    expect(part(text, 'FRAME, MIDDLE')).toHaveLength(2);
    expect(text).not.toContain('No report is of');
    expect(comparison(page.kept, a, 'cccc', 20)).toContain('No report is of cccc. There are reports of: a1b2c3d4e5f6, b1b2c3d4e5f6');
  });

  it('mark scenes that were not measured whole, and hold them only against others of the kind', () => {
    const was = kept(1, 'aaa111', 16);
    const is = kept(2, 'bbb222', 16);
    const cut = (k: Kept, i: number, how: 'loading' | 'cancelled', what: string[] = []): void => void Object.assign(k.report.rounds[0]!.scenes[i]!, { cut: how, missing: what, frame: [90, 90, 90, 90] });
    cut(is, 0, 'loading', ['terrain']);
    cut(is, 1, 'cancelled');
    const all = overview([was, is], 20);
    expect(part(all, 'BY SCENE').map((row) => row.split(/\s+/).at(-1))).toEqual(['1', '1']);
    expect(part(all, 'WHAT WAS STILL')).toEqual([expect.stringMatching(/^terrain\s+menu/)]);
    expect(comparison([was, is], 'aaa', 'bbb', 20)).toContain('FRAME, MIDDLE\nnothing');
    cut(was, 0, 'loading');
    expect(part(comparison([was, is], 'aaa', 'bbb', 20), 'FRAME, MIDDLE')).toEqual([expect.stringMatching(/menu \(loading\)\s+1\/1\s+90\s+90\s+0$/)]);
  });

  it('print nothing of a kept document that is no report', () => {
    const page = readKept({ reports: [{ at: 'x', commit: null, report: { v: 1, said: ['\u001b[2J'] } }, { at: 'x', commit: null, report: perfReport(1) }], next: null });
    expect(page).toMatchObject({ refused: 1, kept: [{ commit: 'build-1' }] });
  });
});

describe("the probe's run", () => {
  afterEach(() => void vi.unstubAllGlobals());
  it('goes through the same door as a report, its pictures as scenes and its long run as the heat', () => {
    vi.stubGlobal('innerWidth', 400);
    vi.stubGlobal('innerHeight', 800);
    vi.stubGlobal('devicePixelRatio', 3);
    const run = newProbe('ABCDEF', '');
    Object.assign(run, { at: null, build: 'build-1', said: ['a shader was refused'], long: { megapixels: 1, minutes: 10, every: 30, rows: [[16, 18, 40, 5], [30, 34, 90, 6]] }, room: { held: 200, of: 400, ended: 'refused', frame: null }, cold: { first: [3, 100, 20], all: [30, 900, 40] } });
    run.who = { browser: 'Safari', vendor: 'apple', architecture: '', webgpu: 'core', why: null, features: [], limits: { maxBufferSize: 1e9 }, screen: [400, 800], density: 3, insets: [0, 0, 0, 0], cores: 6, memory: null, touch: true, beat: 16.7, awake: true };
    run.pictures.push({ id: 'deck', frame: [16, 20, 50], script: [4, 6, 9], gpu: null, draws: 90, triangles: 50_000, tiles: 12, memory: 180, loaded: null });
    const read = readReport(JSON.parse(JSON.stringify(perfReportOf(run))));
    if (!read.ok) throw new Error(read.why);
    expect(read.report).toMatchObject({ id: 'probe0abcdef', from: 'probe', ended: 'whole', device: { vendor: 'apple', hz: 60 }, rounds: [{ scenes: [{ id: 'deck', cut: 'loading', frame: [16, 20, 50, 50], pipelines: [30, 900, 40] }] }, { scenes: [{ frame: [16, 18, 40, 40] }], again: { frame: [30, 34, 90, 90] } }] });
    expect(read.report.said).toContain('a shader was refused');
  });
});
