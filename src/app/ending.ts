/**
 * WHEN THE GAME CAN DRAW NO MORE: a fault of a frame is said on the page's last screen, and the session is let go. A graphics
 * card that was lost and that the page could not get over by itself (device/pictures.ts) is got over by a new page, as soon as
 * somebody looks at this one (the seat is held until then); lost again soon after, it is said too (comeBack.ts).
 */
import { spanText } from '@/core/spans';
import { refusalWords } from '@/gate/refusal';
import { shouldGuardUnload } from '@/shell';
import { isThere } from './seatLeaving';
import { stoppedScreen, type FlightBefore } from './comeBack';
import type { GameCore, GameScene } from './gamePart';

export function createEnding(deps: GameCore['deps'], game: () => GameCore, scene: () => GameScene): Pick<GameCore, 'flightNow' | 'fail'> {
  const flightNow = (): FlightBefore => {
    const g = game();
    // (Whoever only looked on left nothing that goes on without them.)
    if (g.seat?.watches) return null;
    if (!g.up) return g.seat;
    const { sim, home, snapshot } = scene();
    const s = snapshot();
    if (g.seat === null) return deps.menu && shouldGuardUnload(s) ? 'practice' : null;
    if (sim.active === home) return g.seat;
    // (The ship may have become another vessel since: a stage that fell away, a dock.)
    return isThere(s) ? { vesselId: s.activeVesselId, name: g.seat.name } : null;
  };
  return {
    flightNow,
    fail(message, starting = false) {
      const g = game();
      if (!g.running) return;
      g.running = false;
      deps.reportError(message);
      const { audio, gpu, home } = scene();
      const { link, input } = g;
      const flight = flightNow();
      const { allowed } = deps.comeBack;
      const leave = (into: FlightBefore): boolean => {
        if (!deps.comeBack.remember(into)) return false;
        g.leaving = true;
        location.reload();
        return true;
      };
      const say = (why: 'graphics' | 'fault', limit: string | null = null): void => {
        deps.onFatal(stoppedScreen(why, flight, allowed, spanText(link?.stores.rules.get().disconnect.reconnectGrace ?? 0), limit), () => {
          // (This screen has said what becomes of a practice flight: the next page only takes up a ship.)
          if (!leave(allowed && flight !== 'practice' ? flight : null)) location.reload();
        });
        // (Neither the engines' noise nor the flight's keys go on under it.)
        audio.dispose();
        input.dispose();
        g.menu?.dispose();
        g.menu = null;
        link?.dispose();
        home.dispose();
      };
      const comeBackAlone = (): void => {
        if (!leave(flight)) say('graphics');
      };
      // (A frame over a card that is gone may throw before the browser says so; a picture has waited for that word already. A
      // start that failed may have met a limit of the server.)
      const wait = g.picture && !starting ? 0 : 300;
      void Promise.race([gpu.lost.then(() => true), new Promise<false>((no) => setTimeout(no, wait, false))]).then(async (lost) => {
        if (!lost) say('fault', starting ? await refusalWords() : null);
        else if (!allowed) {
          // (Lost and lost again: the next page holds less.)
          deps.memory.alive.lower();
          say('graphics');
        } else if (document.hidden) document.addEventListener('visibilitychange', comeBackAlone, { once: true });
        else comeBackAlone();
      });
    },
  };
}
