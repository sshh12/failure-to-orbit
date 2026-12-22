/**
 * THE SCENE THE EFFECTS BELONG TO.
 *
 * Everything the effects keep from frame to frame - the particles, the pad's cloud, the trails, fireballs,
 * canopies, foam, the dust sheets, the director's memory - was emitted by one scene and belongs to it. A scene
 * is one session's flight as its clock tells it. A frame's snapshot CONTINUES the scene of the frame before when
 *
 *  - its clock (`ut`) has not stepped back,
 *  - has not gone on by more than `gap` seconds - the longest life anything of the effects has: after that
 *    everything has aged away by its own rule, so dropping it is ageing it -
 *  - and its scenario is the same.
 *
 * Otherwise the page now draws another scene through the same renderer (a calibration's shot after another, the
 * menu's universe after a shot, a new flight on the same pad), and what the old one emitted is gone: a
 * lift-off's cloud used to stand on the pad of the next scene for the four minutes it lingers.
 *
 * The clock, not the vessels: vessel ids repeat from session to session, and a craft that is destroyed leaves
 * the snapshot in the very frame its fireball starts. Pure; unit-tested.
 */
export interface SceneStamp {
  /** The snapshot's presentation time, s. */
  ut: number;
  /** The id of the scenario the session was created from; null for a session without one. */
  scenario: string | null;
}

export class SceneClock {
  private last: SceneStamp | null = null;

  /** `gap`: the longest life anything of the effects has, in seconds of the scene's clock. */
  constructor(private readonly gap: number) {}

  /**
   * Take the frame's stamp: true when it does NOT continue the scene of the stamp before (never for the first).
   * Asked in every frame, whether or not the frame draws the effects: the record follows the page.
   */
  changed(now: SceneStamp): boolean {
    const before = this.last;
    this.last = { ut: now.ut, scenario: now.scenario };
    if (!before) return false;
    const step = now.ut - before.ut;
    return step < 0 || step > this.gap || now.scenario !== before.scenario;
  }
}
