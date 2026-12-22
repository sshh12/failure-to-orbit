/**
 * THE OCCLUSION BAKE IN PARTS AGAINST THE ONE PASS (the bake's GPU time a step at a time). On
 * the cockpit lab: the whole baked stream's digest (FNV-1a of every byte), recorded under a tag (BAKE_TAG,
 * out/cockpit/bake-<tag>.json) and, with BAKE_COMPARE=<tag>, said against the record of that tag; and the bake
 * against the CPU's reference at 300 vertices with the cockpit spec's bounds (asserted).
 *
 *   BAKE_TAG=<tag> [BAKE_COMPARE=<tag>] node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/cockpit/bake.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test } from '../harness';

test.setTimeout(6 * 60_000);

test('the baked occlusion stream, its digest and the CPU reference', async ({ page, pageLog }) => {
  await openPage(page, '/labs/cockpit/?scene=leo&view=cockpit&aim=switches&hud=0&governor=off', { timeoutMs: 180_000 });
  await assertDiscreteGpu(page);
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 180_000 });
  const digest = await page.evaluate(() => window.__cockpit!.occlusionDigest());
  const occ = await page.evaluate(() => window.__cockpit!.occlusionCheck(300));
  console.log(`[bake] the stream ${JSON.stringify(digest)}; against the CPU ${JSON.stringify(occ)}`);
  const out = path.resolve('out', 'cockpit');
  fs.mkdirSync(out, { recursive: true });
  const tag = (process.env.BAKE_TAG ?? 'run').replace(/[^A-Za-z0-9-]+/g, '-');
  fs.writeFileSync(path.join(out, `bake-${tag}.json`), JSON.stringify({ when: new Date().toISOString(), digest, occ }, null, 2));
  expect(occ.mean).toBeLessThan(0.01);
  expect(occ.p995).toBeLessThan(0.2);
  expect(occ.flips / occ.values).toBeLessThan(0.003);
  // (Said, not asserted: the bake in parts was NOT the one pass's stream to the byte on the machine's GPU - run
  // j10 against j9: another digest, the same non-zero count, the same 300 vertices against the CPU to 16 digits; the
  // shader compiler's contraction of a multiply and an add may differ between the two shaders. The image gate's
  // cockpit views say whether a pixel moves.)
  const compare = process.env.BAKE_COMPARE;
  if (compare) {
    const before = JSON.parse(fs.readFileSync(path.join(out, `bake-${compare}.json`), 'utf8')) as { digest: typeof digest; occ: typeof occ };
    console.log(`[bake] against "${compare}": the digest ${digest.fnv === before.digest.fnv ? 'THE SAME' : `ANOTHER (${before.digest.fnv} -> ${digest.fnv})`}; non-zero bytes ${before.digest.nonzero} -> ${digest.nonzero}; the CPU check ${JSON.stringify(before.occ) === JSON.stringify(occ) ? 'the same' : 'another'}`);
  }
  await expectNoErrors(page, pageLog);
});
