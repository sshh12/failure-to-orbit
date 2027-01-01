/**
 * People on a phone. Who is in the picture, how they hold themselves and what they wear is the same as in the full renderer
 * (vehicle/people.ts). Here they stand on the ground as it is drawn and have the light of the room they are in, and a crowd costs no more
 * draws than one of them: everybody near wears their outfit at one level, each of its sixteen pieces is one mesh, and the shadows of all
 * outfits are those of one.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext, PbrMaterialDef } from '@/core/contracts/render';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import { quat, v3, type Vec3 } from '@/core/math';
import { saturate } from '@/core/math/scalar';
import type { Vec3Tuple } from '@/core/math/vec3';
import type { ModelHandle } from '../../core/mesh/meshSystem';
import { PIECES, type Piece } from '../../shared/human';
import type { BuiltMesh } from '../../vehicle/geom/builder';
import { LodSelector, type LodDraw, type LodState } from '../../vehicle/lod';
import type { ModelSource } from '../../vehicle/modelSource';
import type { PersonModel } from '../../vehicle/outfitModels';
import { createPeople, type People, type Ride } from '../../vehicle/people';
import { ViewCull } from '../../vehicle/viewCull';
import type { LiteBatch } from '../meshes';
import type { LiteRenderer } from '../renderer';
import { HIDDEN } from '../rooms';

/** Of the levels an outfit is made in these are drawn: the first where somebody is so many pixels tall, which is a room or a deck full of them; the second under it and for shadows. */
const NEAR = 1;
const FAR = 2;
const NEAR_PIXELS = 45;
/** For no more than these there is room in a picture. */
const MOST = 24;
/** How far from the line of light through the eye somebody still has a shadow, m; in a wider map than this, m, it would be a blot that flickers. */
const SHADOW_REACH = 60;
const WIDEST_MAP = 150;
/** Whoever stands in a doorway is between two rooms: they have the light of the nearer, m. */
const DOORSTEP = 0.2;
/** Who is this near to the ground stands on it and not on a slab, m. Who leaves it goes over from the ground that is drawn to the true one on so many metres up. Further than the last of these from the eye, m, nobody sees feet sink into it. */
const STANDS = 0.12;
const LEAVES = 1;
const SEEN_TO_STAND = 150;

class TwoLevels extends LodSelector {
  override pick(state: LodState, sizePx: number): LodDraw {
    const draw = super.pick(state, sizePx, [NEAR_PIXELS], FAR - NEAR + 1);
    draw.solid += NEAR;
    if (draw.fading >= 0) draw.fading += NEAR;
    return draw;
  }
}

const dyed = new WeakMap<PbrMaterialDef, PbrMaterialDef>();
/** A material that takes the tint of who wears it: here the others keep their own colour under any. */
function inColour(def: PbrMaterialDef): PbrMaterialDef {
  let own = dyed.get(def);
  if (!own) dyed.set(def, (own = { ...def, name: `@${def.name}` }));
  return own;
}

/** Two meshes of one list of materials as one. */
function together(a: BuiltMesh, b: BuiltMesh): BuiltMesh {
  const join = <T extends Float32Array | Uint8Array | Uint32Array>(x: T, y: T): T => {
    const out = new (x.constructor as new (n: number) => T)(x.length + y.length);
    out.set(x);
    out.set(y, x.length);
    return out;
  };
  const corners = a.positions.length / 3;
  const end = (which: 'min' | 'max'): Vec3Tuple => a.bounds[which].map((x, i) => Math[which](x, b.bounds[which][i]!)) as Vec3Tuple;
  return {
    ...a,
    positions: join(a.positions, b.positions),
    normals: join(a.normals, b.normals),
    tangents: join(a.tangents, b.tangents),
    uvs: join(a.uvs, b.uvs),
    ...(a.masks && b.masks ? { masks: join(a.masks, b.masks) } : {}),
    indices: join(a.indices, b.indices.map((i) => i + corners)),
    groups: [...a.groups, ...b.groups.map((g) => ({ ...g, start: g.start + a.indices.length }))],
    bounds: { min: end('min'), max: end('max') },
  };
}

/** The models of an outfit, what has a colour of its own in one mesh with what is dyed of the same piece. */
function inFewer(models: Record<string, PersonModel>): Record<string, PersonModel> {
  const all = PIECES.flatMap((piece): PersonModel[] => {
    const [cloth, skin, plain] = ['cloth', 'skin', 'plain'].map((dye) => models[`${piece}|${dye}`]);
    const coloured = [cloth, skin].flatMap((m) => (m ? [{ ...m, materials: m.materials.map(inColour) }] : []));
    const [first, ...others] = coloured;
    if (!first || !plain) return [...coloured, ...(plain ? [plain] : [])];
    const levels = [...new Set([...first.levels, ...plain.levels])].sort();
    const behind = plain.lods.map((mesh) => ({ ...mesh, groups: mesh.groups.map((g) => ({ ...g, material: g.material + first.materials.length })) }));
    const lods = levels.map((level) => {
      const [own, rest] = [first.lods[first.levels.indexOf(level)], behind[plain.levels.indexOf(level)]];
      return own && rest ? together(own, rest) : (own ?? rest)!;
    });
    return [{ ...first, lods, levels, materials: [...first.materials, ...plain.materials], person: { ...first.person, casts: first.person.casts || plain.person.casts } }, ...others];
  });
  return Object.fromEntries(all.map((m) => [m.name, m]));
}

/** What is never drawn. */
const NOTHING: ModelHandle = { name: '', lodCount: 0, boundsCenter: [0, 0, 0], boundsRadius: 0, triangles: [], requestTextures: () => Promise.resolve(), destroy: () => undefined };

export class LitePeople {
  readonly batch: LiteBatch;
  /** Those in the last picture, by what was chosen and posed for it. */
  readonly stats: People['stats'];
  private readonly people: People;
  private readonly lods = new TwoLevels();
  private readonly cull = new ViewCull();
  /** The far level of a piece that throws the shadow of that piece of everybody, and of every one of them the one that throws its. */
  private readonly casters = new Map<Piece, ModelHandle>();
  private readonly shadowOf = new Map<ModelHandle, ModelHandle>();
  private rideOf: (craft: string) => Ride | null = () => null;

  constructor(
    private readonly defs: DefLibrary,
    private readonly renderer: Pick<LiteRenderer, 'meshes' | 'rooms' | 'liftAt'>,
    models: ModelSource,
    private readonly groundHeight: (bodyId: string, dir: Vec3) => number | null,
    report: (message: string) => void,
  ) {
    const { meshes, rooms } = renderer;
    const batch = (this.batch = meshes.createBatch('people'));
    this.people = createPeople({
      defs,
      batches: {
        seen: batch,
        fine: { addRows: () => undefined },
        coarse: { addRows: (model, ...place) => void ((meshes.view.shadow?.radius ?? Infinity) < WIDEST_MAP && batch.addRows(this.shadowOf.get(model)!, ...place)) },
      },
      castReach: SHADOW_REACH,
      lods: this.lods,
      cull: this.cull,
      source: { ...models, build: (request) => models.build(request).then((made) => inFewer(made as Record<string, PersonModel>)) },
      handleOf: (model, lod) => this.modelOf(model as PersonModel, lod),
      rideOf: (craft) => this.rideOf(craft),
      ground: (bodyId, dir) => {
        const height = groundHeight(bodyId, dir);
        return height === null ? null : defs.bodies[bodyId]!.radius + height + renderer.liftAt(bodyId, dir, height);
      },
      roomOf: (at) => {
        const room = rooms.at(at, DOORSTEP);
        return room === HIDDEN ? null : room;
      },
      most: MOST,
      report,
    });
    this.stats = this.people.stats;
  }

  /** Triangles of the last picture, shadows included. */
  get triangles(): number {
    return this.batch.stats.triangles + this.batch.stats.shadowTriangles;
  }

  /** Once what carries them is there as it is drawn in this frame. `rideOf`: null for a craft of which nothing is in the picture; `busy`: looks of craft are awaited. */
  draw(frame: FrameContext, rideOf: (craft: string) => Ride | null, busy: boolean): void {
    this.rideOf = rideOf;
    this.batch.begin(frame);
    this.lods.begin(frame);
    this.cull.begin(frame);
    const { people } = frame.snapshot;
    this.people.draw(people ? { ...frame, snapshot: { ...frame.snapshot, people: people.map((x) => this.onDrawnGround(x, frame)) } } : frame, busy);
    this.batch.finish();
  }

  dispose(): void {
    this.batch.destroy();
  }

  /** The ground of this renderer is flat between vertices a stride apart: whoever stands on the true one is put on it. */
  private onDrawnGround(person: PersonSnapshot, { snapshot, camera }: FrameContext): PersonSnapshot {
    const { frame: on, poseRoot, mode } = person;
    if (on.kind !== 'body' || v3.dist(poseRoot.p, camera.positionRoot) > SEEN_TO_STAND) return person;
    const body = snapshot.bodies.find((b) => b.id === on.body);
    if (!body) return person;
    const from = v3.sub(poseRoot.p, body.rRoot), r = v3.len(from), up = v3.scale(from, 1 / r);
    const dir = quat.rotateInv(body.qFixedToRoot, up);
    const ground = this.groundHeight(on.body, dir);
    if (ground === null) return person;
    const over = r - this.defs.bodies[on.body]!.radius - ground;
    const share = Math.abs(over) < STANDS ? 1 : mode === 'air' && over > 0 ? saturate(1 - over / LEAVES) : 0;
    const lift = share > 0 ? share * this.renderer.liftAt(on.body, dir, ground) : 0;
    return lift === 0 ? person : { ...person, poseRoot: { p: v3.addScaled(poseRoot.p, up, lift), q: poseRoot.q } };
  }

  private modelOf({ name, lods, materials, levels, person }: PersonModel, lod: number): ModelHandle {
    const level = levels[lod]!;
    if (level !== NEAR && level !== FAR) return NOTHING;
    const model = this.renderer.meshes.createModel({ name: `${name}@${level}`, lods: [lods[lod]!], materials });
    if (level === FAR && person.casts) {
      if (!this.casters.has(person.piece)) this.casters.set(person.piece, model);
      this.shadowOf.set(model, this.casters.get(person.piece)!);
    }
    return model;
  }
}
