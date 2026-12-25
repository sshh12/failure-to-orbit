import { devices, test } from '@playwright/test';
import fs from 'node:fs';
const out = 'out/phone';
fs.mkdirSync(out, { recursive: true });
for (const name of ['iPhone 14 Pro landscape', 'Pixel 7'] as const) {
  test(`by taps alone: ${name}`, async ({ browser }) => {
    test.setTimeout(300_000);
    const context = await browser.newContext(devices[name]!);
    const page = await context.newPage();
    const log: string[] = [];
    page.on('pageerror', (e) => log.push('pageerror ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') log.push('console ' + m.text()); });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 70, downloadThroughput: 9e6 / 8, uploadThroughput: 3e6 / 8 });
    const t0 = Date.now(); const tag = name.replace(/\W+/g, '-'); let n = 0;
    const shot = async (w: string) => { const s = ((Date.now() - t0) / 1000).toFixed(1); await page.screenshot({ path: `${out}/${tag}-${String(n++).padStart(2, '0')}-${w}.png` }).catch(() => {}); console.log(tag, s + 's', w); };
    const taps = async () => page.evaluate(() => [...document.querySelectorAll('button,[data-focus],[role=button]')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; }).map((e) => { const r = e.getBoundingClientRect(); return `${(e as HTMLElement).dataset['focus'] ?? (e as HTMLElement).dataset['testid'] ?? ''}|${(e.textContent ?? '').trim().slice(0, 28)}|${Math.round(r.width)}x${Math.round(r.height)}@${Math.round(r.x)},${Math.round(r.y)}`; }));
    await page.goto(process.env.E2E_BASE_URL! + '/');
    await shot('open');
    const steps = [/fly|play|launch|deploy|continue|begin/i];
    try { await page.getByTestId('begin').waitFor({ state: 'visible', timeout: 60_000 }); await shot('title'); await page.getByTestId('begin').tap({ force: true }); } catch (e) { log.push('begin: ' + String(e).slice(0, 200)); }
    let launched = false;
    for (let i = 0; i < 14 && !launched; i++) {
      await page.waitForTimeout(3500);
      await shot('step');
      const list = await taps(); console.log(JSON.stringify(list));
      const input = page.locator('input:visible').first();
      if (await input.count()) await input.fill('PHONE-' + (100 + Math.floor(performance.now() % 899))).catch(() => {});
      const order = ['callsign-confirm', 'launch-commit', 'to-briefing', 'vehicle-go', 'launch'];
      let done = false;
      for (const f of order) { const b = page.locator(`[data-focus="${f}"]:visible`).first(); if (await b.count()) { await b.tap({ timeout: 4000 }).catch((e) => log.push(f + ' ' + String(e).slice(0, 120))); console.log('tapped', f); done = true; launched = f === 'launch-commit'; break; } }
      if (!done) { const b = page.locator('button:visible').filter({ hasText: steps[0]! }).first(); if (await b.count()) { console.log('tapped text', await b.textContent()); await b.tap({ timeout: 4000 }).catch((e) => log.push(String(e).slice(0, 120))); } }
    }
    for (const w of ['after4', 'after12', 'after24', 'after40']) { await page.waitForTimeout(w === 'after4' ? 4000 : w === 'after12' ? 8000 : 13000); await shot(w); }
    await shot('pad'); console.log(JSON.stringify(await taps()));
    const auto = page.locator('.gpilot:visible').first();
    if (await auto.count()) { await auto.tap({ timeout: 4000 }).catch((e) => log.push('auto ' + String(e).slice(0, 150))); await page.waitForTimeout(25_000); await shot('auto'); await page.waitForTimeout(25_000); await shot('climb'); }
    console.log('LOG', JSON.stringify(log.slice(0, 12)));
    await context.close();
  });
}
