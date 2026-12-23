/**
 * Scenes of wreckage for the weld rules (tests/unit/docking/pile.test.ts, tools/sim/pileCost.ts): the pieces the
 * mission stack sheds when it is staged, as pieces of other wrecks; a stack of apex covers that touch; the cloud
 * of 200 pieces beside a piloted craft.
 *
 * AND TWO SHARED SCENES FOR OTHER PACKAGES (contact-docking's builder 10, the lead's item 2; their guarantees are held by
 * tests/unit/docking/wreckScenes.test.ts on an island flown as a server flies one, `recordOps` and `compactOutcomes`
 * on). Each is a `SharedScene`: its members (the vessel and, for the piloted craft, `PILOT` at the helm, attended), the
 * rules it is flown under and its length; `islandOf` makes the island.
 *  - `wreckOfTens`, "A WRECK OF TENS OF OUTCOMES": a piloted craft and 34 pieces of wreckage THAT START APART (every two
 *    at least `TENS_START_GAP` m apart) AND MEET A FEW AT A TIME - GUARANTEED: MORE THAN 50 OUTCOMES AND FEWER THAN 200,
 *    of at least 20 members and of the piloted craft too; no second of the flight with more outcome bytes than HALF
 *    THE RULES' `limits.downstreamBytesPerSecond` (a pilot's link at the rules' rate carries it with room); nothing
 *    destroyed, broken or welded; no member added or taken away by the flight.
 *  - `pileTheWeldRuleTakes`, "A PILE THE WELD RULE TAKES": with the pair budget stated (`PILE_PAIR_BUDGET`, 1) -
 *    GUARANTEED: IT WELDS AT LEAST ONCE (at the first control tick: the panel into the tower, the panel's id retired), AND
 *    A WELDED PIECE IS RE-BROKEN (within the first second, by a collision: the panel again, as `pile~fairing#panel0~2`).
 * HOW THE MEMBERS ENTER, EXACTLY: by `Island.add` (or the island's `add` input), which leaves a member's reservation
 * 'none'. A member entered through `UniverseHost.enter` is an admitted copy the island is told is reserved ('granted'):
 * the weld rule takes it only once the universe has COMMITTED it (the host commits a copy on its first touch,
 * `UniverseHost.firstTouch`, and tells the island 'committed'), so a pile entered that way welds only after its pieces'
 * commits. The wreck of tens of outcomes needs no weld. `pileTheWeldRuleTakes` CANNOT BE ENTERED THROUGH A HOST: its
 * pieces start 2 mm inside each other, and so entered they are U5 clearing pairs (contact off) until they have been
 * apart; for a host there is the third scene.
 *
 * AND A THIRD (contact-docking's builder 17, request contact-docking-10, for the server's case of the welds' order at a
 * replica): `pileAHostWelds`, "A PILE A HOST WELDS" - its guarantees at the scene, held by wreckScenes.test.ts on a bare
 * island AND with every member entered through `UniverseHost.enter` by value (the piloted craft for its pilot's seat),
 * the island as the server's shard flies it (`recordOps`, `compactOutcomes`, the canonical cut).
 *
 * AND A FOURTH (contact-docking's builder 20, request contact-docking-12, for the client's ring across a weld AND THE LATER
 * BREAK): `pileAHostWeldsAndBreaks`, "A PILE A HOST WELDS AND THEN BREAKS" - entered apart as the third; the pair budget
 * welds a fairing panel into an escape tower more than 3 s after the scene's first touch, and within a second of the weld a
 * striker cuts the welded body and the panel is a member again under `<its id>~2`; held the same two ways.
 */
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import { Prng } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { ContactTuning } from '@/sim/contact/tuning';
import { comStateOf, createIsland, isDebris, type Island, type IslandDeps } from '@/sim/island';
import { cloneVessel, computeMassProps, vesselClearance, type Vessel } from '@/sim/vessel';
import { singleCraftVesselId } from '@/sim/vessel/ids';
import { rowRadius } from '@/universe/host';
import { input, islandAt, orbiter, PILOT, TICK0, type Setup } from '../sim-island/helpers';

export const EARTH_MU = 3.986004418e14;
export const LEO = 6_371_000 + 400_000;
export const LEO_SPEED = Math.sqrt(EARTH_MU / LEO);

/** The default rules with some of the contact numbers and of the docking numbers stated. */
export const wreckRules = (contact: Partial<ContactTuning>, docking: Partial<UniverseRules['docking']> = {}): UniverseRules => ({ ...DEFAULT_UNIVERSE_RULES, contact: { ...DEFAULT_UNIVERSE_RULES.contact, ...contact }, docking: { ...DEFAULT_UNIVERSE_RULES.docking, ...docking } });

/**
 * The pieces the stack sheds when it is staged, free debris with a lineage, lightest first: an apex cover of
 * 60 kg (a disc 0.30 m thick, 0.55 m in radius, on its craft's +Y from 0 to 0.30 m), four fairing panels of
 * 1.5 t (six wedges each, 10 m long), an escape tower of 3.8 t, and the heavier ones (a capsule adapter of 12 t
 * first).
 */
export function shedPieces(s: Setup): Vessel[] {
  const island = islandAt(s, 'earth');
  island.add(orbiter(s.defs, 'alpha', 2, EARTH_MU, LEO), { pilot: PILOT, attended: true });
  for (let press = 0; press < 9; press++) {
    island.applyInput(input(island.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }));
    for (let i = 0; i < 70; i++) island.step();
  }
  return island.members
    .map((m) => m.vessel)
    .filter((v) => v.crafts[0]!.parent !== null && isDebris(v) && v.hold === null)
    .map((v) => cloneVessel(v))
    .sort((a, b) => a.mp.mass - b.mp.mass);
}

/** A copy of a piece as the piece of another wreck: its own craft and vessel ids, at a place and a velocity relative to the orbit's point. */
export function debrisOf(piece: Vessel, wreck: string, at: Vec3, dv: Vec3 = v3.zero(), spin: Vec3 = v3.zero()): Vessel {
  const v = cloneVessel(piece);
  const craft = v.crafts[0]!;
  craft.parent = wreck;
  craft.craftId = `${wreck}.${craft.root}`;
  v.id = singleCraftVesselId(craft);
  v.r = v3.add({ x: LEO, y: 0, z: 0 }, at);
  v.v = v3.add({ x: 0, y: LEO_SPEED, z: 0 }, dv);
  v.w = v3.clone(spin);
  v.hold = null;
  v.anchor = null;
  v.surface = 'none';
  computeMassProps(v);
  return v;
}

/** The thickness of an apex cover's collider along its axis, m: covers this far apart along +Y touch face to face. */
export const COVER_THICKNESS = 0.3;

/**
 * THE CLOUD: a piloted capsule and 200 pieces (apex covers, fairing panels and escape towers, 60 kg to 3.8 t)
 * in a lattice ten by ten by two, `spacing` metres apart, each with up to 0.3 m/s and 0.1 rad/s of its own.
 * At 8 m the 10 m panels are in each other (one pile in mutual contact); at 30 m nothing is near anything.
 */
export function cloud(deps: IslandDeps, pieces: readonly Vessel[], spacing: number): Island {
  const island = createIsland(deps, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
  island.add(orbiter(deps.defs, 'alpha', 7, EARTH_MU, LEO, { x: 0, y: -60, z: 0 }), { pilot: PILOT, attended: true });
  const light = pieces.filter((p) => p.mp.mass <= 5000);
  const rng = new Prng(2026);
  for (let k = 0; k < 200; k++) {
    const at = { x: spacing * (k % 10), y: spacing * (Math.floor(k / 10) % 10), z: spacing * Math.floor(k / 100) };
    island.add(debrisOf(light[k % light.length]!, `wreck-${String(k).padStart(3, '0')}`, at, { x: 0.6 * (rng.next() - 0.5), y: 0.6 * (rng.next() - 0.5), z: 0.6 * (rng.next() - 0.5) }, { x: 0.2 * (rng.next() - 0.5), y: 0, z: 0.2 * (rng.next() - 0.5) }));
  }
  return island;
}

// ------------------------------------------------------------------------------------ the shared scenes

/** A member of a shared scene: the vessel as it enters, and the pilot at its helm (attended) when it has one. */
export interface SceneMember {
  vessel: Vessel;
  pilot?: string;
}

/** A shared scene: its members, the rules it is flown under, and how long it is flown, ticks. */
export interface SharedScene {
  members: SceneMember[];
  rules: UniverseRules;
  ticks: number;
}

/**
 * An island of a shared scene: every member put in by `Island.add` (no reservation), the pilot seated and attended;
 * nothing else set. The island takes THE SCENE'S OWN VESSELS and steps them: a scene is flown once (make it again for
 * another flight).
 */
export function islandOf(deps: IslandDeps, scene: SharedScene): Island {
  const island = createIsland({ ...deps, rules: scene.rules }, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
  for (const m of scene.members) island.add(m.vessel, m.pilot ? { pilot: m.pilot, attended: true } : {});
  return island;
}

/** Put `b` along +x from `a` so that their colliders are `gap` apart, to a micrometre (the two as they are otherwise). */
function apartAlongX(a: Vessel, b: Vessel, gap: number): void {
  for (let i = 0; i < 40 && Math.abs(vesselClearance(a, b) - gap) > 1e-6; i++) b.r.x += gap - vesselClearance(a, b);
}

/**
 * THE WRECK OF TENS OF OUTCOMES (`wreckOfTens`): a piloted capsule (`alpha`, `PILOT` at its helm, at the orbit's point)
 * and 34 pieces of wreckage of other wrecks (apex covers of 60 kg, fairing panels of 1.5 t, escape towers of 3.8 t:
 * `shedPieces`, level) THAT START APART - every piece at least `TENS_START_GAP` from every other and from the capsule -
 * AND MEET A FEW AT A TIME: `TENS_PAIRS` pairs of pieces, each pair 40 m from the next and from the capsule, closing at
 * `TENS_CLOSING` m/s, the k-th pair touching about (1 + `TENS_EVERY` k) s in; and two covers drifting onto the capsule at
 * 0.3 m/s, touching it at about 3 s and 9 s. Nothing is moved by value after the start; nothing is broken (every
 * meeting is slower than the parts' crash tolerances). Flown `ticks` (15 s).
 */
export const TENS_CLOSING = 0.5;
export const TENS_START_GAP = 0.4;
/** The pairs of pieces of the wreck of tens of outcomes, and the seconds between two meetings. */
export const TENS_PAIRS = 16;
export const TENS_EVERY = 0.6;
export function wreckOfTens(s: Setup, pieces: readonly Vessel[]): SharedScene {
  const light = pieces.filter((p) => p.mp.mass <= 5000);
  const members: SceneMember[] = [];
  const capsule = orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO);
  members.push({ vessel: capsule, pilot: PILOT });
  const level = (v: Vessel): Vessel => {
    v.q = quat.identity();
    return v;
  };
  for (let k = 0; k < TENS_PAIRS; k++) {
    const meets = 1 + TENS_EVERY * k;
    const at = { x: 40 * (1 + (k % 4)), y: 40 * Math.floor(k / 4), z: 0 };
    const a = level(debrisOf(light[(2 * k) % light.length]!, `wreck-a${String(k).padStart(2, '0')}`, at, { x: TENS_CLOSING / 2, y: 0, z: 0 }));
    const b = level(debrisOf(light[(2 * k + 1) % light.length]!, `wreck-b${String(k).padStart(2, '0')}`, v3.add(at, { x: 15, y: 0, z: 0 }), { x: -TENS_CLOSING / 2, y: 0, z: 0 }));
    apartAlongX(a, b, TENS_CLOSING * meets);
    members.push({ vessel: a }, { vessel: b });
  }
  // Two covers onto the capsule: from below along y, and from the side along z.
  const cover = light[0]!;
  const below = debrisOf(cover, 'wreck-c0', { x: 0, y: -20, z: 0 }, { x: 0, y: 0.3, z: 0 });
  for (let i = 0; i < 4; i++) below.r.y += -0.3 * 3 + vesselClearance(capsule, below);
  const side = debrisOf(cover, 'wreck-c1', { x: 0, y: 0, z: 20 }, { x: 0, y: 0, z: -0.3 });
  for (let i = 0; i < 4; i++) side.r.z += 0.3 * 9 - vesselClearance(capsule, side);
  members.push({ vessel: below }, { vessel: side });
  return { members, rules: DEFAULT_UNIVERSE_RULES, ticks: 15 * 120 };
}

/**
 * THE PILE THE WELD RULE TAKES (`pileTheWeldRuleTakes`): a piloted capsule (`alpha`, `PILOT`) 60 m off; three pieces of
 * ONE wreck ('pile') that touch - an escape tower of 3.8 t, a fairing panel of 1.5 t against its side and an apex cover
 * of 60 kg against another side, each 2 mm in it (TWO PAIRS IN CONTACT from the first step); and the capsule adapter of
 * 12 t of another wreck coming at the tower's far side at `PILE_STRIKE` m/s, a metre short of it at the start. Under the
 * rules' `contactPairBudget` stated at `PILE_PAIR_BUDGET` THE PANEL IS WELDED INTO THE TOWER at the first control tick
 * (the slower pair; the heavier stays); the adapter then strikes the tower and the g rule CUTS THE JOINT THE WELD MADE
 * (the panel's own 12 g): the panel BREAKS OFF AGAIN as a new craft under the id of its generation, `pile~fairing#panel0~2`
 * (its derived id is the retired one: the two are of one wreck). Flown `ticks` (6 s).
 * THE STRIKE'S SPEED UNDER THE CRASH LAW: the welded tower (5.3 t) meets the 12 t adapter at
 * |v_rel| x 12 / 17.3 and its struck part is destroyed over 6 m/s (from 8.65 m/s of closing); the panel's joint is cut by
 * the solve's change of velocity, (1 + restitution) times that, over the time in which the two struck parts give - about a twentieth of a second. The strike
 * is 8 m/s, inside that window (the tower meets the adapter at 5.55 m/s, its joint takes 13.6 g); it was 12 until the law.
 */
export const PILE_PAIR_BUDGET = 1;
export const PILE_STRIKE = 8;
/** The break's strike (`pileAHostWeldsAndBreaks`), in the same window as `PILE_STRIKE`'s: its tower is struck across the plane. */
export const BREAK_STRIKE = 7.5;
export function pileTheWeldRuleTakes(s: Setup, pieces: readonly Vessel[], strike = PILE_STRIKE): SharedScene {
  const cover = pieces[0]!;
  const panel = pieces.find((p) => p.mp.mass > 1000 && p.mp.mass <= 2000)!;
  const tower = pieces.find((p) => p.mp.mass > 3000 && p.mp.mass <= 5000)!;
  const heavy = pieces.find((p) => p.mp.mass > 10000)!;
  const level = (v: Vessel): Vessel => {
    v.q = quat.identity();
    return v;
  };
  const members: SceneMember[] = [{ vessel: orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO, { x: 0, y: -60, z: 0 }), pilot: PILOT }];
  // OF ONE WRECK ('pile'): the tower; a fairing panel against its +x side 2 mm in it, sliding at 1 cm/s (the slower pair:
  // the panel is welded into the tower, the heavier); a cover against its +z side at 6 cm/s.
  const base = level(debrisOf(tower, 'pile', v3.zero()));
  const slab = level(debrisOf(panel, 'pile', { x: 8, y: 0, z: 0 }, { x: 0, y: 0.01, z: 0 }));
  apartAlongX(base, slab, -0.002);
  const lid = level(debrisOf(cover, 'pile', { x: 0, y: 0, z: 8 }, { x: 0, y: 0.06, z: 0 }));
  for (let i = 0; i < 40 && Math.abs(vesselClearance(base, lid) + 0.002) > 1e-6; i++) lid.r.z += -0.002 - vesselClearance(base, lid);
  members.push({ vessel: base }, { vessel: slab }, { vessel: lid });
  // The capsule adapter of 12 t of another wreck, from -x onto the tower's other side, a metre short of it.
  const striker = level(debrisOf(heavy, 'striker', { x: -20, y: 0, z: 0 }, { x: strike, y: 0, z: 0 }));
  for (let i = 0; i < 40 && Math.abs(vesselClearance(striker, base) - 1) > 1e-6; i++) striker.r.x -= 1 - vesselClearance(striker, base);
  members.push({ vessel: striker });
  return { members, rules: wreckRules({ contactPairBudget: PILE_PAIR_BUDGET }), ticks: 6 * 120 };
}

/**
 * How far apart two vessels are AS U5 MEASURES IT (src/universe/claims.ts: a pair ends "when the two have first been
 * Ra + Rb + materialiseClearance apart", and a copy committed is paired with every copy whose sphere it is in): the
 * distance between their centres of mass less the radii of their rows (`rowRadius`, what the directory's row of each
 * carries), m.
 */
export function u5Gap(a: Vessel, b: Vessel): number {
  return v3.len(v3.sub(comStateOf(a).r, comStateOf(b).r)) - rowRadius(a) - rowRadius(b);
}

/** Put `v` on the circular orbit of the scenes, `along` metres along it from the orbit's point and `across` metres off its plane (+z), moving as that orbit does there with `dz` m/s across it. */
function onOrbit(v: Vessel, along: number, across: number, dz: number): void {
  const angle = along / LEO;
  v.r = { x: LEO * Math.cos(angle), y: LEO * Math.sin(angle), z: across };
  v.v = { x: -LEO_SPEED * Math.sin(angle), y: LEO_SPEED * Math.cos(angle), z: dz };
}

/** A shared scene that welds: what it guarantees, besides its members, rules and length. */
export interface WeldScene extends SharedScene {
  /** The welds it makes within `ticks`, at least (`WELD_PAIRS` less the rules' `contactPairBudget`). */
  welds: number;
  /** When the k-th pair's covers touch, s from the start (their gap over their closing speed). */
  meets: number[];
  /** How far apart (`u5Gap`) every two members are at the start, at least, m: the rules' `materialiseClearance` and one metre. */
  startGap: number;
  /** How fast the two covers of a pair close, m/s: half the rules' `restitutionMinSpeed` (they meet in a resting contact, no bounce). */
  closing: number;
}

/** The pairs of covers of the pile a host welds, and the seconds between two pairs' meetings. */
export const WELD_PAIRS = 3;
export const WELD_EVERY = 1;

/**
 * THE PILE A HOST WELDS (`pileAHostWelds`): a piloted capsule (`alpha`, `PILOT` at its helm)
 * and `WELD_PAIRS` PAIRS OF APEX COVERS of 60 kg (`shedPieces`' lightest), every cover a piece of a wreck of its own
 * (`weld-a<k>`, `weld-b<k>`: debris with a lineage), the covers of a pair face to face across the orbit's plane (their
 * axis along BCI z) and CLOSING ON EACH OTHER across it; the pairs side by side along the orbit, the capsule behind the
 * first. Every number is the rules' it is flown under (`rules`, default the pair budget stated at `PILE_PAIR_BUDGET`):
 *
 *  1. THE MEMBERS START APART, ON CLOSING PATHS: every two members at least `startGap` = `claim.materialiseClearance` + 1 m
 *     apart AS U5 MEASURES IT (`u5Gap`), so no pair is a clearing pair of U5 when it is admitted or committed; the
 *     pairs and the capsule stay that far from each other for the whole flight (the covers move across the plane only,
 *     on the circular orbit's own velocity there: nothing drifts along it); the two covers of a pair close at `closing`
 *     = half `contact.restitutionMinSpeed` - A RESTING CONTACT, NO BOUNCE: they come to rest on each other - which is
 *     under every part's crash tolerance (nothing breaks). The k-th pair touches at `meets[k]` = the first's time (its
 *     covers `startGap` apart) + k `WELD_EVERY` s.
 *  2. THEY MEET AND ARE WELDED BY THE PAIR BUDGET: one pair in contact is within a budget of one; each later pair makes
 *     two, and the slowest pair of covers that touch is welded (rule 'contact', a `remove` and a `replace`): AT LEAST
 *     `welds` = `WELD_PAIRS` - `contactPairBudget` WELDS WITHIN `ticks` (the last meeting and one `WELD_EVERY` more), on a
 *     bare island and through a host, where each weld comes after the commits the host makes on the first touch.
 *  3. THE PILOTED CRAFT IS NEVER TOUCHED AND NOT DESTROYED: nothing comes within `startGap` of it.
 *  4. No second of the flight with more outcome bytes than half the rules' `limits.downstreamBytesPerSecond`.
 *  5. Flown `ticks`. Deterministic: a function of its members (made again, flown again: one island).
 */
export function pileAHostWelds(s: Setup, pieces: readonly Vessel[], rules: UniverseRules = wreckRules({ contactPairBudget: PILE_PAIR_BUDGET })): WeldScene {
  const startGap = rules.claim.materialiseClearance + 1;
  const closing = rules.contact.restitutionMinSpeed / 2;
  const cover = pieces[0]!;
  // The covers' axis (VES +Y) across the orbit's plane: a pair's faces meet along BCI z.
  const across = quat.fromTo({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 });
  const coverOf = (wreck: string): Vessel => {
    const v = debrisOf(cover, wreck, v3.zero());
    v.q = quat.clone(across);
    return v;
  };
  // Two covers, the upper `gap` above the lower along z (to a micrometre), each closing at half `closing`, meeting about z = 0.
  const pairAt = (k: number, along: number, gap: number): [Vessel, Vessel] => {
    const a = coverOf(`weld-a${k}`);
    const b = coverOf(`weld-b${k}`);
    onOrbit(a, along, -gap / 2 - COVER_THICKNESS, closing / 2);
    onOrbit(b, along, gap / 2, -closing / 2);
    for (let i = 0; i < 40 && Math.abs(vesselClearance(a, b) - gap) > 1e-6; i++) b.r.z += gap - vesselClearance(a, b);
    return [a, b];
  };
  // THE FIRST PAIR'S GAP: its covers `startGap` apart as U5 measures them.
  let gap0 = startGap;
  for (let i = 0; i < 40; i++) {
    const [a, b] = pairAt(0, 0, gap0);
    const off = startGap - u5Gap(a, b);
    if (Math.abs(off) < 1e-6) break;
    gap0 += off;
  }
  const meets = Array.from({ length: WELD_PAIRS }, (_, k) => gap0 / closing + k * WELD_EVERY);
  // THE PAIRS SIDE BY SIDE ALONG THE ORBIT: two covers of neighbouring pairs, both at rest about z = 0 (the nearest they
  // come), are `startGap` apart as U5 measures them.
  const radius = rowRadius(coverOf('probe'));
  const spacing = startGap + 2 * radius;
  const members: SceneMember[] = [];
  const covers: Vessel[] = [];
  for (let k = 0; k < WELD_PAIRS; k++) covers.push(...pairAt(k, k * spacing, closing * meets[k]!));
  // THE CAPSULE behind the first pair, `startGap` from a cover at rest where the first pair meets (the nearest any comes).
  const capsule = orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO);
  const probe = coverOf('probe');
  onOrbit(probe, 0, -COVER_THICKNESS / 2, 0);
  let behind = startGap + rowRadius(capsule) + radius;
  for (let i = 0; i < 40; i++) {
    onOrbit(capsule, -behind, 0, 0);
    const off = startGap - u5Gap(capsule, probe);
    if (Math.abs(off) < 1e-6) break;
    behind += off;
  }
  members.push({ vessel: capsule, pilot: PILOT });
  for (const v of covers) members.push({ vessel: v });
  const last = meets[WELD_PAIRS - 1]!;
  return { members, rules, ticks: Math.ceil((last + WELD_EVERY) * 120), welds: WELD_PAIRS - rules.contact.contactPairBudget, meets, startGap, closing };
}

/**
 * A piece's ORIGIN `along` metres along the scenes' circular orbit and `across` off its plane, its CENTRE OF MASS AT THE
 * ORBIT'S RADIUS and moving as the orbit does where that centre is, with `dz` across the plane. (A piece whose origin sits on
 * the orbit with its centre of mass off it radially drifts along the orbit, 3/2 n x the offset a second: over the long
 * approaches of a scene a host can enter, a pair of unlike pieces slides past the place it was meant to meet at.)
 */
function comAtRadius(v: Vessel, along: number, across: number, dz: number): void {
  const angle = along / LEO;
  const er = { x: Math.cos(angle), y: Math.sin(angle), z: 0 };
  const et = { x: -Math.sin(angle), y: Math.cos(angle), z: 0 };
  const com = quat.rotate(v.q, v.mp.com);
  const radial = LEO - v3.dot(com, er);
  v.r = { x: radial * er.x, y: radial * er.y, z: across };
  const at = angle + v3.dot(com, et) / LEO;
  v.v = { x: -LEO_SPEED * Math.sin(at), y: LEO_SPEED * Math.cos(at), z: dz };
}

/** A shared scene that welds and then breaks the welded body again (`pileAHostWeldsAndBreaks`): what it states besides its members. */
export interface BreakScene extends SharedScene {
  /** How far apart (`u5Gap`) every two members are at the start, at least, m, and how fast each slow pair closes, m/s (as `WeldScene`'s). */
  startGap: number;
  closing: number;
  /** When the pile (the tower and the panel) touches, and when the trigger pair does, s from the start. */
  meets: [number, number];
  /** When the striker meets the tower, s from the start, and how fast, m/s. */
  strikeAt: number;
  strike: number;
  /** The members by role: the tower (the body the weld makes), the panel (the piece welded into it and broken off again), the trigger pair, the striker. */
  tower: string;
  panel: string;
  trigger: [string, string];
  striker: string;
}

/** From the pile's touch to the trigger pair's (the weld), and from that to the strike, s. */
export const BREAK_AFTER_TOUCH = 4;
export const BREAK_AFTER_WELD = 0.5;
/** Where in its tick the striker meets the tower (a fraction of the tick from its start). */
export const STRIKE_PHASE = 0.25;

/**
 * THE PILE A HOST WELDS AND THEN BREAKS (`pileAHostWeldsAndBreaks`; request contact-docking-12, after builder 18's two tries):
 * `pileTheWeldRuleTakes`' pile - an escape tower and a fairing panel of ONE wreck ('pile') and the 12 t capsule adapter of
 * another ('striker') - TURNED SO THAT WHAT MET ALONG x MEETS ACROSS THE ORBIT'S PLANE (z), where the motion off the plane is
 * the orbit's own oscillation at the mean motion n; ENTERED APART as `pileAHostWelds`' members are; with A TRIGGER PAIR OF TWO
 * ESCAPE TOWERS of other wrecks ('trig-a', 'trig-b') beside it along the orbit, and the piloted capsule behind. Every number
 * is the rules' (`rules`, default the pair budget stated at `PILE_PAIR_BUDGET`) or derived:
 *
 *  1. THE MEMBERS START APART: every two at least `startGap` = `claim.materialiseClearance` + 1 m apart as U5 measures it
 *     (`u5Gap`; the tower and the panel exactly); the pile's two and the trigger's two close at `closing` = half
 *     `contact.restitutionMinSpeed` (a resting contact, no bounce, under every crash tolerance), their momenta opposite (they
 *     rest where they meet). Every centre of mass at the orbit's radius (`comAtRadius`): nothing drifts along it.
 *  2. THE PANEL TOUCHES THE TOWER at `meets[0]` (the first touch of the scene) and rests on it; one pair in contact is within
 *     the budget of one. THE TRIGGER PAIR meets at `meets[1]` = `meets[0]` + `BREAK_AFTER_TOUCH`: two pairs, over the budget,
 *     and the slowest pair that touches - the pile, at rest - is WELDED (rule 'contact': the panel, the lighter, into the
 *     tower; a `remove` and a `replace`) as the trigger pair comes within the pass's reach, MORE THAN 3 s AFTER THE FIRST
 *     TOUCH. (The trigger's towers are each heavier than the panel and still closing when they touch: never the slowest.)
 *  3. THE BREAK: the striker comes up the pile's axis from far below the plane (z(t) = z0 cos(n t) + (v / n) sin(n t), z0
 *     such that it meets the tower where the pile rests) at `strike` = `BREAK_STRIKE` and meets the tower at `strikeAt` =
 *     `meets[1]` + `BREAK_AFTER_WELD` - WITHIN A SECOND OF THE WELD: the crash rule's g of the welded body is over the
 *     panel's joint (as in `pileTheWeldRuleTakes`), THE JOINT THE WELD MADE IS CUT (a `split` of the welded body) and the
 *     panel is a new member under the id of its next generation, `<panel>~2` (its own id retired by the weld).
 *  4. THE PILOTED CRAFT IS NEVER TOUCHED AND NOT DESTROYED: behind the pile, `startGap` from the tower, the panel and the
 *     striker where it meets the tower, as U5 measures it.
 *  5. Flown `ticks` (a second past the strike). Deterministic: a function of its members.
 */
export function pileAHostWeldsAndBreaks(s: Setup, pieces: readonly Vessel[], rules: UniverseRules = wreckRules({ contactPairBudget: PILE_PAIR_BUDGET })): BreakScene {
  const startGap = rules.claim.materialiseClearance + 1;
  const closing = rules.contact.restitutionMinSpeed / 2;
  const n = Math.sqrt(EARTH_MU / LEO ** 3);
  const turn = quat.fromTo({ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
  const turned = (piece: Vessel, wreck: string): Vessel => {
    const v = debrisOf(piece, wreck, v3.zero());
    v.q = quat.clone(turn);
    return v;
  };
  const towerPiece = pieces.find((p) => p.mp.mass > 3000 && p.mp.mass <= 5000)!;
  const panelPiece = pieces.find((p) => p.mp.mass > 1000 && p.mp.mass <= 2000)!;
  const heavy = pieces.find((p) => p.mp.mass > 10000)!;
  /** A pair, `hi` on the +z side of `lo` at `along`, `gap` apart (to a micrometre), closing at `closing` with opposite momenta. */
  const pairAt = (lo: Vessel, hi: Vessel, along: number, gap: number): void => {
    const ml = lo.mp.mass;
    const mh = hi.mp.mass;
    comAtRadius(lo, along, 0, (closing * mh) / (ml + mh));
    comAtRadius(hi, along, 8, (-closing * ml) / (ml + mh));
    for (let i = 0; i < 40 && Math.abs(vesselClearance(lo, hi) - gap) > 1e-6; i++) hi.r.z += gap - vesselClearance(lo, hi);
  };
  // A centre of mass's place across the plane is z0 cos(n t) + (vz / n) sin(n t); a pair touches when its centres' separation
  // is what it is at the touch (the separation now less the pair's clearance: they move along z alone).
  /** The offset across the plane of a piece's centre of mass from its origin (constant: no piece of the scene turns). */
  const comZ = (v: Vessel): number => quat.rotate(v.q, v.mp.com).z;
  /** Where a centre of mass is across the plane at `t`, from where it is now. */
  const zAt = (v: Vessel, t: number): number => (v.r.z + comZ(v)) * Math.cos(n * t) + (v.v.z / n) * Math.sin(n * t);
  /** When the pair (`lo`, `hi`, as placed) touches, s: the first root, by bisection (counted). */
  const meetOf = (lo: Vessel, hi: Vessel): number => {
    const Z = hi.r.z + comZ(hi) - lo.r.z - comZ(lo);
    const dv = hi.v.z - lo.v.z;
    const atTouch = Z - vesselClearance(lo, hi);
    const sep = (t: number): number => Z * Math.cos(n * t) + (dv / n) * Math.sin(n * t) - atTouch;
    let a = 0;
    let b = 1;
    for (let i = 0; i < 40 && sep(b) > 0; i++) b *= 2;
    for (let i = 0; i < 100; i++) {
      const m = (a + b) / 2;
      if (sep(m) > 0) a = m;
      else b = m;
    }
    return (a + b) / 2;
  };
  /** The clearance a pair closing at `closing` needs now to touch at `t`, its centres `atTouch` apart across the plane at the touch. */
  const gapFor = (t: number, atTouch: number): number => (atTouch * (1 - Math.cos(n * t)) + (closing / n) * Math.sin(n * t)) / Math.cos(n * t);
  // THE PILE: the tower about the plane, the panel on its +z side (where it lay on the tower's +x), `startGap` apart as U5 measures it.
  const tower = turned(towerPiece, 'pile');
  const panel = turned(panelPiece, 'pile');
  let gap0 = startGap;
  for (let i = 0; i < 40; i++) {
    pairAt(tower, panel, 0, gap0);
    const off = startGap - u5Gap(tower, panel);
    if (Math.abs(off) < 1e-6) break;
    gap0 += off;
  }
  const t0 = meetOf(tower, panel);
  // THE TRIGGER PAIR along the orbit, `startGap` from the pile's two at least, meeting `BREAK_AFTER_TOUCH` after the pile.
  const trigA = turned(towerPiece, 'trig-a');
  const trigB = turned(towerPiece, 'trig-b');
  let along = 2 * Math.max(rowRadius(tower), rowRadius(panel)) + startGap;
  pairAt(trigA, trigB, along, 1);
  const trigAtTouch = trigB.r.z + comZ(trigB) - trigA.r.z - comZ(trigA) - vesselClearance(trigA, trigB);
  for (let i = 0; i < 60; i++) {
    pairAt(trigA, trigB, along, gapFor(t0 + BREAK_AFTER_TOUCH, trigAtTouch));
    const least = Math.min(...[trigA, trigB].flatMap((x) => [tower, panel].map((y) => u5Gap(x, y))));
    if (least >= startGap) break;
    along += startGap - least + 0.5;
  }
  const t1 = meetOf(trigA, trigB);
  // THE STRIKER from below the plane onto the tower's -z side (where it came from -x), meeting it where the pile rests, A
  // QUARTER INTO A TICK (`STRIKE_PHASE`): the crash rule's g is the impulse of the tick, and a striker
  // that meets the tower in a tick's last sub-step carries a quarter of it before its own part is destroyed at the tick's
  // end - its g then under the panel's joint (found flying this scene: a strike at 0.8 of a tick cut nothing).
  const strikeAt = (Math.round((t1 + BREAK_AFTER_WELD) * 120) + STRIKE_PHASE) / 120;
  const striker = turned(heavy, 'striker');
  const zTower = tower.r.z;
  tower.r.z = zAt(tower, t0) - comZ(tower);
  comAtRadius(striker, 0, -30, BREAK_STRIKE);
  for (let i = 0; i < 40 && Math.abs(vesselClearance(striker, tower)) > 1e-6; i++) striker.r.z += vesselClearance(striker, tower);
  const zMeet = striker.r.z + comZ(striker);
  tower.r.z = zTower;
  // THE CAPSULE behind the pile: `startGap` from the tower, the panel and the striker where it meets the tower, at least.
  const capsule = orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO);
  const nearest = (): number => Math.min(u5Gap(capsule, tower), u5Gap(capsule, panel), u5Gap(capsule, striker));
  let behind = startGap + rowRadius(capsule) + rowRadius(striker);
  for (let i = 0; i < 60; i++) {
    comAtRadius(capsule, -behind, 0, 0);
    if (nearest() >= startGap) break;
    behind += startGap - nearest() + 0.5;
  }
  comAtRadius(striker, 0, (zMeet - (BREAK_STRIKE / n) * Math.sin(n * strikeAt)) / Math.cos(n * strikeAt) - comZ(striker), BREAK_STRIKE);
  const members: SceneMember[] = [{ vessel: capsule, pilot: PILOT }, { vessel: tower }, { vessel: panel }, { vessel: trigA }, { vessel: trigB }, { vessel: striker }];
  return {
    members,
    rules,
    ticks: Math.ceil((strikeAt + 1) * 120),
    startGap,
    closing,
    meets: [t0, t1],
    strikeAt,
    strike: BREAK_STRIKE,
    tower: tower.id,
    panel: panel.id,
    trigger: [trigA.id, trigB.id],
    striker: striker.id,
  };
}
