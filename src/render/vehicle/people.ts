/**
 * PEOPLE IN THE PICTURE: sixteen rigid pieces each, in the batches of the vessel feature, for it knows what carries them as it is drawn.
 * Where they are and how they hold themselves is `../shared/people`; here is who of them is seen, at which level, what of one's own body
 * is left out, and their outfits, which come in behind everything else.
 *
 *  - Every piece tells the resolve where it was drawn a picture ago, whatever carried it then: nobody smears who walks on a ship under way.
 *  - Whoever is carried by a craft of which this picture shows nothing yet is not in it either, and nor is who is in a room nobody looks into.
 *  - One has one level for all of a body, so that both levels of a change stand in the same place.
 */
import type { FormDef, PartChannels } from '@/core/contracts/form';
import type { FrameRef, Pose } from '@/core/contracts/frames';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import { zoneAt } from '@/core/form/zones';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import { clamp, saturate } from '@/core/math/scalar';
import type { InstanceLook, MeshBatch, ModelHandle } from '@/render/core';
import { instanceRows } from '@/render/core/mesh/instanceRows';
import { BODY, FORGOTTEN, HUMAN_SIZE, PIECES, PIECE_SIZE } from '../shared/human';
import { girthOf, looksOf, type Looks } from '../shared/outfits';
import { follow, newPerson, pose, type Carrier, type PersonMemory } from '../shared/people';
import { rowsMul } from './instancePose';
import { CASTS_FROM, newLodState, type LodSelector, type LodState } from './lod';
import { writeSome, type ModelSource } from './modelSource';
import type { Dye, PersonModel } from './outfitModels';
import type { PartModel } from './parts/types';
import { inShutRoom, SEALED_SKY, shutRoomsOf } from './rooms';
import { DOORWAY, inTunnel } from './tunnels';
import type { ViewCull } from './viewCull';

/** A part that carries people, as its craft has it in this picture. */
export interface RidePart {
  instanceId: string;
  def: { form?: FormDef | null };
  part: { localPos: Vec3; localRot: Quat } | null;
  input: { channels?: PartChannels | null };
}
/** A craft or a thing of which something is in this picture. */
export interface Ride {
  /** In ROOT. */
  pose: Pose;
  parts: readonly RidePart[];
  /** Somebody can look into its rooms. */
  roomsShown: boolean;
  /** The part whose inside is drawn by the cockpit, with a light of its own. */
  cabin: string | null;
}

export interface PeopleHost {
  defs: DefLibrary;
  /** What the camera sees, and the casters of the fine and of the coarse cascades. */
  batches: Record<'seen' | 'fine' | 'coarse', Pick<MeshBatch, 'addRows'>>;
  /** How far from the line of light through the eye anything still casts into the cascades that are drawn every picture, m. */
  castReach: number;
  lods: LodSelector;
  cull: ViewCull;
  source: ModelSource;
  /** One LOD of a model on the card; equal meshes are one. */
  handleOf(model: PartModel, lod: number): ModelHandle;
  /** Null: nothing of it is in this picture. */
  rideOf(craft: string): Ride | null;
  /** Metres from the middle of a body to its ground; null: not known. */
  ground?: (bodyId: string, dir: Vec3) => number | null;
  /** Where every room has a light of its own: the number of the one that a place, against the eye, is in, 0 in the open. Null: nobody looks into it. */
  roomOf?: (at: Vec3) => number | null;
  /** For no more than this many there is room in a picture, but always for oneself. */
  most: number;
  report(message: string): void;
}

/** Projected size of somebody under which the next level is drawn, and nobody at all, px; half of them is this long, m. */
const LEVELS: readonly number[] = [400, 120, 30];
const LEAST = 2;
const HALF = 0.95;
/** Nobody reaches further from there, laid out flat or with the arms up, m. */
const REACH = 1.7;
/** The levels that cast a shadow: in the fine cascades the second or what is drawn, in the wide ones the third. Under this size, px, they are always past it. */
const FIRST_CASTER = 1;
const LAST_CASTER = 2;
const LEAST_CASTER = 26;
/** A shadow that falls as near as this to the picture is cast: a lamp may throw it further than the light of the sky, m. */
const SHADOW_NEAR = 10;
/** Views in which one looks out of one's own eyes: on foot, from a seat, and from one in a cabin that is drawn by itself. */
const EYES: ReadonlySet<string> = new Set(['walk', 'eyes', 'cockpit']);
/**
 * In them the head is left out while the eye is this near to the line from where the snapshot has the eyes to where the head is drawn, and
 * whole again so much further off, m: on the way into a bunk they are far apart, and a camera may go with the one or the other.
 */
const OWN_HEAD = 0.6;
const OWN_HEAD_OVER = 0.3;
/** A head the eye is in is nobody's to see, m. */
const ANY_HEAD = 0.25;
const ANY_HEAD_OVER = 0.1;
/** From outside one's own body gives way to an eye that a wall has pressed against it: gone at this from its middle line, whole again so much further off, m. */
const OWN_BODY = 0.3;
const OWN_BODY_OVER = 0.3;
/** Seconds in which the sky goes for whoever walks into a room. */
const SKY_EASE = 0.3;
/** Those smaller than this keep their limbs for a second picture when no point of them moves further than so many px in it. */
const SMALL = 120;
const UNSEEN = 0.5;
/** Those who were in the last picture stay in a full one before others so much nearer; whoever finds room in it, or has none any more, comes and goes in so many seconds. */
const STAYS = 1.15;
const COMES = 0.3;

const HEAD = PIECES.indexOf('head');
/** The chest is so far over the soles, and over the hips, m: where that is they are. */
const CHEST = 1;
const CHEST_OVER_HIPS = 0.3;
/** Where the chest may be over the point that is told. On a timed way that goes from the soles to the hips, and whoever ends it lying has the chest no higher than these. */
const OVER_SOLES = [CHEST];
const OVER_HIPS = [CHEST_OVER_HIPS];
const ON_THE_WAY = [CHEST, CHEST_OVER_HIPS, 0];
/** Of the body axes. */
const UP = v3.unitZ();
const NOBODY: readonly PersonSnapshot[] = [];
/** The name of the head of an outfit with the visor up is that of the outfit and this. */
const OPEN = '|open';

/** One mesh of an outfit on the card. */
interface Drawable {
  handle: ModelHandle;
  piece: number;
  dye: Dye;
  casts: boolean;
}
/** An outfit; while the visor is up it is another one, of the same pieces but for the head. */
interface Dress {
  /** What has come and is not on the card yet; null: nothing has. */
  left: { model: PersonModel; lod: number }[] | null;
  state: 'due' | 'in' | 'failed';
  levels: Drawable[][];
}
/** What somebody has on in the picture. */
interface Worn {
  looks: Looks;
  dress: Dress;
  /** How wide each piece is against its model, and the widest of them. */
  wide: readonly number[];
  widest: number;
  tint: Record<Dye, InstanceLook['tint']>;
}

/** What is kept of everybody who is drawn. */
interface Drawn {
  memory: PersonMemory;
  /** The limbs in the axes of `memory.place`; in which picture, when and in which posture they were put there, and how fast the quickest of them was, m/s. */
  limbs: Float32Array;
  posedIn: number;
  posedAt: number;
  posedAs: string;
  pace: number;
  /** Where each piece is in this picture and was in the last one they were in, against the eye of each. */
  now: Float64Array[];
  before: Float64Array[];
  drawnIn: number;
  lastAt: number;
  level: LodState;
  sky: number;
  /** How much of them is there. */
  here: number;
  looks: Looks | null;
  looksOf: Pick<PersonSnapshot, 'suit' | 'look'> | null;
  worn: Worn | null;
}

/** Somebody who may be in this picture. */
interface Candidate {
  person: PersonSnapshot;
  px: number;
  /** Who there is room for first: oneself, then who is in the view, then who only casts a shadow, and by size among them. Under zero there is none: the cockpit draws where they are. */
  rank: number;
  near: number;
  room: boolean;
  seen: boolean;
  casts: boolean;
  /** Round them are walls that the sky does not come through. */
  inRoom: boolean;
  /** The room by whose light they are seen (`PeopleHost.roomOf`). */
  litIn: number | undefined;
}

const sixteen = (): Float64Array[] => PIECES.map(() => new Float64Array(12));
const newDrawn = (id: string): Drawn => ({
  memory: newPerson(id), limbs: new Float32Array(HUMAN_SIZE), posedIn: -2, posedAt: 0, posedAs: '', pace: Infinity, now: sixteen(), before: sixteen(), drawnIn: -2, lastAt: 0,
  level: newLodState(), sky: 1, here: 1, looks: null, looksOf: null, worn: null,
});

/** The far end of a limb is so far from where it turns, m. */
const LIMB = 0.4;
/** How far any point of a body went from one posture to the next, about, m. */
function wayBetween(a: Float32Array, b: Float32Array): number {
  let most = 0;
  for (let o = 0; o < HUMAN_SIZE; o += PIECE_SIZE) {
    let way = 0, turn = 0;
    for (let i = o; i < o + 3; i++) way += (a[i]! - b[i]!) ** 2;
    for (let i = o + 3; i < o + PIECE_SIZE; i++) turn += (a[i]! - b[i]!) ** 2;
    most = Math.max(most, Math.sqrt(way) + 2 * LIMB * Math.sqrt(turn));
  }
  return most;
}

/** How far the origin is from the line between two points, m. */
function fromLine(a: Vec3, b: Vec3): number {
  const way = v3.sub(b, a), l = v3.lenSq(way);
  return v3.len(l > 0 ? v3.addScaled(a, way, saturate(-v3.dot(a, way) / l)) : a);
}

/** A point on the third axis of what `rows` places. */
const upIn = (rows: Float64Array, z: number): Vec3 => v3.new(rows[2]! * z + rows[3]!, rows[6]! * z + rows[7]!, rows[10]! * z + rows[11]!);

export interface People {
  /** Of the last picture: who is in it, what of them the camera is given, and how much of that is half there. */
  readonly stats: { people: number; instances: number; fading: number };
  /** Once a picture, after everything that carries people. `busy`: parts that somebody waits for are on their way. */
  draw(frame: FrameContext, busy: boolean): void;
  /** Everybody in the last picture has on what they wear. */
  complete(): boolean;
  /**
   * How far the middle of one's own head was in the last picture from where `viewer.eyeRoot` had the eyes: ahead, to the left and up for the
   * body, m. Null: one's own body was not in it.
   */
  head(): Vec3 | null;
  /** The next picture is the first. */
  forget(): void;
}

export function createPeople(host: PeopleHost): People {
  const { defs, batches, castReach, lods, cull, source, handleOf, ground, most, report } = host;
  const stats = { people: 0, instances: 0, fading: 0 };
  const known = new Map<string, Drawn>();
  const dresses = new Map<string, Dress>();
  /** The one that was asked for last. */
  let coming: Dress | null = null;
  /** Those of them that somebody in the last picture is without, the nearest first. */
  const wanted = new Set<string>();
  /** Those in the view for whom there was no room in the last picture, and those of this one. */
  let waited = new Set<string>();
  let waiting = new Set<string>();
  let ownHead: Vec3 | null = null;
  /** Seconds that people have lived, and the time and rate of the universe at the last of them. */
  let clock = 0;
  let universe = { ut: 0, rate: 1 };
  let frameIndex = 0;

  // ---- what carries them
  let snapshot: SimSnapshot;
  const rides = new Map<string, Ride | null>();
  const rideOf = (craft: string): Ride | null => {
    let ride = rides.get(craft);
    if (ride === undefined) rides.set(craft, (ride = host.rideOf(craft)));
    return ride;
  };
  const carrierOf = (ref: FrameRef): Carrier | null => {
    if (ref.kind === 'part') {
      const ride = rideOf(ref.craft);
      const on = ride?.parts.find((p) => p.instanceId === ref.part);
      if (!ride || !on?.part) return null;
      const { localPos, localRot } = on.part;
      return { pose: { p: v3.add(ride.pose.p, quat.rotate(ride.pose.q, localPos)), q: quat.mul(ride.pose.q, localRot) }, form: on.def.form ?? null, channels: on.input.channels ?? null };
    }
    const body = snapshot.bodies.find((b) => b.id === ref.body);
    if (!body) return null;
    return { pose: { p: body.rRoot, q: body.qFixedToRoot }, ...(ground && ref.kind === 'body' ? { ground: (dir: Vec3) => ground(ref.body, dir) } : {}) };
  };

  /** Whether a point is in a room of a craft that only an open door shows, or in the cabin that draws itself; `seat`: the part they sit in. */
  const roomAt = (ride: Ride, at: Vec3, seat: string | null): 'cabin' | 'room' | null => {
    if (seat !== null && seat === ride.cabin) return 'cabin';
    let aboard: Vec3 | null = null;
    let found: 'room' | null = null;
    for (const { instanceId, def: { form }, part, input } of ride.parts) {
      const cabin = instanceId === ride.cabin;
      if (!form || !part || !(cabin || shutRoomsOf(form).length > 0)) continue;
      aboard ??= quat.rotateInv(ride.pose.q, v3.sub(at, ride.pose.p));
      const p = quat.rotateInv(part.localRot, v3.sub(aboard, part.localPos)), channels = input.channels ?? null;
      if (cabin && zoneAt(form, p, channels) !== '') return 'cabin';
      if (inShutRoom(form, p, channels)) found = 'room';
    }
    return found;
  };

  // ---- what they have on
  const dressOf = (name: string): Dress | null => {
    const dress = dresses.get(name);
    if (dress?.state === 'in') return dress;
    if (dress?.state !== 'failed') wanted.add(name);
    return null;
  };

  /** Puts the outfits that have come on the card, and asks for the next. One at a time: the worker answers in the order it is asked, and a craft may want it. */
  const dressUp = (busy: boolean): void => {
    if (coming?.state === 'due') {
      const { left, levels } = coming;
      if (left === null) return;
      const write = (): void =>
        writeSome(left, ({ model, lod }) => {
          const handle = handleOf(model, lod);
          void handle.requestTextures(true);
          levels[model.levels[lod]!]!.push({ handle, piece: PIECES.indexOf(model.person.piece), dye: model.person.dye, casts: model.person.casts });
        });
      while (left.length > 0) if (!source.step(frameIndex, write)) return;
      coming.state = 'in';
    }
    if (busy || wanted.size === 0) return;
    const next = [...wanted].find((name) => !dresses.has(name));
    if (next === undefined) return;
    const [outfit, open] = next.split(OPEN);
    const levels = open === undefined ? [[], [], [], []] : dresses.get(outfit!)!.levels.map((all) => all.filter((d) => d.piece !== HEAD));
    const dress: Dress = { left: null, state: 'due', levels };
    dresses.set(next, (coming = dress));
    source.build({ kind: 'person', outfit: outfit!, open: open !== undefined }).then(
      (models) => {
        dress.left = Object.values(models as Record<string, PersonModel>).flatMap((model) => model.lods.map((_, lod) => ({ model, lod })));
      },
      (e: unknown) => {
        dress.state = 'failed';
        report(`people: outfit "${next}": ${e instanceof Error ? e.message : String(e)}`);
      },
    );
  };

  /** What they have on now: the outfit they had until the new one is there. */
  const wornBy = (one: Drawn, person: PersonSnapshot): Worn | null => {
    const { suit, look } = person, of = one.looksOf;
    if (!of || of.suit !== suit || of.look.build !== look.build || of.look.skin !== look.skin || of.look.cloth !== look.cloth) {
      one.looks = looksOf(person, defs.gear);
      one.looksOf = { suit, look: { ...look } };
    }
    const looks = one.looks!;
    if (one.worn?.looks !== looks) {
      const dress = dressOf(looks.outfit.id);
      if (dress) {
        const wide = PIECES.map((piece) => girthOf(piece, looks.girth));
        one.worn = { looks, dress, wide, widest: Math.max(...wide), tint: { skin: [...looks.skin, 1], cloth: [...looks.cloth, 1], plain: null } };
      }
    }
    return one.worn;
  };

  const wasDrawn = (id: string): boolean => known.get(id)?.drawnIn === frameIndex - 1;

  // ---- one of them
  const seenLook: InstanceLook & { fade: number; room?: number } = { bodyFixed: false, castShadow: false, fade: 1 };
  const shade: InstanceLook = { bodyFixed: false, casterOnly: true };
  const body = new Float64Array(12);
  const limb = new Float64Array(12);
  const spare = new Float32Array(HUMAN_SIZE);
  const limbAt = v3.zero();
  const limbTurn = { ...quat.identity() };

  /** The limbs of this moment. Far off they stay as they are for a second picture, as long as nobody can tell: not when a stair has taken the body up, for the feet stay behind then. */
  const poseLimbs = (one: Drawn, mode: string, met: boolean, px: number): void => {
    const { memory, limbs } = one;
    const as = `${mode}${memory.afloat ? ' afloat' : ''}`;
    const since = clock - one.posedAt;
    if (met && one.posedIn === frameIndex - 1 && px < SMALL && as === one.posedAs && (one.pace * since + Math.abs(memory.input.moved.z)) * (px / (2 * HALF)) < UNSEEN) return;
    spare.set(limbs);
    pose(memory, limbs);
    if (!met || since > 0) one.pace = met && px < SMALL ? wayBetween(spare, limbs) / since : Infinity;
    one.posedIn = frameIndex;
    one.posedAt = clock;
    one.posedAs = as;
  };

  /** Gives the camera one level of somebody, `there` of it and of the head `headThere`. */
  const see = (pieces: readonly Drawable[], { now, sky }: Drawn, before: readonly Float64Array[], { widest, tint }: Worn, there: number, headThere: number): void => {
    seenLook.sky = sky;
    for (const { handle, piece, dye } of pieces) {
      seenLook.fade = piece === HEAD ? headThere : there;
      if (seenLook.fade <= 0.01) continue;
      seenLook.tint = tint[dye];
      batches.seen.addRows(handle, now[piece]!, before[piece]!, widest, seenLook);
      stats.instances++;
      if (seenLook.fade < 1) stats.fading++;
    }
  };
  const cast = (batch: Pick<MeshBatch, 'addRows'>, pieces: readonly Drawable[], { now }: Drawn, { widest }: Worn): void => {
    for (const { handle, piece, casts } of pieces) if (casts) batch.addRows(handle, now[piece]!, now[piece]!, widest, shade);
  };

  const show = (frame: FrameContext, { person, px, room, seen, casts, inRoom, litIn }: Candidate, eyes: boolean): void => {
    let one = known.get(person.id);
    if (!one) known.set(person.id, (one = newDrawn(person.id)));
    one.lastAt = frame.realTime;
    const worn = wornBy(one, person);
    const visorUp = person.suit !== null && !person.helmet && worn?.looks === one.looks ? dressOf(`${worn!.looks.outfit.id}${OPEN}`) : null;
    // (Who was to come slowly still does once they are dressed.)
    if (!worn) return void (waited.has(person.id) && waiting.add(person.id));
    const ownEyes = person.own && eyes;
    const { memory, limbs } = one;
    // (Who was not in the last picture has come from nowhere, and is at once at their level and in the light of where they are.)
    const met = one.drawnIn === frameIndex - 1;
    one.here = met ? saturate(one.here + (room ? frame.realDt : -frame.realDt) / COMES) : waited.has(person.id) ? 0 : 1;
    if (!room && one.here === 0) return void waiting.add(person.id);
    if (!follow(person, carrierOf, memory, { t: clock, eyes: ownEyes })) return;
    poseLimbs(one, person.mode, met, px);
    [one.now, one.before] = [one.before, one.now];
    one.drawnIn = frameIndex;
    const { now } = one, before = met ? one.before : now;
    instanceRows(body, v3.sub(memory.place.p, frame.camera.positionRoot), memory.place.q, 1, 1, 1);
    let sum = 0;
    for (let k = 0, o = 0; k < PIECES.length; k++, o += PIECE_SIZE) {
      limbAt.x = limbs[o]!;
      limbAt.y = limbs[o + 1]!;
      limbAt.z = limbs[o + 2]!;
      limbTurn.x = limbs[o + 3]!;
      limbTurn.y = limbs[o + 4]!;
      limbTurn.z = limbs[o + 5]!;
      limbTurn.w = limbs[o + 6]!;
      instanceRows(limb, limbAt, limbTurn, worn.wide[k]!, worn.wide[k]!, 1);
      rowsMul(now[k]!, body, limb);
      sum += now[k]![0]! + now[k]![3]! + now[k]![7]! + now[k]![11]!;
    }
    // (What is no number would be remembered, and they were gone for good.)
    if (!Number.isFinite(sum)) return void known.delete(person.id);
    const light = inRoom ? SEALED_SKY : 1, step = met ? ((1 - SEALED_SKY) * frame.realDt) / SKY_EASE : 1;
    one.sky = clamp(light, one.sky - step, one.sky + step);

    // What of them an eye so near does not see.
    const head = upIn(now[HEAD]!, BODY.head);
    const { viewer } = snapshot;
    const told = viewer ? v3.sub(viewer.eyeRoot.p, frame.camera.positionRoot) : v3.zero();
    const headThere = ownEyes ? saturate((fromLine(told, head) - OWN_HEAD) / OWN_HEAD_OVER) : saturate((v3.len(head) - ANY_HEAD) / ANY_HEAD_OVER);
    const there = one.here * (person.own && !eyes ? saturate((fromLine(head, upIn(now[0]!, 0)) - OWN_BODY) / OWN_BODY_OVER) : 1);
    if (person.own && viewer) ownHead = quat.rotateInv(person.poseRoot.q, v3.sub(head, told));

    if (!met) one.level = newLodState();
    const { solid, fading, fade } = lods.pick(one.level, px, LEVELS, LEVELS.length + 1);
    const { levels } = visorUp ?? worn.dress;
    seenLook.room = litIn;
    if (seen) {
      see(levels[solid]!, one, before, worn, there, there * headThere);
      if (fading >= 0) see(levels[fading]!, one, before, worn, there * fade, there * fade * headThere);
    }
    if (casts && solid <= LAST_CASTER && one.here >= CASTS_FROM) {
      cast(batches.fine, levels[Math.max(FIRST_CASTER, solid)]!, one, worn);
      // (The walls round a room cast its shadow at that scale.)
      if (!inRoom) cast(batches.coarse, levels[LAST_CASTER]!, one, worn);
    }
    stats.people++;
  };

  /** Whether a point is in a tunnel between two houses, or in the doorway to one, which reaches further than the house it runs out of: that may be the one next door. */
  const tunnelAt = (at: Vec3): boolean =>
    snapshot.standing?.some(({ tunnels, poseRoot: { p, q }, radius }) => {
      if (!tunnels || v3.dist(at, p) > radius + DOORWAY) return false;
      const own = quat.rotateInv(q, v3.sub(at, p));
      return tunnels.some((rings) => inTunnel(rings, own));
    }) ?? false;

  /** Who can be in this picture, or a shadow of theirs, and who there is room for. (Where they are told to be is near enough for that.) */
  const candidatesOf = (people: readonly PersonSnapshot[], frame: FrameContext): Candidate[] => {
    const eye = frame.camera.positionRoot;
    const light = frame.shadowDirRoot ?? frame.sun.dirRoot, away = v3.neg(light);
    const found: Candidate[] = [];
    for (const person of people) {
      const { mode, own, poseRoot: { p, q }, frame: on } = person;
      const up = quat.rotate(q, UP), hips = mode === 'station' || mode === 'float';
      const at = v3.addScaled(v3.sub(p, eye), up, hips ? 0 : HALF);
      const px = lods.sizePxAt(at.x, at.y, at.z, HALF);
      if (!(px >= LEAST)) continue;
      const seen = cull.visible(at, REACH, light, 0);
      const casts = px > LEAST_CASTER && v3.len(v3.reject(at, light)) < castReach && (seen || cull.visible(at, SHADOW_NEAR, away, Infinity));
      if (!seen && !casts) continue;
      const heights = hips ? OVER_HIPS : mode === 'path' ? ON_THE_WAY : OVER_SOLES;
      let inRoom = false;
      let rank = own ? 2 : seen ? 1 : 0;
      if (on.kind === 'part') {
        const ride = rideOf(on.craft);
        if (!ride) continue;
        let room: ReturnType<typeof roomAt> = null;
        for (const height of heights) room ??= roomAt(ride, v3.addScaled(p, up, height), mode === 'station' ? on.part : null);
        if (room === 'room' && !ride.roomsShown) continue;
        if (room === 'cabin') {
          // (Whoever goes in has faded on the way; who was set down in a seat of it is just not there.)
          if (mode === 'station') continue;
          rank = -1;
        }
        inRoom = room !== null || tunnelAt(v3.addScaled(p, up, CHEST));
      }
      let litIn: number | null | undefined = host.roomOf ? 0 : undefined;
      for (const height of heights) if (litIn === 0) litIn = host.roomOf!(v3.addScaled(v3.sub(p, eye), up, height));
      if (litIn === null) continue;
      found.push({ person, px, rank, near: wasDrawn(person.id) ? px * STAYS : px, room: true, seen, casts, inRoom, litIn });
    }
    found.sort((a, b) => b.rank - a.rank || b.near - a.near);
    // (Whoever has lost their place in the view, or has gone into the cabin that draws itself, is there until they are gone from it.)
    return found.filter((c, i) => {
      c.room = c.rank >= 0 && (i < most || c.rank === 2);
      if (c.room || (c.seen && wasDrawn(c.person.id))) return true;
      if (c.seen) waiting.add(c.person.id);
      return false;
    });
  };

  return {
    stats,
    complete: () => wanted.size === 0,
    head: () => ownHead,
    forget() {
      known.clear();
      waiting.clear();
    },
    draw(frame, busy) {
      snapshot = frame.snapshot;
      const { people = NOBODY, ut } = snapshot;
      stats.people = stats.instances = stats.fading = 0;
      ownHead = null;
      wanted.clear();
      [waited, waiting] = [waiting, waited];
      waiting.clear();
      if (people.length === 0) {
        known.clear();
        return;
      }
      frameIndex = frame.frameIndex;
      // They live by the clock on the wall at any warp. A leap is one either way; a smaller step back stops nobody.
      const rate = Math.max(1, snapshot.warp.factor), gone = (ut - universe.ut) / Math.max(rate, universe.rate);
      clock += gone > -FORGOTTEN ? Math.max(0, gone) : -gone;
      universe = { ut, rate };
      rides.clear();
      const eyes = EYES.has(frame.camera.mode);
      for (const candidate of candidatesOf(people, frame)) show(frame, candidate, eyes);
      for (const [id, { lastAt }] of known) if (frame.realTime - lastAt > FORGOTTEN) known.delete(id);
      dressUp(busy);
    },
  };
}
