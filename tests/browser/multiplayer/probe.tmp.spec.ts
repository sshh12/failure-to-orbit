import { devices, test } from '@playwright/test';
test('probe page', async ({ browser }) => {
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  const page = await context.newPage();
  const log: string[] = [];
  page.on('pageerror', (e) => log.push(e.message));
  await page.goto(process.env.E2E_BASE_URL! + '/probe.html');
  await page.waitForTimeout(12_000);
  await page.screenshot({ path: 'out/phone/probe.png' });
  console.log((await page.locator('body').innerText()).slice(0, 2500));
  console.log('LOG', JSON.stringify(log));
  await context.close();
});
