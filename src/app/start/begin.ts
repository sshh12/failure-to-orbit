/**
 * FROM THE PAGE TO THE FLIGHT: what stands on the page before the scene does, in which order the scene is started behind it,
 * when the player may see it and when the ship is theirs.
 *
 * THE MENU PATH: the menu stands on the page before the program is here (menuEntry.ts), and is joined at once; everything
 * else loads behind it, with its progress on the title's status line. The features the title's picture is drawn
 * with - terrain, ocean, sky, atmosphere - start before the first frame, side by side, and that frame waits for the
 * pipelines it draws with alone; the craft, the pads, the effects, the cabin and the map start behind it, one at a time with
 * a frame between two, and a ship waits for all of them; somebody on the way to stand at a place stands there first. THE DIRECT
 * PATH starts every feature before its first frame, one after the other, behind the loading screen (firstPicture.ts), and flies
 * its scenario when that has gone.
 *
 * Without this part the features start one after the other and the scenario is flown as it is, with nothing held for it.
 */
import type { CameraState, RenderFeature } from '@/core/contracts/render';
import { ROLLED_BACK } from '@/client/net';
import { firmSpotOf } from '@/core/packs';
import { followedVesselOf } from '@/core/access/snapshotAccess';
import { buildAudioListener, buildLodObservers } from '@/camera';
import type { TerrainAuthority } from '@/terrain';
import { afterJobs } from '../afterJobs';
import { groundOf, pageRows, placeRows, wholeGround, type ArrivalSources, type Place } from '../arrivalTable';
import { MAX_FRAME_SECONDS, type GameCore, type GameFrame, type GamePart, type GameScene } from '../gamePart';
import type { HomeHeights } from '../homeHeights';
import { createLaunchRehearsal, type LaunchRehearsal, type LaunchRehearsalReport } from '../launchRehearsal';
import { createPlacesAhead } from '../load';
import { createMenuHost } from '../menuScene';
import { stageStarts, type StagedStart } from '../stagedStart';
import { keyPipeline, titlePicturePipeline } from '../startStages';
import { createBootLog, type BootTimeline, type LongInterval } from './bootLog';
import type { FirmGround } from './firmGround';
import { createFirstPicture, featureWords, type FirstPicture } from './firstPicture';
import { menuDeps } from './menuDeps';

/** So long the scene is held back for its picture from somebody who is on their way into it, ms. */
const PICTURE_PATIENCE_MS = 1500;
/** So long the craft and the buildings are held back for somebody on the way to stand there, who on a slow processor would wait for their making, ms. */
const LANDING_FIRST_MS = 3000;

export interface Begin extends GamePart {
  /** The height authority exists (menu path): what waits for it is asked for. */
  groundIn(terrain: TerrainAuthority, heights: HomeHeights, firm: FirmGround): void;
  rendererMade(): void;
  /** The page's own universe is made: Practice is that session from here. */
  sessionMade(scene: GameScene): void;
  /** Begin the features' starts; resolves when those the first frame needs are over. */
  start(): Promise<void>;
  /** Then the graphics profile and the pipelines of the first frame. */
  warm(): Promise<void>;
  /** The loop draws from here on. */
  loopBegins(): void;

  /** At the beginning of a frame: the display's interval that ended with it. */
  interval(now: number, ms: number): void;
  /** Before the simulation moves: a craft of the shared universe whose pilot has arrived in the seat flies from this frame on. */
  join(f: GameFrame): void;
  /** After it has moved: the menu's camera, and what it shows in place of the flight. */
  present(f: GameFrame): void;
  /** After the picture was drawn: what the page asks for next. */
  drawn(): void;
  /** The shell's own frame. */
  shell(f: GameFrame): void;
  /** The loading screen, and the starts behind the first frame. */
  frame(f: GameFrame): void;
  /** The frame's own work is over. */
  ended(functionMs: number): void;
  /** And there may be room for what waits for a frame. */
  spare(functionMs: number): void;

  /** Ids of the features whose start is not over yet. */
  starting(): string[];
  /** What still loads behind the picture: features that have not started or are not idle, the models, the home bodies' heights. */
  arriving(): string[];
  busy(): string[];
  readonly warmMs: number;
  timeline(): BootTimeline;
  longIntervals(): LongInterval[];
  rehearsal(): LaunchRehearsalReport | null;
}

export function createBegin(g: GameCore): Begin {
  const { deps, link } = g;
  const { defs, settings, reportError, loading, arrivals, delivery, memory, menu: page } = deps;

  let scene: GameScene | null = null;
  const theScene = (): GameScene => {
    if (!scene) throw new Error('the game has no scene yet');
    return scene;
  };

  // WHAT THE PAGE ASKS FOR, AND WHEN: the one table (arrivals.ts, arrivalTable.ts).
  let haveGround: (ground: Awaited<ArrivalSources['ground']>) => void = () => undefined;
  let firm: FirmGround | null = null;
  const sources: ArrivalSources = {
    defs,
    delivery,
    ground: new Promise((resolve) => (haveGround = resolve)),
    homeBodies: g.homeBodies,
    slots: new Set(),
    features: () => g.picture!.features,
    sounds: () => theScene().audio.loadRest(),
    reportError,
  };
  const goingTo = (place: Place): void => arrivals.goTo(...placeRows(sources, place));
  if (page) arrivals.add(...pageRows(sources));
  const onTheWay = createPlacesAhead(defs, arrivals, (pad) => placeRows(sources, { vehicleId: null, ...pad }, 'ahead'));

  // ------------------------------------------------------------------------------------------- the menu
  let rehearsal: LaunchRehearsal | null = null;
  let starts: StagedStart | null = null;
  /** The features' starts are over and what a craft and its pad are drawn with is compiled (once so, it stays so). */
  let compiled = false;
  /**
   * What the title's picture still waited for when a player went on without it: the planet's files may be a minute away, or not to be
   * had. It starts whenever they come; nobody and no craft waits for it.
   */
  let late: ReadonlySet<string> = new Set();
  const allStarted = (): boolean => starts !== null && starts.starting().every((id) => late.has(id));
  const drawable = (): boolean => {
    compiled ||= allStarted() && !(g.picture?.work.shaders.compilingOnly(keyPipeline) ?? false);
    return compiled;
  };
  /** The shell is ticked by a loop of its own until the frame loop exists. */
  let shellTicking = false;
  /** Since when a player waits for the scene, by the page's clock; null: nobody does. */
  let waitsSince: number | null = null;
  let goOn: () => void = () => undefined;
  /** Somebody has waited for the title's picture for as long as they should. */
  const waitedEnough = new Promise<void>((resolve) => (goOn = resolve));
  if (page) {
    const menu = createMenuHost(menuDeps(g, page.entry, { scene: () => scene, goingTo, standingAt: (place) => void sources.ground.then((ground) => ground.firm.ask(firmSpotOf(defs, place))), drawable, flightBegins: () => rehearsal?.end() }));
    g.menu = menu;
    shellTicking = true;
    let lastTick = performance.now();
    const tick = (now: number): void => {
      if (!shellTicking || !g.menu) return;
      g.menu.update(Math.min(MAX_FRAME_SECONDS, Math.max(0, (now - lastTick) / 1000)), false);
      lastTick = now;
      waitsSince = page.entry.waiting === null ? null : (waitsSince ?? now);
      if (waitsSince !== null && now - waitsSince > PICTURE_PATIENCE_MS) goOn();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  const playFrom = performance.now();
  if (page && g.menu) {
    page.made(g.menu);
    g.bootStep('the shell (the title is on the page, with its key)', g.from);
  }
  const log = createBootLog(g, page ? playFrom : null);
  const { timeline } = log;

  // --------------------------------------------------------------------------------- the features' starts
  /** Resolved when the next frame has been drawn (the starts behind the first frame take one between two). */
  const frameWaiters: (() => void)[] = [];
  let pipelinesPhase = 'render core · shader modules compiled';
  let warmMs = 0;
  let first: FirstPicture | null = null;

  const startOne = async (f: RenderFeature, stage: 'first' | 'behind'): Promise<void> => {
    const picture = g.picture!;
    const from = performance.now();
    const modules = picture.work.shaders.compilations().total;
    await picture.add(f);
    const c = picture.work.shaders.compilations();
    timeline.features.push({ id: f.id, package: picture.features.packageOf[f.id] ?? '', stage, from, to: performance.now(), shaderModules: c.total - modules, compilingAtEnd: c.pending });
  };
  const startBallast = async (): Promise<void> => {
    await g.picture?.addBallast();
    pipelinesPhase = 'shader modules compiled';
  };

  let behindBegun = false;
  /**
   * BEHIND THE FIRST FRAME (menu path): the features the title's picture does not show, then the ballast of a page that asked
   * for one. A ship and the turntable's craft wait for them (`drawable`). A start that fails stops the game with its word, as
   * a start before the first frame fails the boot.
   */
  const startBehind = (): void => {
    behindBegun = true;
    if (!starts || starts.complete) return;
    const from = performance.now();
    starts
      .behind()
      .then(startBallast)
      .then(
        () => void (timeline.behind = { from, to: performance.now() }),
        (e: unknown) => g.fail(`start: ${e instanceof Error ? e.message : String(e)}`, true),
      );
  };

  /** The table's turn: the craft and the pads the menu opens on, once the scene can take them; the rest in the table's order. */
  let openingAsked = false;
  const askWhatIsDue = (): void => {
    const { menu } = g;
    if (!menu) return;
    const canTake = g.picture !== null && allStarted();
    if (canTake && !openingAsked) {
      openingAsked = true;
      // (A player who has gone on has chosen, or is about to: what the shell's focus is on comes first then.)
      const moment = menu.leftTitle ? 'better' : 'controllable';
      const opening = menu.openingChoice();
      if (opening) (menu.leftTitle ? arrivals.add : arrivals.goTo)(...placeRows(sources, { vehicleId: opening.vehicleId, site: opening.site, pad: opening.pad }, moment));
      menu.turntablePads().forEach((t, i) => arrivals.add(...placeRows(sources, { vehicleId: null, ...t }, i === 0 ? moment : 'better')));
    }
    const { sim, snapshot } = theScene();
    const s = snapshot();
    const flown = menu.owns ? null : followedVesselOf(s);
    onTheWay.step(performance.now(), memory.queue.line.rate, flown ? { bodyId: flown.bodyId, latitude: s.readouts.latitude, longitude: s.readouts.longitude } : null);
    arrivals.step({ scene: canTake, calm: !loading.active && !menu.joining && !sim.held, line: link?.stores.link.get().line ?? null });
  };

  /**
   * THE LAUNCH'S REHEARSAL (menu path; launchRehearsal.ts): a scratch session launches the craft of the definitions' first
   * mission from its pad, fires its first stage and flies it past the clamps' release, a slice a frame in frames that have
   * the room - so that the player's own launch and ignition are not the first run of their code. It begins behind the title's
   * picture when the ground of its pad is in, and is given up when a flight begins first.
   */
  const makeRehearsal = (own: GameScene): LaunchRehearsal => {
    let nothingToRehearse = false;
    return createLaunchRehearsal({
      begin() {
        if (nothingToRehearse || !g.menu || loading.active) return null;
        const launch = g.menu.rehearsalLaunch();
        if (!launch) {
          nothingToRehearse = true;
          return null;
        }
        const ground = groundOf(launch.site, launch.pad);
        if (!arrivals.isIn(ground)) {
          arrivals.add(...placeRows(sources, { vehicleId: null, site: launch.site, pad: launch.pad }, 'better').filter((row) => row.what === ground));
          return null;
        }
        return own.rehearse(launch);
      },
      now: () => performance.now(),
      // (A launch's slice runs when its caller's turn ends, in promise jobs: its work has ended behind them.)
      afterJobs,
      onError: reportError,
    });
  };

  const busy = (): string[] => (starts && g.picture ? g.picture.busy(starts.started) : []);

  return {
    groundIn(terrain, heights, places) {
      firm = places;
      haveGround({ terrain, heights, firm });
    },
    rendererMade: () => log.rendererMade(),
    sessionMade(own) {
      scene = own;
      // Practice is its own server: a launch waits for the whole of the body its craft may come down on.
      page?.entry.practice.follow({ stores: own.home.stores, universe: g.menu?.withMissions(own.home.universe) ?? own.home.universe }, async () => {
        arrivals.add(wholeGround(sources, 'controllable'));
        await g.heights?.whole();
      });
    },
    start() {
      const { picture } = g;
      loading.watch('pipelines', () => {
        const c = picture?.work.shaders.compilations() ?? { pending: 0, total: 0 };
        return { detail: pipelinesPhase, done: c.total - c.pending, total: c.total };
      });
      const list = picture?.features.list ?? [];
      const words = (id: string): string => (picture ? featureWords(picture, id) : id);
      const inTitle = (f: RenderFeature): boolean => picture?.features.titlePicture.has(f.id) ?? false;
      // THE OCEAN'S NEAR SEA takes the browser seconds to create. The direct path begins it with the ocean's start, and its
      // first frame waits for it; the menu path leaves it to the ocean, behind the first frame: beside the core's lighting
      // it would slow what the title's picture waits for.
      if (!page || settings.nearSea === 'starts') picture?.features.ocean.beginNearSea();
      const from = performance.now();
      // (The terrain is begun first and replaces chunks of the core's lighting in the synchronous head of its start: when the
      // first start is over and the core warms that lighting, every chunk is there and it is created once.)
      const staged = (starts = stageStarts({
        features: list,
        isFirst: (f) => !page || inTitle(f),
        sideBySide: page !== undefined,
        turn: g.turn,
        frame: () => new Promise<void>((resolve) => frameWaiters.push(resolve)),
        onBegin(f, stage, index, of) {
          // (Side by side every start of the stage is under way at once: the row names the stage, not one of them.)
          pipelinesPhase = page && stage === 'first' ? `starting the title's picture: ${list.filter(inTitle).map((x) => words(x.id)).join(', ')} · shader modules compiled` : `starting ${words(f.id)} (${index + 1} of ${of}${stage === 'behind' ? ', behind the first frame' : ''}) · shader modules compiled`;
          loading.refresh();
        },
        start: startOne,
      }));
      const first = staged.first.then(() => {
        if (late.size > 0) return undefined;
        g.bootStep(page ? "the starts of the title's picture, side by side (terrain, ocean, sky, atmosphere)" : 'the starts of every feature, one after the other', from);
        return staged.complete ? startBallast() : undefined;
      });
      if (!page) return first;
      const without = waitedEnough.then(() => {
        late = new Set(staged.starting().filter((id) => picture?.features.titlePicture.has(id)));
        if (late.size > 0) first.catch((e: unknown) => g.fail(`start: ${e instanceof Error ? e.message : String(e)}`, true));
      });
      return Promise.race([first, without]);
    },
    async warm() {
      const { picture } = g;
      if (!picture) return;
      // Behind the first stage's starts: a start reads its level and registers its rebuild in its own time, and a profile set
      // while one is under way could fall between the two.
      timeline.graphics = await picture.startProfile(theScene());
      pipelinesPhase = 'pipelines created ahead of the first frame · shader modules compiled';
      loading.refresh();
      const from = performance.now();
      // What was started ahead exists before the first frame, which then compiles none of it. On the menu path that is the
      // title's picture's own, by the labels of their descriptors; the rest goes on behind it.
      await picture.warm(page ? { first: titlePicturePipeline } : undefined);
      warmMs = performance.now() - from;
      timeline.warm = { from, to: from + warmMs };
      g.bootStep(page ? "the pipelines of the title's picture (renderer.warm by name: the core's, terrain, sky, atmosphere)" : 'the pipelines made ahead of the first frame (renderer.warm of what has started)', from);
      pipelinesPhase = 'first frames · shader modules compiled';
    },
    loopBegins() {
      shellTicking = false;
      const own = theScene();
      first = createFirstPicture(own, starts!, () => log.pictureFinal());
      rehearsal = page ? makeRehearsal(own) : null;
    },

    interval(now, ms) {
      // (The slice of the rehearsal taken behind the frame before, if one was: taken from the driver every frame.)
      log.interval(now, ms, rehearsal?.takeLast() ?? null);
    },
    join(f) {
      const { seat } = g;
      if (!link || seat === null) return;
      const at = link.session?.whereabouts() ?? null;
      if (at) firm?.under(at.bodyId, at.dir);
      if (f.advancing) link.advance(f.realDt);
      const { sim } = theScene();
      const seated = link.seatedIn(seat.vesselId);
      if (seated === null || seated === sim.active) return;
      sim.use(seated);
      link.shown(seated);
    },
    present(f) {
      const { menu, seat } = g;
      if (!menu) return;
      const s = theScene().snapshot();
      // A craft that went back to the hangar leaves nothing to look at: the menu says why.
      if (seat !== null && !f.inMenu && s.mission.failureReason === ROLLED_BACK) menu.endFlight({ cause: 'rolledBack', craftName: seat.name, reason: ROLLED_BACK });
      // (The menu's stage is the picture's: without one the shell's screens stand over nothing, and no transit is flown.)
      if (!g.picture) return;
      f.shown = menu.present(s, f.realDt);
      const camera: CameraState | null = menu.frame(f.shown, f.realDt, f.displayMs);
      f.menuCamera = camera;
      if (!camera) return;
      const observers = buildLodObservers(defs, f.shown, camera, theScene().footing);
      // (Right after the camera: the terrain takes the first few, and other craft may stand around.)
      const awaited = menu.awaitedAt;
      if (awaited) observers.splice(1, 0, { positionRoot: awaited, radiusBias: 0 });
      g.view = { camera, target: camera, observers, listener: buildAudioListener(defs, f.shown, camera) };
    },
    drawn: askWhatIsDue,
    shell(f) {
      g.menu?.update(f.realDt, f.flightMenuPressed && !f.held);
    },
    frame(f) {
      if (loading.active) {
        if (loading.fading) loading.frame(f.now);
        else first!.frame(f.realDt);
        // The game begins with the first frame after the screen has gone (on the menu path that is the title, and the
        // scripted pilot takes the craft where the transit hands it over).
        if (!loading.active && !g.menu) g.goalDesk?.takeOver();
      }
      if (g.frames === 0) timeline.firstFrame = performance.now();
      if (!behindBegun && (!g.menu?.landing || performance.now() - timeline.firstFrame! > LANDING_FIRST_MS)) startBehind();
    },
    ended: (functionMs) => log.frameEnded(functionMs),
    spare(functionMs) {
      const { menu } = g;
      // (Behind the title's picture, with the menu's view at rest or, its light phase, in a transit; never in a flight.)
      rehearsal?.frame(!menu || loading.active || !menu.owns ? 'elsewhere' : menu.inTransit ? 'transit' : 'menu', functionMs);
      for (const drawn of frameWaiters.splice(0)) drawn();
    },

    starting: () => starts?.starting() ?? [],
    busy,
    arriving() {
      const h = g.heights?.progress() ?? null;
      return [...(starts?.starting() ?? []).map((id) => `starting ${id}`), ...busy(), ...(g.picture?.work.meshes.isIdle() === false ? ['models'] : []), ...(h && h.done < h.total ? [`ground heights ${h.done} of ${h.total}`] : [])];
    },
    get warmMs() {
      return warmMs;
    },
    timeline: () => structuredClone(timeline),
    longIntervals: () => log.late(),
    rehearsal: () => rehearsal?.report() ?? null,
    stop() {
      shellTicking = false;
      g.menu?.dispose();
      rehearsal?.end();
      log.stop();
      for (const slot of sources.slots) g.terrain?.release(slot);
    },
  };
}
