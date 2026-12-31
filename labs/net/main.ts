/**
 * THE NET LAB (brief `netcode-client`: "the same client bundle runs in Node (bots) and in Chrome"; the lead's
 * order: "a page on which a hard landing at 150 ms can be seen"). A `NetSession` of src/client flies against a
 * server half in a worker of this page (`server.worker.ts`: the in-process universe behind the real server
 * half of the session layer, the server of the client's Node suites) over a message port with injected
 * latency. Its timers wait in the keep-alive worker; its planning runs in the planning worker.
 *
 *   ?mode=landing   a lander falls 30 m onto the ground of its body and breaks on it (default)
 *   ?mode=ascent    the launch stack on its pad, the scripted mission pilot at the levers
 *   ?mode=burn      a lander on a low orbit, its main engine open (the hidden-tab line)
 *   ?mode=identity  no flight: the device identity in this browser's IndexedDB (`identity.ts`)
 *   &rtt=0|50|150|300   round trip of the link, ms (default 150)     &stalls=1   5 % stalls of 200 ms
 *   &drain=0            the picture keeps its lead under a threshold watch and flies through a foreseen outcome of the
 *                       pilot's craft (`drainUnderWatch: false`, `holdForeseen: false`: the picture before either rule)
 *   &height=30&sink=2   the landing's start, m and m/s
 *
 * THE PICTURE IS A SIDE VIEW, NOT THE GAME'S RENDERER: every part of every vessel in view as a bar of its
 * bounds (its axis, its diameter) in the vertical plane through the pilot's craft, the ground a line. It shows
 * WHERE the session draws what and WHEN; what a break looks like with models, plumes and dust is the
 * renderer's to show and is not judged here.
 *
 * `window.__test.net()` is the contract's probe (link, time, corrections, reversals, bytes); `window.__netLab`
 * holds what the lab measured: `net()` (the session's whole `netStats()` with the planning service's),
 * `frames` (what was drawn in every frame), `landing()` (the fall, frame by frame, against the server's own
 * record), `hidden()` (what happened while the tab was hidden), `film()` / `strobe()` (pictures as PNG data URLs).
 */
import type { ControlInputs, PlayerCommands } from '@/core/contracts/controls';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimEvent, SimSnapshot } from '@/core/contracts/sim';
import type { NetProbe } from '@/core/contracts/testApi';
import { fetchDefSource } from '@/core/defs/fetchSource';
import { loadDefs } from '@/core/defs/loader';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { startWorker } from '@/core/pageWorker';
import { installTestApi } from '@/core/testing/testApi';
import { ClientLink } from '@/client/link';
import { createNetStores, KEEP_ALIVE_WORKER_SOURCE, NetSession, workerScheduler, type NetStats } from '@/client/net';
import { planBodiesOf, workerProvider, type PlanningStats } from '@/client/planning';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { injectTransport, roundTripProfile, type Scheduler } from '@/net';
import { createMissionPilot } from '@/pilot';
import { buildSurfaceTargets } from '@/sim/nav';
import { smoothGround } from './ground';
import { runIdentity, type IdentityReport } from './identity';
import { PortTransport } from './link';
import type { FromServer, ToServer } from './server.worker';

const params = new URLSearchParams(location.search);
const mode = (params.get('mode') ?? 'landing') as 'landing' | 'ascent' | 'burn' | 'identity';
const rtt = Number(params.get('rtt') ?? 150);
const stalls = params.get('stalls') === '1';
const drain = params.get('drain') !== '0';
const height = Number(params.get('height') ?? 30);
const sink = Number(params.get('sink') ?? 2);
const testApi = installTestApi({ kind: 'lab', name: 'net', scenarioId: `net-${mode}` });
const wall = (): number => performance.timeOrigin + performance.now();

interface DrawnFrame {
  /** Wall clock of the frame, ms, and the tick it drew. */
  wallMs: number;
  tick: number;
  /** The pilot's craft: its lowest point above the ground, m, and its origin above it (what the server's record states); its parts; vessels and parts in view. */
  altitude: number;
  origin: number;
  ownParts: number;
  vessels: number;
  parts: number;
  /** The session's lead and drain, ms, and the events this frame's snapshot carried. */
  leadMs: number;
  drainMs: number;
  events: SimEvent['type'][];
  /** The picture stands before a foreseen outcome of the pilot's craft (`NetStats.foreseen.standing`). */
  standing: boolean;
}

interface LandingReport {
  rttMs: number;
  drain: boolean;
  /** The frames from two and a half seconds before the first break was shown to 0.7 s after it. */
  frames: DrawnFrame[];
  /** The first frame that showed a threshold outcome, and the tick and wall time of the server's first one. */
  shownAtMs: number | null;
  serverBrokeAtMs: number | null;
  serverBrokeTick: number | null;
  /** The rate of the picture (ticks drawn a second, as a share of real time) over every 200 ms of the window, oldest first. */
  rates: { fromMs: number; rate: number }[];
  /** The largest step of the pilot's craft between two frames, m, and its altitude in the frame before the break was shown. */
  largestStep: number;
  altitudeBeforeBreak: number;
  /** Frames in which the craft was drawn whole after the server had broken it. */
  wholeAfterBreakMs: number;
  server: { tick: number; wallMs: number; altitude: number; parts: number }[];
}

interface HiddenReport {
  /** Every change of `document.visibilityState`, with the wall clock. */
  visibility: { wallMs: number; state: string }[];
  /** Animation frames and session timers that ran while the document was hidden, and the longest gap between two timers, ms. */
  framesWhileHidden: number;
  timersWhileHidden: number;
  longestTimerGapMs: number;
  /** Every state of the link, with the wall clock; sockets opened; islands entered; resyncs asked. */
  link: { wallMs: number; state: string }[];
  sockets: number;
  enters: number;
  resyncs: number;
}

interface NetLab {
  mode: string;
  ready: boolean;
  phase: string;
  /** The steps of the boot as each was reached, with the ms since the page's time origin (`step`): a load that does not come up says where it stands. */
  boot: string[];
  vesselId: string | null;
  flightSeconds: number;
  net(): (NetStats & { planning: PlanningStats; bytesIn: number; bytesOut: number; frames: number; frameMs: { p50: number; p99: number; max: number } }) | null;
  landing(): LandingReport | null;
  /** The pilot's craft now, as the session states it at its tick. */
  flight(): { altitudeAsl: number; verticalSpeed: number; thrust: number; activeVesselId: string | null } | null;
  hidden(): HiddenReport;
  server(): Promise<Extract<FromServer, { type: 'truth' }>>;
  film(): string | null;
  strobe(): string | null;
  identity: IdentityReport | null;
  /** Ask the planning service once for the pilot's patches (the worker provider), and say how long the page's thread was held. */
  plan(): Promise<{ patches: number; mainThreadMaxMs: number }>;
}

declare global {
  interface Window {
    __netLab?: NetLab;
  }
}

const levers = (throttle: number): ControlInputs => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle });

function scenarioOf(defs: DefLibrary): ScenarioDef {
  if (mode === 'ascent') return { ...defs.scenarios['lunar-direct']!, id: 'lab-ascent', milestones: [] };
  const base = defs.scenarios['qa-powered-descent']!;
  if (base.start.kind !== 'state') throw new Error('scenarios/qa-powered-descent.json does not start from a state');
  if (mode === 'burn') {
    const entry = defs.scenarios['qa-entry']!;
    const bodyId = entry.start.kind === 'state' ? entry.start.bodyId : base.start.bodyId;
    const body = defs.bodies[bodyId]!;
    const r = body.radius + 400_000;
    return { ...base, id: 'lab-burn', milestones: [], start: { kind: 'state', bodyId, r: [r, 0, 0], v: [0, Math.sqrt(body.mu / r), 0], attitude: 'prograde' } };
  }
  const bodyId = base.start.bodyId;
  return { ...base, id: 'lab-landing', milestones: [], start: { kind: 'state', bodyId, r: [0, 0, defs.bodies[bodyId]!.radius + height], v: [0, 0, -sink], attitude: 'radialOut' } };
}

const BREAKS: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['partDestroyed', 'jointBroken', 'explosion', 'crewLost']);

async function boot(): Promise<void> {
  const canvas = document.getElementById('viewport') as HTMLCanvasElement;
  const info = document.getElementById('info') as HTMLDivElement;
  canvas.width = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio));
  canvas.height = Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio));
  const ctx = canvas.getContext('2d')!;
  const lab: NetLab = {
    mode,
    ready: false,
    phase: 'boot',
    boot: [],
    vesselId: null,
    flightSeconds: 0,
    net: () => null,
    landing: () => null,
    flight: () => null,
    hidden: () => ({ visibility: [], framesWhileHidden: 0, timersWhileHidden: 0, longestTimerGapMs: 0, link: [], sockets: 0, enters: 0, resyncs: 0 }),
    server: () => Promise.reject(new Error('no server')),
    film: () => null,
    strobe: () => null,
    identity: null,
    plan: () => Promise.reject(new Error('no session')),
  };
  window.__netLab = lab;
  /**
   * A STEP OF THE BOOT WITH A DEADLINE. Three loads of ten behind latency never came up and said nothing for
   * four minutes (`window.__test.ready` did not settle: the session waited for a seat that was in its island's
   * queue, `NetSession.towardsSeat`). A step that does not end in `BOOT_STEP_MS` now fails the boot with its
   * name, the steps before it and what `state` says of the session, so the page reports instead of hanging.
   */
  const BOOT_STEP_MS = 30_000;
  const step = async <T>(name: string, work: Promise<T>, state: () => string = () => ''): Promise<T> => {
    let timer = 0;
    const late = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(`the boot stands at "${name}" after ${BOOT_STEP_MS / 1000} s (reached: ${lab.boot.join(', ') || 'nothing'})${state() ? `; ${state()}` : ''}`)), BOOT_STEP_MS);
    });
    try {
      const out = await Promise.race([work, late]);
      lab.boot.push(`${name} ${performance.now().toFixed(0)}`);
      return out;
    } finally {
      window.clearTimeout(timer);
    }
  };

  if (mode === 'identity') {
    lab.identity = await runIdentity((text) => (info.textContent = text));
    lab.phase = 'identity';
    lab.ready = true;
    testApi.frameDone();
    return;
  }

  const base = await step('the library', loadDefs(fetchDefSource()));
  const scenario = scenarioOf(base);
  const defs: DefLibrary = { ...base, scenarios: { ...base.scenarios, [scenario.id]: scenario } };

  // ---- the server half, in its worker
  const server = new Worker(new URL('./server.worker.ts', import.meta.url), { type: 'module' });
  const say = (m: ToServer, transfer: Transferable[] = []): void => server.postMessage(m, transfer);
  const waits = new Map<number, (m: FromServer) => void>();
  let nextAsk = 1;
  let onReady: ((m: Extract<FromServer, { type: 'ready' }>) => void) | null = null;
  server.onmessage = (event: MessageEvent<FromServer>) => {
    const m = event.data;
    if (m.type === 'failed') testApi.reportError(`the server worker: ${m.message}`);
    else if (m.type === 'ready') onReady?.(m);
    else {
      waits.get(m.id)?.(m);
      waits.delete(m.id);
    }
  };
  const ask = <T extends FromServer>(make: (id: number) => ToServer): Promise<T> =>
    new Promise<T>((resolve) => {
      const id = nextAsk++;
      waits.set(id, (m) => resolve(m as T));
      say(make(id));
    });
  const ready = await step(
    'the server worker',
    new Promise<Extract<FromServer, { type: 'ready' }>>((resolve) => {
      onReady = resolve;
      say({ type: 'boot', scenarios: [scenario], epoch: scenario.id });
    }),
  );

  // ---- the session: its timers in the keep-alive worker, its planning in the planning worker, its link a port
  const hidden: HiddenReport = { visibility: [{ wallMs: wall(), state: document.visibilityState }], framesWhileHidden: 0, timersWhileHidden: 0, longestTimerGapMs: 0, link: [], sockets: 0, enters: 0, resyncs: 0 };
  document.addEventListener('visibilitychange', () => hidden.visibility.push({ wallMs: wall(), state: document.visibilityState }));
  const keepAlive = new Worker(URL.createObjectURL(new Blob([KEEP_ALIVE_WORKER_SOURCE], { type: 'text/javascript' })));
  const timers = workerScheduler(keepAlive, () => performance.now());
  let lastTimerAt = performance.now();
  const scheduler: Scheduler = {
    now: () => timers.now(),
    clearTimer: (handle) => timers.clearTimer(handle),
    setTimer: (delayMs, fn) =>
      timers.setTimer(delayMs, () => {
        if (document.visibilityState === 'hidden') {
          hidden.timersWhileHidden++;
          hidden.longestTimerGapMs = Math.max(hidden.longestTimerGapMs, performance.now() - lastTimerAt);
        }
        lastTimerAt = performance.now();
        fn();
      }),
  };
  const sockets: PortTransport[] = [];
  const planner = workerProvider(startWorker((Worker) => new Worker(new URL('../../src/client/planning/worker.ts', import.meta.url), { type: 'module' })), planBodiesOf(defs));
  const link = new ClientLink({
    scheduler,
    connect: () => {
      const channel = new MessageChannel();
      say({ type: 'connect', port: channel.port1 }, [channel.port1]);
      const port = new PortTransport(channel.port2);
      sockets.push(port);
      hidden.sockets = sockets.length;
      return injectTransport(port, roundTripProfile(rtt, stalls ? { stallChance: 0.05, stallMs: 200, seed: 3 } : { seed: 3 }), scheduler);
    },
    identity: { accountId: 'ann', sign: () => new Uint8Array([1, 2, 3, 4]) },
    build: ready.build,
    defsHash: ready.defsHash,
    random: Math.random,
    stores: createNetStores(),
  });
  const session = new NetSession({
    link,
    defs,
    terrain: smoothGround(defs),
    countBytes: true,
    // (`drain=0`: the picture as it was before either rule, the comparison: it keeps its lead under a watch AND flies through a foreseen outcome.)
    drainUnderWatch: drain,
    holdForeseen: drain,
    planning: { local: planner, now: () => performance.now() },
  });
  session.stores.link.subscribe(() => hidden.link.push({ wallMs: wall(), state: session.stores.link.get().state }));
  link.start();
  // THE CRAFT IS ENTERED WHEN THE SESSION IS ONLINE (the handshake and the first time sync done), and the seat asked
  // for at once: a craft that is entered falling comes to the ground whoever sits in it, and a handshake behind
  // 300 ms would otherwise take a part of the fall this page exists to show.
  /** What the session holds, for a step that does not end. */
  const held = (): string => {
    const s = session.netStats();
    const island = session.replica.island;
    return `link ${JSON.stringify(session.stores.link.get().state)}, sockets ${sockets.length}, messages ${JSON.stringify(s.messages)}, islands entered ${s.enters}, ${island ? `the replica's island at tick ${island.tick} with ${island.members.length} member(s), the pilot's seat ${island.seatOf('ann') ? 'in it' : 'not in it'}` : 'no island'}`;
  };
  await step(
    'online',
    new Promise<void>((resolve) => {
      const online = (): boolean => session.stores.link.get().state === 'online';
      if (online()) resolve();
      else {
        const off = session.stores.link.subscribe(() => {
          if (!online()) return;
          off();
          resolve();
        });
      }
    }),
    held,
  );
  const craft = await step('the craft', ask<Extract<FromServer, { type: 'craft' }>>((id) => ({ type: 'craft', id, scenarioId: scenario.id, owner: 'ann', name: 'Alpha', seated: scenario.start.kind === 'pad' })), held);
  lab.vesselId = craft.vesselId;
  lab.server = () => ask<Extract<FromServer, { type: 'truth' }>>((id) => ({ type: 'truth', id, vesselId: craft.vesselId }));
  const seat = await step('the seat', session.universe.attach(craft.vesselId), held);
  if (!seat.ok) throw new Error(`the seat was refused: ${seat.reason}`);
  await step('ready', session.ready, held);
  session.setFlight({ surfaceTargets: buildSurfaceTargets(defs, scenario), liftoffUt: scenario.start.kind === 'pad' ? null : scenario.startUt });

  // ---- the pilot
  const mission = mode === 'ascent' ? createMissionPilot(defs, scenario, { physicsWarp: false }) : null;
  let turns = 0;
  let prevUt = session.peek().simUt;
  const pilot = (s: SimSnapshot, commands: PlayerCommands): ControlInputs | null => {
    turns++;
    if (mission) {
      if (mission.failure !== null) return null;
      const c = mission.update(s, commands, s.simUt - prevUt);
      prevUt = s.simUt;
      lab.phase = mission.phase;
      return c;
    }
    if (mode === 'burn') return levers(1);
    if (turns === 20) commands.toggleLegs();
    return levers(0);
  };

  // ---- the view: the vertical plane through the pilot's craft as it stood in the first frame
  const first = session.peek();
  const own0 = first.vessels.find((v) => v.id === first.activeVesselId)!;
  const up = v3.normalize(own0.r);
  const east = v3.normalize(v3.cross(Math.abs(up.z) > 0.9 ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 1 }, up));
  const radius = defs.bodies[own0.bodyId]!.radius;
  const anchor = v3.clone(own0.r);
  // (A landing is looked at over its last two seconds: 30 m of height fill the picture, the craft comes in from above.)
  const span = mode === 'landing' ? 30 : 90;
  const view = { scale: (canvas.height * 0.82) / span, groundY: canvas.height * 0.9, cx: canvas.width * 0.5, follow: mode !== 'landing' };
  /** A point about the body in the plane: metres east of the anchor, metres above the ground (or above the anchor's height when the view follows the craft). */
  const plane = (p: Vec3, floor: number): { x: number; y: number } => ({ x: v3.dot(v3.sub(p, anchor), east), y: v3.dot(p, up) - floor });
  type Bar = { ax: number; ay: number; bx: number; by: number; w: number; own: boolean };
  const barsOf = (s: SimSnapshot): { bars: Bar[]; lowest: number; ownParts: number; parts: number } => {
    const bars: Bar[] = [];
    let lowest = Infinity;
    let ownParts = 0;
    let parts = 0;
    const focus = s.vessels.find((v) => v.id === (s.activeVesselId ?? lab.vesselId));
    const floor = view.follow && focus ? v3.dot(focus.r, up) - span * 0.45 : radius;
    for (const v of s.vessels) {
      if (v.bodyId !== own0.bodyId) continue;
      const own = v.id === lab.vesselId;
      for (const part of v.parts) {
        const def = defs.parts[part.def];
        if (!def) continue;
        parts++;
        if (own) ownParts++;
        const centre = v3.add(v.r, quat.rotate(v.q, part.localPos));
        const axis = quat.rotate(v.q, quat.rotate(part.localRot, { x: 0, y: 1, z: 0 }));
        const a = plane(v3.add(centre, v3.scale(axis, def.bounds.yMin)), floor);
        const b = plane(v3.add(centre, v3.scale(axis, def.bounds.yMax)), floor);
        bars.push({ ax: a.x, ay: a.y, bx: b.x, by: b.y, w: 2 * def.bounds.radius, own });
        if (own) lowest = Math.min(lowest, v3.dot(v3.add(centre, v3.scale(axis, def.bounds.yMin)), up) - radius, v3.dot(v3.add(centre, v3.scale(axis, def.bounds.yMax)), up) - radius);
      }
    }
    return { bars, lowest, ownParts, parts };
  };
  const paint = (g: CanvasRenderingContext2D, bars: readonly Bar[], sx: number, sy: number, scale: number, alpha: number): void => {
    g.lineCap = 'butt';
    for (const b of bars) {
      g.strokeStyle = b.own ? `rgba(214,222,236,${alpha})` : `rgba(240,168,72,${alpha})`;
      g.lineWidth = Math.max(1, b.w * scale);
      g.beginPath();
      g.moveTo(sx + b.ax * scale, sy - b.ay * scale);
      g.lineTo(sx + b.bx * scale, sy - b.by * scale);
      g.stroke();
    }
  };

  // ---- what was drawn, frame by frame; the film of the last seconds; the server's own record
  const frames: DrawnFrame[] = [];
  const bars: { wallMs: number; bars: Bar[] }[] = [];
  const film = document.getElementById('film') as HTMLCanvasElement;
  const strobe = document.getElementById('strobe') as HTMLCanvasElement;
  const THUMB = { w: 256, h: 144, cols: 10 };
  const thumbs: { wallMs: number; image: ImageBitmap }[] = [];
  const truth: { tick: number; wallMs: number; altitude: number; parts: number }[] = [];
  let serverEvents: Extract<FromServer, { type: 'truth' }>['events'] = [];
  let shownAtMs: number | null = null;
  let landing: LandingReport | null = null;
  const recent: { at: number; text: string }[] = [];
  const frameMs: number[] = [];
  let polling = false;
  const poll = (): void => {
    if (polling || mode !== 'landing' || landing) return;
    polling = true;
    void lab.server().then((t) => {
      polling = false;
      if (t.vessel) truth.push({ tick: t.tick, wallMs: t.wallMs, altitude: t.vessel.altitude, parts: t.vessel.parts });
      serverEvents = t.events;
    });
  };

  const finishLanding = (): void => {
    const from = shownAtMs! - 2500;
    const win = frames.filter((f) => f.wallMs >= from);
    const broke = serverEvents.find((e) => BREAKS.has(e.type)) ?? null;
    const rates: { fromMs: number; rate: number }[] = [];
    for (let t = from; t + 200 <= shownAtMs! + 700; t += 200) {
      const inside = win.filter((f) => f.wallMs >= t && f.wallMs < t + 200);
      if (inside.length < 2) continue;
      const a = inside[0]!;
      const b = inside[inside.length - 1]!;
      rates.push({ fromMs: Math.round(t - shownAtMs!), rate: (b.tick - a.tick) / TICKS_PER_SECOND / ((b.wallMs - a.wallMs) / 1000) });
    }
    let largestStep = 0;
    for (let i = 1; i < win.length; i++) if (win[i]!.wallMs <= shownAtMs!) largestStep = Math.max(largestStep, Math.abs(win[i]!.altitude - win[i - 1]!.altitude));
    const before = win.filter((f) => f.wallMs < shownAtMs!);
    const whole = broke ? win.filter((f) => f.wallMs >= broke.wallMs && f.wallMs < shownAtMs!) : [];
    landing = {
      rttMs: rtt,
      drain,
      frames: win,
      shownAtMs,
      serverBrokeAtMs: broke ? broke.wallMs : null,
      serverBrokeTick: broke ? broke.tick : null,
      rates,
      largestStep,
      altitudeBeforeBreak: before.length ? before[before.length - 1]!.altitude : NaN,
      wholeAfterBreakMs: whole.length ? shownAtMs! - whole[0]!.wallMs : 0,
      server: truth.filter((t) => t.wallMs >= from),
    };
    // The film: every second frame of the window as it was on the canvas.
    const shots = thumbs.filter((t) => t.wallMs >= shownAtMs! - 2000);
    film.width = THUMB.w * THUMB.cols;
    film.height = THUMB.h * Math.ceil(shots.length / THUMB.cols);
    const fg = film.getContext('2d')!;
    fg.fillStyle = '#05070b';
    fg.fillRect(0, 0, film.width, film.height);
    fg.font = '12px ui-monospace, Consolas, monospace';
    shots.forEach((shot, i) => {
      const x = (i % THUMB.cols) * THUMB.w;
      const y = Math.floor(i / THUMB.cols) * THUMB.h;
      fg.drawImage(shot.image, x, y, THUMB.w, THUMB.h);
      fg.fillStyle = shot.wallMs >= shownAtMs! ? '#ffd24a' : '#8fa0bd';
      fg.fillText(`${Math.round(shot.wallMs - shownAtMs!)} ms`, x + 6, y + 14);
      fg.strokeStyle = '#1c2533';
      fg.strokeRect(x + 0.5, y + 0.5, THUMB.w - 1, THUMB.h - 1);
    });
    // The strobe: the craft as it was drawn in every frame, laid out along time; the server's own altitude as points.
    strobe.width = 1600;
    strobe.height = 900;
    const sg = strobe.getContext('2d')!;
    sg.fillStyle = '#05070b';
    sg.fillRect(0, 0, strobe.width, strobe.height);
    const t0 = shownAtMs! - 2500;
    const xOf = (ms: number): number => 60 + ((ms - t0) / 3200) * (strobe.width - 100);
    const top = Math.max(8, ...win.filter((f) => Number.isFinite(f.altitude)).map((f) => f.altitude)) * 1.15 + 6;
    const sc = (strobe.height - 120) / top;
    const gy = strobe.height - 60;
    sg.strokeStyle = '#3b4a63';
    sg.lineWidth = 1;
    sg.beginPath();
    sg.moveTo(40, gy);
    sg.lineTo(strobe.width - 20, gy);
    sg.stroke();
    sg.font = '14px ui-monospace, Consolas, monospace';
    sg.fillStyle = '#8fa0bd';
    for (let ms = -2500; ms <= 700; ms += 500) {
      sg.fillText(`${ms} ms`, xOf(shownAtMs! + ms) - 22, gy + 24);
      sg.fillRect(xOf(shownAtMs! + ms), gy, 1, 6);
    }
    for (let m = 0; m <= top; m += 5) sg.fillText(`${m} m`, 8, gy - m * sc + 4);
    // (The craft as it was drawn, one frame in every 200 ms, at 0.6 of its width so that the pictures stand apart.)
    let nextAt = t0;
    for (const b of bars) {
      if (b.wallMs < nextAt) continue;
      nextAt = b.wallMs + 200;
      paint(sg, b.bars.map((x) => ({ ...x, ax: x.ax * 0.6, bx: x.bx * 0.6, w: x.w * 0.6 })), xOf(b.wallMs), gy, sc, 0.9);
    }
    // (The origin of the craft as drawn, a blue mark a frame; the server's own, red: the two are compared like for like.)
    sg.fillStyle = '#4ab4ff';
    for (const f of win) if (Number.isFinite(f.origin)) sg.fillRect(xOf(f.wallMs) - 1, gy - f.origin * sc - 1, 3, 3);
    sg.fillStyle = '#ff5a4a';
    for (const t of landing.server) sg.fillRect(xOf(t.wallMs) - 2, gy - t.altitude * sc - 2, 4, 4);
    if (broke) {
      sg.fillRect(xOf(broke.wallMs), 40, 1, gy - 40);
      sg.fillText('the server broke it', xOf(broke.wallMs) - 150, 34);
    }
    sg.fillStyle = '#ffd24a';
    sg.fillRect(xOf(shownAtMs!), 60, 1, gy - 60);
    sg.fillText('the break is shown', xOf(shownAtMs!) + 6, 54);
    // (Where the picture STOOD before a foreseen outcome: a green bar under the ground line, a frame wide each.)
    const stood = win.filter((f) => f.standing);
    sg.fillStyle = '#5fd38a';
    for (const f of stood) sg.fillRect(xOf(f.wallMs) - 2, gy + 34, 6, 8);
    if (stood.length > 0) sg.fillText(`the picture stands (${Math.round(stood[stood.length - 1]!.wallMs - stood[0]!.wallMs + 1000 / 60)} ms)`, Math.max(60, xOf(stood[0]!.wallMs) - 250), gy + 58);
    sg.fillStyle = '#cfd6e4';
    sg.fillText(`hard landing, round trip ${rtt} ms, drain ${drain ? 'on' : 'off'}: the craft as drawn in every frame (white), the server's own lowest point (red)`, 60, 18);
    lab.film = () => film.toDataURL('image/png');
    lab.strobe = () => strobe.toDataURL('image/png');
    lab.phase = 'landed';
  };

  let last = performance.now();
  let flightFrom: number | null = null;
  let loop: (now: number) => void = () => undefined;
  const frame = (now: number): void => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (document.visibilityState === 'hidden') hidden.framesWhileHidden++;
    const t0 = performance.now();
    session.advance(dt, () => {
      const c = pilot(session.peek(), session.commands);
      if (c) session.setControls(c);
    });
    const snap = session.snapshot();
    frameMs.push(performance.now() - t0);
    if (frameMs.length > 20_000) frameMs.splice(0, 10_000);
    const stats = session.netStats();
    const drawn = barsOf(snap);
    const at = wall();
    const shown = snap.events.map((e) => e.type);
    for (const e of snap.events) if (e.type !== 'rcsPulse' && e.type !== 'commandResult') recent.push({ at, text: e.type });
    while (recent.length > 0 && at - recent[0]!.at > 2500) recent.shift();
    const ownNow = snap.vessels.find((v) => v.id === lab.vesselId);
    frames.push({ wallMs: at, tick: snap.time.myTick, altitude: drawn.lowest, origin: ownNow ? v3.len(ownNow.r) - radius : NaN, ownParts: drawn.ownParts, vessels: snap.vessels.length, parts: drawn.parts, leadMs: stats.leadMs, drainMs: stats.drainMs, events: shown, standing: stats.foreseen.standing });
    if (frames.length > 40_000) frames.splice(0, 20_000);
    flightFrom ??= at;
    lab.flightSeconds = (at - flightFrom) / 1000;

    // The picture.
    ctx.fillStyle = '#05070b';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!view.follow) {
      ctx.fillStyle = '#141b27';
      ctx.fillRect(0, view.groundY, canvas.width, canvas.height - view.groundY);
      ctx.strokeStyle = '#5b6b86';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, view.groundY);
      ctx.lineTo(canvas.width, view.groundY);
      ctx.stroke();
    }
    paint(ctx, drawn.bars, view.cx, view.groundY, view.scale, 1);
    ctx.fillStyle = '#ffd24a';
    ctx.font = `${Math.round(15 * devicePixelRatio)}px ui-monospace, Consolas, monospace`;
    recent.forEach((r, i) => ctx.fillText(r.text, canvas.width - 260 * devicePixelRatio, (40 + 20 * i) * devicePixelRatio));
    const r = snap.readouts;
    info.textContent =
      `net lab: ${mode}   round trip ${rtt} ms${stalls ? ' with stalls' : ''}   drain ${drain ? 'on' : 'off'}   link ${session.stores.link.get().state}   ${lab.phase}\n` +
      `lowest point ${Number.isFinite(drawn.lowest) ? drawn.lowest.toFixed(2) : '-'} m   vertical ${r.verticalSpeed.toFixed(2)} m/s   parts ${drawn.ownParts} (${drawn.parts} in view, ${snap.vessels.length} vessels)\n` +
      `rtt ${stats.rttMs === null ? '-' : stats.rttMs.toFixed(0)} ms   lead ${stats.leadMs.toFixed(0)} ms   drain ${stats.drainMs.toFixed(0)} ms   margin ${stats.inputMarginMs === null ? '-' : stats.inputMarginMs.toFixed(0)} ms   corrections ${stats.corrections.count}   reversals ${stats.reversals}   stood ${stats.foreseen.stands}x ${stats.foreseen.stoodMs.toFixed(0)} ms${stats.foreseen.standing ? ' STANDING' : ''}`;

    if (mode === 'landing' && !landing) {
      bars.push({ wallMs: at, bars: drawn.bars });
      if (bars.length > 600) bars.shift();
      if (frames.length % 2 === 0) {
        void createImageBitmap(canvas, { resizeWidth: THUMB.w, resizeHeight: THUMB.h, resizeQuality: 'medium' }).then((image) => {
          thumbs.push({ wallMs: at, image });
          if (thumbs.length > 110) thumbs.shift()!.image.close();
        });
      }
      if (frames.length % 3 === 0) poll();
      if (shownAtMs === null && shown.some((t) => BREAKS.has(t))) {
        shownAtMs = at;
        lab.phase = 'broken';
      }
      if (shownAtMs !== null && at - shownAtMs > 900) {
        polling = false;
        void lab.server().then((t) => {
          serverEvents = t.events;
          finishLanding();
        });
        landing = { rttMs: rtt, drain, frames: [], shownAtMs, serverBrokeAtMs: null, serverBrokeTick: null, rates: [], largestStep: 0, altitudeBeforeBreak: NaN, wholeAfterBreakMs: 0, server: [] };
      }
    }
    testApi.frameDone();
    requestAnimationFrame(loop);
  };

  const probe = (): NetProbe => {
    const stats = session.netStats();
    const own = session.correctionLog.reduce((m, c) => Math.max(m, c.own), 0);
    return { link: session.stores.link.get(), time: session.peek().time, corrections: stats.corrections.count, reversals: stats.reversals, maxCorrection: own, bytesIn: sockets.reduce((n, s) => n + s.bytesIn, 0), bytesOut: sockets.reduce((n, s) => n + s.bytesOut, 0) };
  };
  testApi.extend({ sessionKind: () => 'net', net: probe, state: () => structuredClone(session.peek()) });
  lab.net = () => {
    const sorted = [...frameMs].sort((a, b) => a - b);
    const p = probe();
    return { ...session.netStats(), planning: session.planning.stats, bytesIn: p.bytesIn, bytesOut: p.bytesOut, frames: frames.length, frameMs: { p50: sorted[sorted.length >> 1] ?? 0, p99: sorted[Math.floor(0.99 * sorted.length)] ?? 0, max: sorted[sorted.length - 1] ?? 0 } };
  };
  lab.flight = () => {
    const s = session.peek();
    const own = s.vessels.find((v) => v.id === lab.vesselId);
    return { altitudeAsl: s.readouts.altitudeAsl, verticalSpeed: s.readouts.verticalSpeed, thrust: own ? own.thrust : 0, activeVesselId: s.activeVesselId };
  };
  lab.landing = () => (landing && landing.frames.length > 0 ? landing : null);
  lab.hidden = () => {
    const stats = session.netStats();
    return { ...hidden, enters: stats.enters, resyncs: stats.resyncsAsked };
  };
  lab.plan = async () => {
    const s = session.peek();
    const own = s.vessels.find((v) => v.id === s.activeVesselId)!;
    const before = session.planning.stats.mainThread.maxMs;
    const patches = await session.planning.predictPatches({ vesselId: own.id, vesselRevision: own.revision, target: null, targetRevision: 0 });
    return { patches: patches.current.length + patches.planned.length, mainThreadMaxMs: Math.max(before, session.planning.stats.mainThread.maxMs) };
  };
  lab.phase = 'flying';
  lab.ready = true;
  // (A frame that throws ends the loop: the page says so instead of standing still.)
  const guarded = (now: number): void => {
    try {
      frame(now);
    } catch (e) {
      testApi.reportError(`a frame threw: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      throw e;
    }
  };
  loop = guarded;
  requestAnimationFrame(guarded);
  await step('the first frames', testApi.api.waitFrames(2), held);
}

boot().then(
  () => testApi.markReady(true),
  (err: unknown) => {
    testApi.reportError(err instanceof Error ? (err.stack ?? err.message) : String(err));
    testApi.markReady(false);
  },
);
