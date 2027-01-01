/**
 * The reports of the performance test, read by its operator: all that a server keeps, or one batch, in groups with the worst first.
 *
 *   npx tsx tools/dev/perf-reports.ts https://<game>                          by device, scene, pass and commit
 *     --batch=<name>        of one batch only          --lines=<n>    lines of each table (20)
 *     --compare=<a>,<b>     commit b against commit a, where the same device drew the same scene in the same setting
 *     --json                the reports themselves, one a line
 *   npx tsx tools/dev/perf-reports.ts https://<game> --run=<batch> --reports=<n> --hours=<h> --page=https://<page>
 *                           makes a link that plays the test and sends its report by itself, so often and so long
 *
 * The operator's token is read from OPS_TOKEN. What strangers sent is checked here once more before a word of it is printed.
 */
import { pathToFileURL } from 'node:url';
import { atShare, readReport, tenth, type PerfReport, type RoundReport, type SceneReport } from '@/core/perf/report';

export interface Kept {
  at: string;
  commit: string;
  report: PerfReport;
}

/** One scene of one report. */
interface Line {
  device: string;
  setting: string;
  commit: string;
  scene: string;
  s: SceneReport;
}

/** A commit as the tables hold it. */
const short = (commit: string): string => commit.slice(0, 12);
const middle = (x: number[]): number => atShare([...x].sort((a, b) => a - b), 0.5);

/** The first that is named wins: every browser says it is several others too. */
const SYSTEMS: readonly [RegExp, string][] = [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/CrOS/, 'ChromeOS'], [/Mac OS X/, 'macOS'], [/Linux/, 'Linux']];
const BROWSERS: readonly [RegExp, string][] = [[/Edg\w*\/(\d+)/, 'Edge'], [/SamsungBrowser\/(\d+)/, 'Samsung Internet'], [/Firefox\/(\d+)/, 'Firefox'], [/Chrome\/(\d+)/, 'Chrome'], [/Version\/(\d+)/, 'Safari']];

/** A device by its graphics, its system and its browser. */
export function deviceName({ device: d }: PerfReport): string {
  const system = SYSTEMS.find(([is]) => is.test(d.browser))?.[1] ?? 'another system';
  const found = BROWSERS.find(([is]) => is.test(d.browser));
  const browser = found ? `${found[1]} ${found[0].exec(d.browser)![1]}` : 'another browser';
  const card = d.webgpu === 'none' ? 'no WebGPU' : `${d.vendor} ${d.architecture}`.trim() || 'a card without a name';
  return `${d.software ? 'software, ' : ''}${card}, ${system}, ${browser}`;
}
const settingOf = (r: RoundReport): string => `${r.renderer} ${r.setting}`;

export function linesOf(kept: readonly Kept[]): Line[] {
  return kept.flatMap(({ commit, report }) => report.rounds.flatMap((r) => r.scenes.filter((s) => s.frames > 0 || report.from === 'probe').map((s) => ({ device: deviceName(report), setting: settingOf(r), commit, scene: s.id, s }))));
}

function groups<T>(of: readonly T[], by: (x: T) => string): [string, T[]][] {
  const map = new Map<string, T[]>();
  for (const x of of) (map.get(by(x)) ?? map.set(by(x), []).get(by(x))!).push(x);
  return [...map];
}

/** A table with its columns under one another; numbers to the right. */
function table(title: string, head: string[], rows: (string | number)[][], most: number): string {
  const text = [head, ...rows.slice(0, most).map((r) => r.map(String))];
  const wide = head.map((_, i) => Math.max(...text.map((r) => r[i]!.length)));
  const out = text.map((r) => r.map((x, i) => (typeof rows[0]?.[i] === 'number' ? x.padStart(wide[i]!) : x.padEnd(wide[i]!))).join('  ').trimEnd());
  return [`${title}${rows.length > most ? ` (the worst ${most} of ${rows.length})` : ''}`, ...(rows.length > 0 ? out : ['nothing'])].join('\n');
}

const numbers = (lines: Line[]): (string | number)[] => {
  const of = (pick: (s: SceneReport) => number): number => tenth(middle(lines.map((l) => pick(l.s))));
  const cards = lines.flatMap((l) => (l.s.gpu.all ? [l.s.gpu.all[0]] : []));
  return [lines.length, of((s) => s.frame[0]), of((s) => s.frame[1]), Math.round(Math.max(...lines.map((l) => l.s.frame[3]))), of((s) => s.cpu['all']?.[0] ?? 0), cards.length > 0 ? tenth(middle(cards)) : 0, of((s) => (s.drawn[0] * s.drawn[1]) / 1e6), lines.filter((l) => l.s.cut !== null).length];
};
/** `cut`: how many of the n were measured while they still loaded, or not for as long as they should. */
const HEAD = ['n', 'middle', '95 %', 'longest', 'script', 'card', 'MP', 'cut'];
/** Column of the 95 % in `numbers`. */
const BY = 2;

function grouped(title: string, names: string[], lines: Line[], by: (l: Line) => string[], most: number): string {
  const rows = groups(lines, (l) => by(l).join('\n')).map(([key, of]) => ({ key: key.split('\n'), n: numbers(of) }));
  rows.sort((a, b) => (b.n[BY] as number) - (a.n[BY] as number));
  return table(title, [...names, ...HEAD], rows.map((r) => [...r.key, ...r.n]), most);
}

export function overview(kept: readonly Kept[], most: number): string {
  const lines = linesOf(kept);
  const passes = lines.flatMap((l) => Object.entries(l.s.gpu.passes).map(([pass, ms]) => ({ pass, ms, l })));
  const passRows = groups(passes, (p) => `${p.pass}\n${p.l.device}`).map(([key, of]): (string | number)[] => {
    const worst = of.reduce((a, b) => (b.ms > a.ms ? b : a));
    return [...key.split('\n'), of.length, tenth(middle(of.map((p) => p.ms))), tenth(worst.ms), worst.l.scene];
  });
  passRows.sort((a, b) => (b[3] as number) - (a[3] as number));
  const heat = kept.flatMap(({ commit, report: r }) =>
    r.rounds.flatMap((x): (string | number)[][] => {
      const [first, again] = [x.scenes[0], x.again];
      return first && again && first.frame[0] > 0 && again.frame[0] > 0 ? [[deviceName(r), settingOf(x), commit, first.frame[0], again.frame[0], Math.round((again.frame[0] / first.frame[0] - 1) * 100)]] : [];
    }),
  );
  heat.sort((a, b) => (b[5] as number) - (a[5] as number));
  const marks = kept.flatMap(({ commit, report: r }) => Object.entries(r.load).map(([mark, n]) => ({ mark, n, device: deviceName(r), commit })));
  const starts = groups(marks, (m) => `${m.mark}\n${m.device}`).map(([key, of]): (string | number)[] => [...key.split('\n'), of.length, Math.round(middle(of.map((m) => m.n))), Math.max(...of.map((m) => m.n))]);
  starts.sort((a, b) => String(a[0]).localeCompare(String(b[0])) || (b[3] as number) - (a[3] as number));
  const missing = groups(kept.flatMap(({ report: r }) => r.rounds.flatMap((x) => x.scenes.flatMap((s) => s.missing.map((what) => `${what}\n${s.id}\n${settingOf(x)}\n${deviceName(r)}`)))), (x) => x).map(([key, of]): (string | number)[] => [...key.split('\n'), of.length]);
  missing.sort((a, b) => (b[4] as number) - (a[4] as number));
  const broken = kept.filter(({ report: r }) => r.at !== null || r.ended === 'broken').map(({ commit, report: r }) => [deviceName(r), commit, r.at !== null ? `page gone: ${r.at}` : 'broken', r.said.join('; '), r.id]);
  return [
    `${kept.length} reports of ${new Set(kept.map((k) => deviceName(k.report))).size} devices, ${new Set(kept.map((k) => k.commit)).size} commits; times in ms`,
    table('TESTS THAT DID NOT COME TO THEIR END', ['device', 'commit', 'how', 'said', 'report'], broken, most),
    grouped('BY DEVICE', ['device', 'setting'], lines, (l) => [l.device, l.setting], most),
    grouped('BY SCENE', ['scene', 'setting'], lines, (l) => [l.scene, l.setting], most),
    grouped('BY COMMIT', ['commit', 'setting'], lines, (l) => [l.commit, l.setting], most),
    grouped('DEVICE AND SCENE', ['device', 'setting', 'scene'], lines, (l) => [l.device, l.setting, l.scene], most),
    table('BY PASS OF THE GRAPHICS CARD', ['pass', 'device', 'n', 'middle', 'most', 'in scene'], passRows, most),
    table('THE FIRST SCENE ONCE MORE AT THE END (heat)', ['device', 'setting', 'commit', 'first', 'again', '%'], heat, most),
    table('WHAT WAS STILL ON ITS WAY WHEN A SCENE WAS MEASURED', ['what', 'scene', 'setting', 'device', 'n'], missing, most),
    table('THE START OF THE PAGE (ms from its opening; pipelines: how many)', ['mark', 'device', 'n', 'middle', 'most'], starts, most),
  ].join('\n\n');
}

/**
 * Commit `b` against commit `a`: what both were measured at, what has got slower first. A scene that was still loading is held against
 * others that were, and one that was broken off against none.
 */
export function comparison(kept: readonly Kept[], a: string, b: string, most: number): string {
  const lines = linesOf(kept).flatMap((l): Line[] => (l.s.cut === null ? [l] : l.s.cut === 'loading' ? [{ ...l, scene: `${l.scene} (loading)` }] : []));
  const same = (commit: string, asked: string): boolean => commit.startsWith(short(asked));
  const have = [...new Set(kept.map((k) => k.commit))];
  const without = [a, b].filter((asked) => !have.some((commit) => same(commit, asked)));
  const pairs = <T extends { l: Line }>(of: readonly T[], key: (x: T) => string, ms: (x: T) => number): (string | number)[][] =>
    groups(of, key)
      .flatMap(([name, all]): (string | number)[][] => {
        const [was, is] = [a, b].map((c) => all.filter((x) => same(x.l.commit, c)).map(ms));
        if (was!.length === 0 || is!.length === 0) return [];
        const [x, y] = [middle(was!), middle(is!)];
        return [[...name.split('\n'), `${was!.length}/${is!.length}`, tenth(x), tenth(y), x > 0 ? Math.round((y / x - 1) * 100) : 0]];
      })
      .sort((p, q) => (q.at(-1) as number) - (p.at(-1) as number));
  const where = (l: Line): string => `${l.device}\n${l.setting}\n${l.scene}`;
  const scenes = lines.map((l) => ({ l }));
  const passes = lines.flatMap((l) => Object.entries(l.s.gpu.passes).map(([pass, ms]) => ({ l, pass, ms })));
  const head = ['n', a.slice(0, 9), b.slice(0, 9), '%'];
  return [
    `${b} against ${a}: only where one device drew one scene in one setting at both; times in ms`,
    ...(without.length > 0 ? [`No report is of ${without.join(' or ')}. There are reports of: ${have.join(', ') || 'no commit'}`] : []),
    table('FRAME, 95 %', ['device', 'setting', 'scene', ...head], pairs(scenes, (x) => where(x.l), (x) => x.l.s.frame[1]), most),
    table('FRAME, MIDDLE', ['device', 'setting', 'scene', ...head], pairs(scenes, (x) => where(x.l), (x) => x.l.s.frame[0]), most),
    table('PASSES', ['device', 'setting', 'scene', 'pass', ...head], pairs(passes, (x) => `${where(x.l)}\n${x.pass}`, (x) => x.ms), most),
  ].join('\n\n');
}

/** An answer of `GET /ops/perf` as reports; what is none is left out and counted. */
export function readKept(page: unknown): { kept: Kept[]; refused: number; next: number | null } {
  const { reports, next } = page as { reports: { at: string; commit: string | null; report: unknown }[]; next: number | null };
  const kept: Kept[] = [];
  for (const { at, commit, report } of reports) {
    const read = readReport(report);
    // (A page knows its build, not its commit: the server's stands for both, which are deployed together.)
    if (read.ok) kept.push({ at, commit: short(commit ?? read.report.build ?? 'unknown'), report: read.report });
  }
  return { kept, refused: reports.length - kept.length, next };
}

async function main(argv: string[]): Promise<void> {
  const option = (name: string): string | undefined => argv.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3);
  const server = argv.find((x) => !x.startsWith('--'));
  const token = process.env['OPS_TOKEN'];
  if (server === undefined || !token) throw new Error('name the game server, and set OPS_TOKEN: see the head of tools/dev/perf-reports.ts');
  const at = new URL('/ops/perf', server);
  if (at.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(at.hostname)) throw new Error('the token goes over https only');
  const ask = async (url: URL, body?: object): Promise<unknown> => {
    const res = await fetch(url, { redirect: 'error', headers: { 'x-ops-token': token }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    const answer = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!res.ok || answer === null) throw new Error(`the server answered ${res.status}: ${answer?.error ?? ''}`);
    return answer;
  };
  const run = option('run');
  if (run !== undefined) {
    const made = (await ask(at, { batch: run, reports: Number(option('reports') ?? 20), hours: Number(option('hours') ?? 24) })) as { batch: string; run: string; until: number };
    const link = new URL(option('page') ?? server);
    link.searchParams.set('perftest', made.batch);
    link.searchParams.set('key', made.run);
    console.log(`${link.href}\ngood until ${new Date(made.until).toISOString()}`);
    return;
  }
  const batch = option('batch');
  if (batch !== undefined) at.searchParams.set('batch', batch);
  const kept: Kept[] = [];
  let refused = 0;
  for (let next: number | null = null, first = true; first || next !== null; first = false) {
    if (next !== null) at.searchParams.set('before', String(next));
    const page = readKept(await ask(at));
    kept.push(...page.kept);
    refused += page.refused;
    next = page.next;
  }
  if (refused > 0) console.error(`${refused} kept documents are of another form and are left out`);
  const most = Number(option('lines') ?? 20);
  const compare = option('compare')?.split(',');
  if (argv.includes('--json')) for (const k of kept) console.log(JSON.stringify(k));
  else if (compare) {
    if (compare.length !== 2 || compare.some((c) => c === '')) throw new Error('--compare wants two commits: --compare=<a>,<b>');
    console.log(comparison(kept, compare[0]!, compare[1]!, most));
  } else console.log(overview(kept, most));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
