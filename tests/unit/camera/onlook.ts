/**
 * Somebody who only looks on, at a phone: real thumbs on the glass the shipped scheme lays out, the page's hands, its camera and its
 * views, picture by picture. What they look at is whoever's picture it is given.
 */
import { createLookingOn, FIRST_SPEED, type LookingOn } from '@/app/lookingOn';
import { createViewManager, type ViewManager } from '@/camera';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { View } from '@/core/contracts/view';
import { placeSlot, type TouchSlot } from '@/core/defs/controlsSlots';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { glassOf, joinScheme } from '@/input/schemes';
import { GLASS, Player } from '../input/player';

const slot = (id: string): ReturnType<typeof placeSlot> => placeSlot(id as TouchSlot, { ...GLASS, left: 59, right: 59, top: 0, bottom: 21 });
/** Where nothing stands on the glass: a finger there turns the view. */
const EMPTY = { x: 450, y: 180 };
const [LEFT, RIGHT] = [1, 2];

/** The camera of the menu, from which everybody comes. */
export const menuCamera = (positionRoot: Vec3, qViewToRoot: CameraState['qViewToRoot']): CameraState => ({
  mode: 'menu', kind: 'external', positionRoot, qViewToRoot, fovY: 0.7, insideVesselId: null, focusVesselId: null, focusBodyId: 'earth', exposureCompensation: 0, minEv100: null, fillLight: 0,
});

export class Onlook {
  readonly player = new Player('touch');
  readonly looking: LookingOn;
  readonly views: ViewManager;
  /** What the session was asked for, and what was said on the screen. */
  asked: View | null = null;
  ask: (view: View) => void = () => undefined;
  readonly notes: string[] = [];
  camera: CameraState | null = null;

  constructor(defs: DefLibrary, terrain?: TerrainProvider) {
    this.looking = createLookingOn({ defs, ...(terrain ? { terrain } : {}), look: (v) => this.ask((this.asked = v)), notify: (text) => void this.notes.push(text) });
    this.views = createViewManager(this.looking.rigs, { defs });
    const { player: p } = this;
    const scheme = joinScheme(defs.schemes!['observer']!, defs.schemes!['common']!);
    p.place = { number: 1, profile: null, scheme, values: [], drivers: [], level: '', atRest: false, has: new Set() };
    p.wait(0);
    p.touch.layout(GLASS.width, GLASS.height, glassOf(p.hands.now.mode!, p.place.has).map((c) => {
      const s = slot(c.slot);
      return { slot: c.slot, kind: c.kind, x: s.x, y: s.y, w: s.touch.w, h: s.touch.h, round: s.touch.round, sectors: c.sectors.length };
    }));
    p.hands.set('view.speed', FIRST_SPEED);
  }

  private shown: SimSnapshot | null = null;
  /** One picture, `s` of it, as the page makes it: the hands still have the last one before them. */
  see(s: SimSnapshot, dt: number): CameraState {
    const { player, looking, views } = this;
    player.page = [];
    player.wait(dt);
    looking.hands({ view: player.frame.view, page: player.page }, this.camera, this.shown ?? s, views);
    this.shown = s;
    views.offer(['free', 'orbit'], s);
    this.camera = views.update(s, player.frame.look, dt).camera;
    looking.tell(s, views, dt);
    return this.camera;
  }

  // ---- thumbs
  /** The left one on the stick, `right` and `ahead` of its middle, -1..1. */
  stick(right: number, ahead: number): void {
    const { player: p } = this;
    const at = slot('stick');
    if (this.onStick) p.lift(LEFT);
    p.finger(LEFT, at).drag(LEFT, right * 56, ahead * 56);
    this.onStick = true;
  }
  letGo(): void {
    if (this.onStick) this.player.lift(LEFT);
    this.onStick = false;
  }
  private onStick = false;
  /** The right one on a button, down or up again. */
  press(id: string): void {
    this.player.finger(RIGHT, slot(id));
  }
  release(): void {
    this.player.lift(RIGHT);
  }
  /** The right one wipes over the picture until `at` comes toward its middle; true: it is there. */
  turnTo(at: Vec3): boolean {
    const { player: p, camera: c } = this;
    const way = quat.rotateInv(c!.qViewToRoot, v3.normalize(v3.sub(at, c!.positionRoot)));
    const [right, up] = [Math.atan2(way.x, -way.z), Math.asin(way.y)];
    const far = Math.hypot(right, up);
    if (this.wiped === null || this.wiped > 200) {
      if (this.wiped !== null) this.release();
      this.wiped = null;
      if (far < 0.03) return true;
      p.finger(RIGHT, EMPTY);
      this.wiped = 0;
    } else if (far < 0.03) {
      this.release();
      this.wiped = null;
      return true;
    }
    // (As fast as a thumb goes: some hundred points in a second.)
    const step = Math.min(8, far * 130);
    p.drag(RIGHT, (right / far) * step, (up / far) * step);
    this.wiped += step;
    return false;
  }
  private wiped: number | null = null;
}
