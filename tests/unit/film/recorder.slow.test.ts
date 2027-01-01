/** The recorder with a page that is not the game: what whoever films is told, and what is on the disk afterwards. */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { haveFfmpeg } from '../../../tools/film/ffmpeg';
import { openRecording } from '../../../tools/film/recording';
import { film, type Scene } from '../../../tools/film/studio';

const PAGE = `<body><h1>0</h1><script>
const sound = new AudioContext(), tone = sound.createOscillator(); tone.connect(sound.destination); tone.start();
let drawn = 0; const draw = () => { document.querySelector('h1').textContent = ++drawn; requestAnimationFrame(draw); }; draw();
</script>`;

const haveChrome = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-gpu'] }).then((b) => b.close().then(() => true), () => false);

describe.skipIf(!haveFfmpeg() || !haveChrome)('the recorder', () => {
  const root = path.join(os.tmpdir(), `film-recorder-${process.pid}`);
  const server = http.createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  beforeAll(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve())));
  afterAll(() => {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const shoot = (name: string, scene: Scene): Promise<void> => film(scene, { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, dir: path.join(root, name), name, plain: true, say: () => undefined });

  it('does not end well when the last seconds before a cut could not be written', async () => {
    const file = path.join(root, 'lost', 'one-1.mkv.part');
    await expect(shoot('lost', async (s) => {
      const c = await s.camera('one');
      await c.page.goto(s.base);
      await c.roll();
      await s.wait(3);
      fs.chmodSync(file, 0o444);
      await s.wait(3);
      await c.cut();
      fs.chmodSync(file, 0o666);
    })).rejects.toThrow(/one: .*(disk did not take it|holds)/);
    expect(fs.readFileSync(path.join(root, 'lost', 'events.jsonl'), 'utf8')).toMatch(/"camera fault"/);
  }, 60_000);

  it('keeps a page that rests filmed, and has all its pictures again when it is shown', async () => {
    await shoot('rests', async (s) => {
      const c = await s.camera('one');
      await c.page.goto(s.base);
      await c.roll();
      const drawn = async (): Promise<number> => {
        const count = (): Promise<number> => c.page.evaluate(() => Number(document.querySelector('h1')!.textContent));
        const before = await count();
        await s.wait(2);
        return (await count()) - before;
      };
      await c.rest(15);
      const few = await drawn();
      await c.rest(null);
      const all = await drawn();
      expect(few).toBeGreaterThan(20);
      expect(few).toBeLessThan(40);
      expect(all).toBeGreaterThan(80);
    });
    const [part] = (await openRecording(path.join(root, 'rests'))).parts;
    expect(part!.end - part!.start).toBeGreaterThan(3.9);
  }, 60_000);
});
