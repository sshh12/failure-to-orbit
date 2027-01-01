/** A run of the probe as a performance report, so that it goes through the door the game's own test sends through (src/perf). */
import { emptyScene, plainName, plainText, tenth, type PerfReport, type SceneReport, type Spread } from '@/core/perf/report';
import { newReport } from '@/perf/begin';
import type { Report, Spread as Three } from './report';

/** (The probe keeps no 99 %: its worst frame stands for it.) */
const four = ([middle, most, worst]: Three): Spread => [middle, most, worst, worst];
const LITE = { renderer: 'lite', setting: 'probe', own: true } as const;

export function perfReportOf(r: Report): PerfReport {
  const { who, cold, long, room } = r;
  const report = newReport('probe', { build: r.build, at: r.at });
  // (One run is one report, however often it is sent, and its code can be read out.)
  report.id = `probe0${r.code.toLowerCase()}`;
  report.ended = r.at === null ? 'whole' : null;
  report.away = r.away;
  if (who) {
    const names = Object.entries(who.limits).map(([name, n]): [string, number] => [plainName(name), n]);
    Object.assign(report.device, { browser: plainText(who.browser, 240), vendor: plainText(who.vendor, 64), architecture: plainText(who.architecture, 64), webgpu: who.webgpu ?? 'none', features: who.features, limits: Object.fromEntries(names), screen: who.screen.map(Math.round), density: who.density, hz: who.beat ? Math.round(1000 / who.beat) : null, cores: who.cores, memory: who.memory, touch: who.touch });
  }
  const scenes = r.pictures.map((p): SceneReport => ({ ...emptyScene(p.id, p.loaded === null ? 'loading' : null), loaded: p.loaded, frame: four(p.frame), cpu: { all: [p.script[0], p.script[1]] }, gpu: p.gpu === null ? { by: 'none', all: null, passes: {} } : { by: 'timestamps', all: [p.gpu, p.gpu], passes: {} }, memory: { gpu: p.memory }, draws: p.draws, triangles: p.triangles }));
  if (scenes[0] && cold) scenes[0].pipelines = [cold.all[0], cold.all[1], cold.all[2]];
  if (scenes.length > 0) report.rounds.push({ ...LITE, scenes, again: null });
  const [first, last] = [long?.rows[0], long?.rows.at(-1)];
  if (long && first && last) {
    const row = ([middle, most, worst, script]: (typeof long.rows)[number]): SceneReport => ({ ...emptyScene('long'), seconds: long.every, frame: four([middle, most, worst]), cpu: { all: [script, script] } });
    report.rounds.push({ ...LITE, scenes: [row(first)], again: row(last) });
  }
  report.said = [...(long ? [`long: ${tenth((long.rows.length * long.every) / 60)} of ${long.minutes} minutes at ${long.megapixels} MP`] : []), ...(room ? [`room: ${room.held} of ${room.of} MB more${room.ended ? `, ${room.ended}` : ''}`] : []), ...(who?.why ? [`no WebGPU: ${who.why}`] : []), ...r.said].map((s) => plainText(s, 180)).slice(0, 12);
  return report;
}
