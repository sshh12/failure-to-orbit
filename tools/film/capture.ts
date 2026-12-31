/**
 * What runs inside the browser while a page is filmed.
 *
 * The page itself is only looked at. A second tab of the same browser captures its picture and sound as the browser shows them
 * (game, HUD and cursorless), encodes them and hands them over a second at a time, so that nothing of the recording stands
 * in the page's memory or on its thread, and a page that is loaded again is filmed on.
 */

/** The title a page has while its camera is being pointed at it: Chrome picks the tab to capture by it. */
export const AIM = 'film: aim here';

/** The best the recorder of this browser can write into a stream that stays readable when it breaks off. */
const FORMATS = ['video/x-matroska;codecs=avc1.640034,opus', 'video/x-matroska;codecs=avc1.64002a,opus', 'video/x-matroska;codecs=avc1,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus'];

export interface CaptureStart {
  /** When the first picture was taken, ms since 1970. */
  wall: number;
  format: string;
  width: number;
  height: number;
  rate: number;
  sound: boolean;
}

export interface CaptureState {
  recording: boolean;
  bytes: number;
  /** Seconds of film that are not on the disk yet. */
  waiting: number;
  errors: string[];
}

interface CaptureWindow extends Window {
  capture: {
    aim(width: number, height: number): Promise<{ width: number; height: number; rate: number; sound: boolean }>;
    begin(file: string, mbps: number): Promise<{ wall: number; format: string }>;
    end(): Promise<void>;
    state(): CaptureState;
  };
}

function capturePage(formats: string[]): void {
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let bytes = 0;
  let waiting = 0;
  let sent: Promise<void> = Promise.resolve();
  const errors: string[] = [];
  const send = (file: string, chunk: Blob): void => {
    waiting++;
    sent = sent.then(async () => {
      const r = await fetch(`/chunk?file=${encodeURIComponent(file)}`, { method: 'POST', body: chunk });
      if (!r.ok) throw new Error(`the disk did not take it: ${r.status}`);
      bytes += chunk.size;
    }).catch((e: unknown) => void errors.push(String(e))).finally(() => void waiting--);
  };
  (window as unknown as CaptureWindow).capture = {
    async aim(width, height) {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: 60, max: 60 }, cursor: 'never' } as MediaTrackConstraints,
        // (The page's own sound, untouched, and the loudspeakers of this computer stay silent.)
        audio: { channelCount: 2, sampleRate: 48000, echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: true } as MediaTrackConstraints,
      });
      const [picture] = stream.getVideoTracks();
      picture!.contentHint = 'motion';
      picture!.addEventListener('ended', () => errors.push('the picture of the page ended'));
      const s = picture!.getSettings();
      return { width: s.width ?? 0, height: s.height ?? 0, rate: s.frameRate ?? 0, sound: stream.getAudioTracks().length > 0 };
    },
    async begin(file, mbps) {
      const format = formats.find((f) => MediaRecorder.isTypeSupported(f));
      if (!stream || format === undefined) throw new Error('this browser records nothing that can be used');
      const r = new MediaRecorder(stream, { mimeType: format, videoBitsPerSecond: mbps * 1e6, audioBitsPerSecond: 256_000, videoKeyFrameIntervalDuration: 1000 } as MediaRecorderOptions);
      r.ondataavailable = (e) => void (e.data.size > 0 && send(file, e.data));
      r.onerror = (e) => void errors.push(String((e as ErrorEvent).error ?? e.type));
      recorder = r;
      // (Not the moment the recorder says that it began: its first picture was taken a quarter of a second before that.)
      const wall = performance.timeOrigin + performance.now();
      await new Promise((resolve) => {
        r.onstart = resolve;
        r.start(1000);
      });
      return { wall, format };
    },
    async end() {
      const r = recorder;
      recorder = null;
      if (r && r.state !== 'inactive') {
        await new Promise((resolve) => {
          r.onstop = resolve;
          r.stop();
        });
      }
      await sent;
    },
    state: () => ({ recording: recorder?.state === 'recording', bytes, waiting, errors: errors.splice(0) }),
  };
}

export const CAPTURE_PAGE = `<!doctype html><meta charset="utf-8"><title>recorder</title><script>globalThis.__name = (f) => f;(${capturePage.toString()})(${JSON.stringify(FORMATS)})</script>`;

/** What a filmed page says of itself through `window.filmTell`: the moment, what, and the facts. */
export type Tell = (wall: number, what: string, facts: Record<string, unknown> | null) => void;

/**
 * Watches the page while it is filmed: what the game says and does, how it stands once a second, and whether anything that
 * must not be seen can be read on it. It reads what the game shows and changes nothing.
 */
export function watchPage({ patterns, names }: { patterns: [string, string][]; names: string[] }): void {
  if (window.top !== window) return;
  const tell: Tell = (wall, what, facts) => (window as unknown as { filmTell?: Tell }).filmTell?.(wall, what, facts);
  const now = (): number => performance.timeOrigin + performance.now();
  const tests = patterns.map(([kind, p]) => [kind, new RegExp(p)] as const);

  let last: Record<string, unknown> = {};
  let said = new Set<string>();
  let fed: Set<string> | null = null;
  let secret: string | null = null;
  let frames = 0;
  let longest = 0;
  let previous = 0;
  const count = (t: number): void => {
    frames++;
    if (previous > 0) longest = Math.max(longest, t - previous);
    previous = t;
    requestAnimationFrame(count);
  };
  requestAnimationFrame(count);

  /** Tells `name value` when it is another than the last time. */
  const changed = (name: string, value: string | number | null, facts: Record<string, unknown>): void => {
    if (last[name] === value) return;
    const first = !(name in last);
    last[name] = value;
    if (!first && value !== null) tell(now(), `${name} ${value}`, facts);
  };

  const readable = (): string | null => {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const check = (text: string, e: Element | null): string | null => {
      if (text.length < 4) return null;
      const lower = text.toLowerCase();
      const kind = tests.find(([, re]) => re.test(text))?.[0] ?? (names.some((n) => lower.includes(n)) ? 'a name' : null);
      return kind !== null && e?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ? kind : null;
    };
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const tag = n.parentElement?.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE') continue;
      const kind = check(n.nodeValue ?? '', n.parentElement);
      if (kind !== null) return kind;
    }
    for (const field of document.querySelectorAll('input, textarea')) {
      const kind = check((field as HTMLInputElement).value, field);
      if (kind !== null) return kind;
    }
    return null;
  };

  let turn = 0;
  setInterval(() => {
    const app = window.__app;
    try {
      const b = app?.brief();
      if (app && b) {
        const facts = { ut: b.ut, met: b.met, altitude: Math.round(b.altitudeAsl), speed: Math.round(b.speedSurface), warp: b.warpFactor };
        if (b.situation !== 'none') {
          changed('situation', b.situation, facts);
          changed('engines', b.thrust > 0 ? 'on' : 'off', facts);
          changed('stage', b.nextStage, facts);
        }
        changed('warp', b.warpFactor, facts);
        changed('view', b.viewMode, facts);
        for (const m of b.milestones) if (!said.has(m)) tell(now(), `milestone ${m}`, facts);
        said = new Set([...said, ...b.milestones]);
        const notes = app.notifications();
        for (const n of notes) if (!said.has(`note ${n}`)) tell(now(), 'note', { text: n });
        said = new Set([...[...said].filter((s) => !s.startsWith('note ')), ...notes.map((n) => `note ${n}`)]);
        if (turn % 4 === 0) {
          tell(now(), 'state', { ...facts, situation: b.situation, view: b.viewMode, frames, longest: Math.round(longest) });
          frames = longest = 0;
        }
      }
      if (turn % 4 === 1) {
        const feed = window.__test?.stores?.()?.feed;
        if (feed) {
          for (const e of feed) if (fed && !fed.has(e.id)) tell(now(), `feed ${e.kind}`, { text: e.text });
          fed = new Set(feed.map((e) => e.id));
        }
      }
    } catch {
      /* the page is between two states of its start */
    }
    if (turn % 2 === 0 && document.body) {
      const kind = readable();
      if (kind !== secret) tell(now(), kind === null ? 'private gone' : 'private', kind === null ? null : { kind });
      secret = kind;
    }
    turn++;
  }, 250);
}
