/**
 * The studio: one browser, a camera for each page that is filmed, and the log of what happens.
 *
 * A camera is a page of the game as any other: it plays, or it only watches what others do. Its picture is taken in real time,
 * sixty times a second, as the browser shows it. Several cameras film the same moment from several places; one browser
 * holds them all, because a second one with WebGPU can take the graphics driver down.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import type {} from '../../src/app/testHooks';
import { chromeArgs } from '../../tests/browser/chromeArgs';
import { keepDisplayAwake } from '../../tests/browser/harness';
import { AIM, CAPTURE_PAGE, pacePage, watchPage, type CaptureState } from './capture';
import { residentMB } from './memory';
import { namesHere, PRIVATE_PATTERNS } from './private';
import { appendEvent, closeRecording, OPEN, paceOfPart, saveIndex, type RecordingIndex } from './recording';

export const SIZE = { width: 1920, height: 1080 };
/** A recording leaves this much room on the disk for everybody else, bytes. */
const LEAVE_FREE = 40e9;
/** Asked of the encoder, Mbit/s. Chrome's takes up to twice that where much moves. */
const MBPS = 28;
/** What a camera has filmed may differ from the time it was on by so much, s: the encoder ends with a whole picture. */
const LOST = 1;

export interface Camera {
  readonly name: string;
  readonly page: Page;
  /** Films from now on, into a file of its own. */
  roll(): Promise<void>;
  /** Stops filming: a long wait nobody will see costs no disk. */
  cut(): Promise<void>;
  /**
   * Lets the page draw only so many pictures a second, or all of them again (null). Two pages of the game share one computer: while
   * the film will show only one of them, the other gives way to it. The game in it goes on, and so does its camera, which takes
   * every picture again only some ten seconds after the page draws them: the browser believes it slowly.
   */
  rest(pictures: number | null): Promise<void>;
}

export interface Studio {
  /** Where the game is: the address of its page. */
  readonly base: string;
  /** Only for the scene's own use: files it keeps between two starts. */
  readonly dir: string;
  camera(name: string, options?: { size?: { width: number; height: number }; context?: BrowserContextOptions; mbps?: number }): Promise<Camera>;
  /** Writes a moment into the log under a name the film's script can use. */
  mark(what: string, facts?: Record<string, unknown>): void;
  wait(seconds: number): Promise<void>;
}

/** A scene opens the cameras it needs and plays; when it returns, the recording is closed. */
export type Scene = (studio: Studio) => Promise<void>;

export interface StudioOptions {
  base: string;
  dir: string;
  name: string;
  /** Draws without the graphics card: for pages that are not the game. */
  plain?: boolean;
  say?: (line: string) => void;
}

function serveCapture(dir: string): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.method === 'GET') return void res.writeHead(url.pathname === '/' ? 200 : 404, { 'content-type': 'text/html' }).end(url.pathname === '/' ? CAPTURE_PAGE : '');
    const file = path.basename(url.searchParams.get('file') ?? '');
    if (url.pathname !== '/chunk' || !file.endsWith(OPEN)) return void res.writeHead(400).end();
    const disk = fs.createWriteStream(path.join(dir, file), { flags: 'a' });
    req.pipe(disk);
    disk.on('finish', () => res.end());
    disk.on('error', (e) => res.writeHead(507).end(e.message));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

export async function film(scene: Scene, o: StudioOptions): Promise<void> {
  const say = o.say ?? ((line: string): void => console.log(line));
  if (fs.existsSync(path.join(o.dir, 'recording.json'))) throw new Error(`${o.dir} holds a recording already: recordings are kept, so give this one another name`);
  fs.mkdirSync(o.dir, { recursive: true });
  const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', windowsHide: true }).stdout?.trim() ?? '';
  const index: RecordingIndex = { name: o.name, zero: Date.now(), commit, parts: [], filming: { pid: process.pid, since: Date.now() } };
  const clock = (wall = Date.now()): number => Math.round(wall - index.zero) / 1000;
  const cameras: { camera: Camera; look: () => Promise<CaptureState | null> }[] = [];
  const log = (at: number, camera: string | null, what: string, facts?: Record<string, unknown> | null): void => {
    appendEvent(o.dir, { at, camera, what, ...(facts ? { facts } : {}) });
    if (what !== 'state' && what !== 'cost' && what !== 'late') say(`${at.toFixed(1).padStart(8)} s  ${camera ?? 'scene'}: ${what}${facts ? ` ${JSON.stringify(facts).slice(0, 160)}` : ''}`);
  };
  saveIndex(o.dir, index);

  const server = await serveCapture(o.dir);
  const recorderPage = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  // (Without it the browser's clock falls to 57.5 pictures a second as soon as the monitor sleeps.)
  const releaseDisplay = await keepDisplayAwake();
  let browser: Browser | null = null;
  let tick: NodeJS.Timeout | undefined;
  let failed: string | null = null;
  const fault = (camera: string, text: string): void => {
    failed ??= `${camera}: ${text}`;
    log(clock(), camera, 'camera fault', { text });
  };
  let full = false;
  /** How long each file should be, s. */
  const due = new Map<string, number>();
  try {
    const args = [...chromeArgs().filter((a) => a !== '--mute-audio'), `--auto-select-tab-capture-source-by-title=${AIM}`, `--window-size=${SIZE.width},${SIZE.height}`, ...(o.plain ? ['--disable-gpu'] : [])];
    browser = await chromium.launch({ channel: 'chrome', headless: true, ignoreDefaultArgs: ['--mute-audio'], args });
    const shown = browser;
    const names = namesHere();
    const system = await browser.newBrowserCDPSession();
    const processesOf = async (): Promise<number[]> => (await system.send('SystemInfo.getProcessInfo')).processInfo.map((p) => p.id);
    // (Real time does not wait for the other jobs of this machine: a picture that comes late is lost.)
    const goFirst = async (): Promise<void> => {
      for (const pid of [process.pid, ...(await processesOf())]) {
        try {
          if (os.getPriority(pid) > os.constants.priority.PRIORITY_HIGH) os.setPriority(pid, os.constants.priority.PRIORITY_HIGH);
        } catch {
          /* it has ended, or this system does not allow it */
        }
      }
    };

    const camera: Studio['camera'] = async (name, options = {}) => {
      if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`a camera's name is small letters, digits and dashes: ${name}`);
      const size = options.size ?? SIZE;
      const context = await shown.newContext({ viewport: size, deviceScaleFactor: 1, ...options.context });
      await context.exposeBinding('filmTell', (_, wall: number, what: string, facts: Record<string, unknown> | null) => log(clock(wall), name, what, facts));
      await context.addInitScript({ content: 'globalThis.__name = (f) => f;' });
      const page = await context.newPage();
      await page.addInitScript(pacePage);
      await page.addInitScript(watchPage, { patterns: Object.entries(PRIVATE_PATTERNS), names });
      page.on('pageerror', (e) => log(clock(), name, 'page error', { text: e.message.slice(0, 200) }));
      page.on('crash', () => fault(name, 'its page crashed'));
      const recorder = await context.newPage();
      recorder.on('crash', () => fault(name, 'its recorder crashed'));
      await recorder.goto(recorderPage);
      await page.bringToFront();
      const memory = await context.newCDPSession(recorder);
      let aimed = false;
      let rolling: { file: string; at: number } | null = null;
      const inRecorder = <T>(call: string): Promise<T> => recorder.evaluate(call) as Promise<T>;
      const one: Camera = {
        name,
        page,
        async roll() {
          if (rolling) return;
          if (full) throw new Error('the disk is nearly full');
          await goFirst();
          if (!aimed) {
            const title = await page.title();
            await page.evaluate((t) => void (document.title = t), AIM);
            const seen = await inRecorder<{ width: number; height: number; rate: number; sound: boolean }>(`capture.aim(${size.width}, ${size.height})`);
            await page.evaluate((t) => void (document.title = t), title);
            if (seen.width !== size.width || seen.height !== size.height || !seen.sound) throw new Error(`the camera ${name} sees ${JSON.stringify(seen)}, not ${size.width} x ${size.height} with sound`);
            aimed = true;
            await page.bringToFront();
          }
          const file = `${name}-${index.parts.filter((p) => p.camera === name).length + 1}.mkv`;
          const { wall, format } = await inRecorder<{ wall: number; format: string }>(`capture.begin(${JSON.stringify(file + OPEN)}, ${options.mbps ?? MBPS})`);
          rolling = { file, at: clock(wall) };
          index.parts.push({ camera: name, file, start: clock(wall), end: null });
          saveIndex(o.dir, index);
          log(clock(wall), name, 'camera on', { file, format });
        },
        async cut() {
          if (!rolling) return;
          const { file, at } = rolling;
          rolling = null;
          due.set(file, clock() - at);
          try {
            await inRecorder('capture.end()');
            // (What went wrong since the last look, the last seconds of film among it.)
            for (const e of (await inRecorder<CaptureState>('capture.state()')).errors) fault(name, e);
          } catch (e) {
            fault(name, `it could not be stopped: ${(e as Error).message.slice(0, 200)}`);
          }
          log(clock(), name, 'camera off');
        },
        async rest(pictures) {
          await page.evaluate((n) => (window as unknown as { filmPace: (n: number | null) => void }).filmPace(n), pictures);
          log(clock(), name, pictures === null ? 'draws again' : 'rests', pictures === null ? null : { pictures });
        },
      };
      // (The browser keeps every second of film it has handed over until the recorder's tab forgets it, and a tab that hardly uses
      // memory of its own sees no reason to: an hour would be some fifteen gigabytes.)
      const look = async (): Promise<CaptureState | null> => {
        if (!rolling) return null;
        await memory.send('HeapProfiler.collectGarbage');
        return inRecorder<CaptureState>('capture.state()');
      };
      cameras.push({ camera: one, look: () => look().catch(() => null) });
      return one;
    };

    const memoryUsed = async (): Promise<Record<string, number>> => ({ node: Math.round(process.memoryUsage().rss / 1e6), browser: await residentMB(await processesOf()) });
    let ticks = 0;
    tick = setInterval(() => {
      void goFirst().catch(() => undefined);
      const { bavail, bsize } = fs.statfsSync(o.dir);
      const everyMinute = ticks++ % 6 === 0;
      if (everyMinute) void memoryUsed().then((m) => log(clock(), null, 'memory', m)).catch(() => undefined);
      for (const { camera: c, look } of cameras) {
        void look().then((s) => {
          if (!s) return;
          for (const e of s.errors) fault(c.name, e);
          if (everyMinute) log(clock(), c.name, 'filmed', { megabytes: Math.round(s.bytes / 1e6), waiting: s.waiting, free: Math.round((bavail * bsize) / 1e9) });
        });
      }
      if (bavail * bsize < LEAVE_FREE && !full) {
        full = true;
        for (const { camera: c } of cameras) void c.cut().then(() => fault(c.name, 'the disk is nearly full'));
      }
    }, 10_000);

    await scene({ base: o.base, dir: o.dir, camera, mark: (what, facts) => log(clock(), null, what, facts), wait: (s) => new Promise((r) => setTimeout(r, s * 1000)) });
  } catch (e) {
    for (const { camera } of cameras) await camera.page.screenshot({ path: path.join(o.dir, `failed-${camera.name}.png`), timeout: 10_000 }).catch(() => undefined);
    throw e;
  } finally {
    clearInterval(tick);
    for (const { camera } of cameras) await camera.cut();
    await browser?.close().catch(() => undefined);
    releaseDisplay();
    server.close();
    const recording = await closeRecording(o.dir);
    for (const p of recording.parts) {
      const asked = due.get(p.file) ?? 0;
      if (Math.abs(p.end - p.start - asked) > LOST) fault(p.camera, `${p.file} holds ${(p.end - p.start).toFixed(1)} s of the ${asked.toFixed(1)} s that were filmed`);
      const pace = await paceOfPart(recording, p);
      say(`${p.file}: ${(p.end - p.start).toFixed(1)} s, ${pace.rate.toFixed(2)} pictures a second, ${(pace.missing * 100).toFixed(2)} % missing, the longest stood ${Math.round(pace.longest * 1000)} ms`);
    }
  }
  if (failed !== null) throw new Error(failed);
}
