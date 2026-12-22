/**
 * The whole reference-image gate WITH THE TOP PROFILE APPLIED (capability-settings acceptance: "Ultra: every
 * reference image within its tolerance"; the review's appendix A.7 as a standing spec). For every recorded
 * checkpoint of tests/browser/baselines.manifest.json: its page and setup (`openCheckpoint`), then
 * `Renderer.setQuality` with the Ultra preset of data/defs/render/quality.json (the display's own pixels,
 * every registered setting at 'ultra', the table's minima and governor rule), then `compareToBaseline`. An
 * exact checkpoint passes only at 0 differing pixels and gets up to three fresh loads, as the lead's gate
 * allows (the far sea has a rare second state on an unchanged tree). A page that has no
 * renderer with `setQuality` (the app's two pages until app-integration-1) is compared at its default and
 * named. Nothing is ever recorded here.
 *
 * STALE: none since the re-record under look 3 (a5ee3037, 2026-12-02). A checkpoint the lead names stale in
 * PACKAGE_RULES 15a until a re-record goes into `STALE` below: compared, reported, not failed.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/bench/ultra-gate.spec.ts --project=functional
 *   BASELINE_ONLY=a,b narrows it. Output: out/capability-settings/ultra-gate.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseQualityTable, presetProfile } from '@/bench';
import { assertDiscreteGpu, compareToBaseline, describeComparison, expect, openCheckpoint, readBaselineManifest, test } from '../harness';

test.setTimeout(90 * 60_000);

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const OUT = path.join(ROOT, 'out', 'capability-settings');
const table = parseQualityTable(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'defs', 'render', 'quality.json'), 'utf8')));
const STALE = new Set<string>();
const EXACT_TRIES = 3;

test('every reference image with the Ultra profile applied', async ({ page }) => {
  const manifest = readBaselineManifest();
  const only = process.env.BASELINE_ONLY ? new Set(process.env.BASELINE_ONLY.split(',')) : null;
  const names = Object.entries(manifest.checkpoints)
    .filter(([name, c]) => c.status === 'recorded' && c.page !== null && (!only || only.has(name)))
    .map(([name]) => name);
  const rows: { name: string; exact: boolean; stale: boolean; profile: 'ultra' | 'default (no setQuality on this page)'; load: number; pixels: number; maxAbs: number; pass: boolean; described: string; dataChanged: string[] }[] = [];
  for (const name of names) {
    const exact = manifest.checkpoints[name]!.exact === true;
    const tries = exact ? EXACT_TRIES : 1;
    for (let load = 1; load <= tries; load++) {
      await openCheckpoint(page, name, { timeoutMs: 300_000 });
      if (load === 1 && rows.length === 0) await assertDiscreteGpu(page);
      const applied = await page.evaluate(async (profileOfIds) => {
        const r = window.__lab?.renderer;
        if (!r?.setQuality) return null;
        const ids = r.core.quality.settings().map((s) => s.setting.id);
        await r.setQuality({ ...profileOfIds, levels: Object.fromEntries(ids.map((id) => [id, 'ultra' as const])) });
        return ids.length;
      }, presetProfile(table, 'ultra', []));
      const c = await compareToBaseline(page, name);
      const row = { name, exact, stale: STALE.has(name), profile: applied === null ? ('default (no setQuality on this page)' as const) : ('ultra' as const), load, pixels: Math.round(c.differingFraction * c.width * c.height), maxAbs: c.maxAbs, pass: c.pass, described: describeComparison(c), dataChanged: c.dataChanged };
      if (c.pass || load === tries) {
        rows.push(row);
        console.log(`[ultra-gate] ${c.pass ? 'same' : STALE.has(name) ? 'STALE (not this package)' : 'DIFFERS'}${load > 1 ? ` on load ${load}` : ''} [${row.profile}${applied ? `, ${applied} settings` : ''}]: ${row.described}`);
        break;
      }
      console.log(`[ultra-gate] other state or moved (load ${load} of ${tries}, loading again): ${row.described}`);
    }
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'ultra-gate.json'), JSON.stringify({ at: new Date().toISOString(), stale: [...STALE], rows }, null, 2));
  }
  const judged = rows.filter((r) => !r.stale);
  const failed = judged.filter((r) => !r.pass);
  console.log(`[ultra-gate] ${rows.length} checkpoints: ${judged.filter((r) => r.pass).length} of ${judged.length} the same (${judged.filter((r) => r.exact && r.pixels === 0).length} exact at 0 pixels, ${judged.filter((r) => r.load > 1).length} on a later load, ${rows.filter((r) => r.profile !== 'ultra').length} at the page's default); stale: ${rows.filter((r) => r.stale).map((r) => `${r.name} ${r.pass ? 'same' : `${r.pixels} px`}`).join(', ') || 'none in this run'}`);
  expect(failed.map((r) => r.described)).toEqual([]);
});
