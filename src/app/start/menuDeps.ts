/**
 * What the menu's host is given of the game (menuScene.ts `MenuDeps`). The host is made long before the scene behind it:
 * until its first frame it asks for the seat and the focus alone, and what needs the scene says that it is on its way.
 */
import type { GameCore, GameScene } from '../gamePart';
import type { Place } from '../arrivalTable';
import type { MenuDeps } from '../menuScene';
import type { PicturePart } from '../picture';
import type { MenuEntry } from './menuEntry';

export interface MenuScene {
  /** The game with its scene, once the session is made. */
  scene(): GameScene | null;
  /** What is shown at a place is asked for now. */
  goingTo(place: Place): void;
  /** The ground of a place people come in at is asked for now. */
  standingAt(place: string): void;
  /** What a craft and its pad are drawn with is there. */
  drawable(): boolean;
  /** The flight begins. */
  flightBegins(): void;
}

export function menuDeps(g: GameCore, entry: MenuEntry, o: MenuScene): MenuDeps {
  const { defs, reportError, delivery } = g.deps;
  const { link } = g;
  const drawn = <T>(read: (p: PicturePart) => T, without: T): T => (g.picture ? read(g.picture) : without);
  const seaIn = (): boolean => drawn((p) => p.features.ocean.isIdle?.() !== false, true);
  return {
    defs,
    entry,
    goingTo: o.standingAt,
    takeSeat(vesselId, name) {
      g.seat = { vesselId, name };
      link?.fly(g.seat);
    },
    watch(watches, name) {
      g.seat = { vesselId: null, name, watches };
      link?.watch();
    },
    seated(vesselId) {
      const s = o.scene();
      return g.up && s !== null && g.seat !== null && g.seat.vesselId === vesselId && s.sim.active !== s.home;
    },
    leaveSeat() {
      const watched = g.seat?.watches !== undefined;
      g.seat = null;
      link?.fly(null);
      const s = o.scene();
      if (g.up && s) {
        s.sim.use(s.home);
        link?.shown(null);
      }
      if (watched) link?.takeBack();
    },
    terrain: () => g.terrain,
    renderer: () => g.picture?.renderer ?? null,
    input: g.input,
    reportError,
    // THE TRANSIT NEVER WAITS FOR THE NETWORK'S FULL MAPS, AND NEVER SHOWS LESS THAN WHAT IS THERE. Its hold is for what
    // would be MISSING at its arrival: the craft and its pad stand whole (never half a craft), and of every map of theirs
    // at least the reduced copy is on screen (`unseen` 0). The full maps refine in place. (A frame-exact capture still
    // waits for them: the features' `isIdle()`.)
    gates: () => ({
      ground: o.scene()?.sim.held !== true,
      models: drawn(({ features, work }) => o.drawable() && work.meshes.loads().unseen === 0 && features.vessels.stats.waiting === 0 && features.vessels.stats.building === 0 && features.site.stats.building === 0, true),
      sea: seaIn(),
    }),
    // What the arrival will show, asked for when the camera sets off (in already where the shell's focus was on it).
    transitBegins: (request) => o.goingTo({ vehicleId: request.vehicleId, site: request.site, pad: request.pad }),
    stageArrival: () => ({
      ...drawn(({ features, work }) => ({ vesselsWaiting: Math.max(features.vessels.stats.waiting, o.drawable() ? 0 : 1), partsBuilding: features.vessels.stats.building, siteBuilding: features.site.stats.building, mapsUnseen: work.meshes.loads().unseen }), { vesselsWaiting: 0, partsBuilding: 0, siteBuilding: 0, mapsUnseen: 0 }),
      heightsAsked: delivery.heights.asked,
      heightsAnswered: delivery.heights.answered,
      seaIn: seaIn(),
    }),
    viewGround: (bodyId, at) =>
      drawn(
        ({ features }) => {
          const { debug } = features.terrain;
          const res = debug.residency(bodyId);
          const wanted = res ? res.wanted.reduce((a, n) => a + n, 0) : 0;
          const resident = res ? res.resident.reduce((a, n) => a + n, 0) : 0;
          const m = debug.materials()[bodyId];
          return { wanted, resident, settled: at.map((dir) => debug.settledAt(bodyId, dir)), scalesShown: m?.shown ?? 0, scalesNeeded: m?.needed ?? 0 };
        },
        { wanted: 0, resident: 0, settled: at.map(() => true), scalesShown: 0, scalesNeeded: 0 },
      ),
    fadeStats: () => g.picture?.fadeStats() ?? null,
    // The craft and the pad the shell's screen is about: a launch of them finds their data in, or on its way.
    focusMoved: (vehicleId, site, pad) => o.goingTo({ vehicleId, site, pad }),
    flightCamera: () => (g.up ? (g.embodiment?.views.camera ?? null) : null),
    handOver(from, seconds, arrived, missionId, startView) {
      g.hud?.handOver();
      o.flightBegins();
      if (g.embodiment) g.embodiment.handOver(from, seconds, arrived, startView);
      else arrived();
      // The scripted pilot flies the mission the launch carried: the session's scenario is the universe's, which enters no
      // craft and has no pilot's plan.
      const mission = missionId !== null ? defs.scenarios[missionId] : undefined;
      if (mission) g.goalDesk?.takeOver(mission);
    },
    autopilotFromPad: () => g.embodiment?.assist.autopilotOnBoard(),
    leaveFlight() {
      g.embodiment?.leaveFlight();
      g.goalDesk?.pilot.stop();
      g.hud?.leaveFlight();
    },
  };
}
