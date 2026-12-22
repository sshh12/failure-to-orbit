/**
 * The pictures the menu's cards carry (lead decision 5 of the fix round: real pictures rendered from the game,
 * not empty boxes). This spec RENDERS them with the shell lab and writes them under public/assets/ui/cards with
 * their provenance (cards.json: which page, which view, which time of day, which commit); it runs only when
 * asked (CARDS_RECORD=1), and the pictures are then looked at and committed with the commit that names the run.
 *
 *   CARDS_RECORD=1 node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu/cards.spec.ts --project=functional
 *
 * The views: the pad from the transit's hold by day (Launch), the craft on the turntable (Practice), the planet
 * from the menu's orbit (Resume), and each site from above by day and by night (the site cards: the lab is
 * opened at the home pad's noon and at its midnight, and each site is day or night as its own sun stands then).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, expectNoErrors, test } from '../harness';
import { openLab, settle } from './menuPage';

test.setTimeout(20 * 60_000);
test.skip(process.env['CARDS_RECORD'] !== '1', 'renders the card pictures only when CARDS_RECORD=1');

const dir = path.join(process.cwd(), 'public', 'assets', 'ui', 'cards');
const SIZE = { width: 960, height: 540 } as const;

interface CardRecord {
  id: string;
  file: string;
  view: { subject: string; siteId?: string; padId?: string };
  query: string;
  note: string;
}

test('render the cards', async ({ page, pageLog }) => {
  await page.setViewportSize(SIZE);
  fs.mkdirSync(dir, { recursive: true });
  const cards: CardRecord[] = [];
  const take = async (id: string, view: CardRecord['view'], query: string, note: string): Promise<void> => {
    await page.evaluate((v) => window.__shell!.view(v), view);
    await page.waitForFunction(() => window.__shell!.hero().gliding === false, undefined, { timeout: 30_000 });
    // The tiles under the new view stream in and the exposure settles before the picture is taken.
    await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
    await settle(page, 180);
    await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
    const file = `${id}.jpg`;
    fs.writeFileSync(path.join(dir, file), await page.screenshot({ type: 'jpeg', quality: 86 }));
    cards.push({ id, file, view, query, note });
  };
  const sites = async (): Promise<{ id: string; name: string; pads: { id: string }[] }[]> => page.evaluate(() => window.__shell!.sites);
  // The home pad at its local noon. (The site cards carry no photograph since round 6: each shows its site's map,
  // drawn from data/defs/visuals/menu/siteMaps.json, at any hour.)
  const noon = '&queue=free&live=0&padhour=12';
  await openLab(page, noon);
  const home = (await sites())[0]!;
  await take('hub-launch', { subject: 'pad', siteId: home.id, padId: home.pads[0]!.id }, noon, 'the home pad from the hold of the flight down, at its local noon');
  await take('hub-practice', { subject: 'turntable' }, noon, 'the first craft the library can show, on its pad, at local noon');
  // Resume: a ship in orbit (review 2: the card showed a second arc of light). The lab's craft in a low orbit,
  // seen from beside it with the planet behind.
  const orbit = '&queue=free&live=0&scene=lowOrbit&reduced=1';
  await openLab(page, orbit);
  await take('hub-resume', { subject: 'turntable' }, orbit, 'the first craft the library can show, in a low orbit of the Earth');
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: process.cwd() }).toString().trim();
  const manifest = {
    $comment: 'Pictures of the menu cards, rendered by the game itself: tests/browser/menu/cards.spec.ts with CARDS_RECORD=1, the shell lab (labs/shell) on the real render packages, real Chrome on the GPU of the build machine. Every picture is original work of this project (no outside source).',
    renderedAt: new Date().toISOString().slice(0, 10),
    renderedFromCommit: commit,
    page: '/labs/shell/?governor=off',
    viewport: SIZE,
    cards: cards.map((c) => ({ ...c, query: `/labs/shell/?governor=off${c.query}` })),
  };
  fs.writeFileSync(path.join(dir, 'cards.json'), `${JSON.stringify(manifest, null, 1)}\n`);
  // Launch, Practice, Resume (the site cards are their maps, not pictures).
  expect(cards.map((c) => c.id)).toEqual(['hub-launch', 'hub-practice', 'hub-resume']);
  // Checked last, so the pictures and their record are written first: at a night pad the render core still warns
  // once about an empty draw of its spot shadow pass (not this package's), which fails here.
  await expectNoErrors(page, pageLog);
});
