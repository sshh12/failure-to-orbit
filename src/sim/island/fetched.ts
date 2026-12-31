/** WHERE SOMEBODY IS FETCHED TO who is in the water or drifts: judged from everything that is here, once, when they ask or their time is up. */
import type { PartKey } from '@/core/contracts/ids';
import { v3 } from '@/core/math/vec3';
import { falling, placeIn } from '../person/frames';
import { partFrame } from '../person/hold';
import { type Berth, FETCHED_WITHIN, nearest, shoreNear } from '../person/rescue';
import type { PartRuntime } from '../vessel/types';
import type { Way } from './boarding';
import type { IslandImpl } from './island';
import { around, type Somebody } from './persons';
import type { Surroundings } from './surroundings';

const NOBODY = 'Nobody is near enough to fetch you';

/** Every place of that name aboard something here that is over the water, and how far it is from somebody. */
function berths(island: IslandImpl, at: Surroundings, { person: p }: Somebody, mark: string): Berth[] {
  const me = at.now(p.frame);
  if (me === null) return [];
  const here = placeIn(me, p.p);
  const out: Berth[] = [];
  const look = (key: PartKey, part: PartRuntime): void => {
    const m = part.def.form?.marks.find((x) => x.id === mark);
    if (m === undefined) return;
    const frame = partFrame(key, m.on);
    const f = at.now(frame);
    const place = v3.fromTuple(m.at);
    if (f !== null && at.height(frame, place).ground > 0) out.push({ frame, p: place, away: v3.dist(placeIn(f, place), here) });
  };
  for (const { vessel } of island.recs) for (const part of vessel.parts) look({ craft: vessel.crafts[part.craft]!.craftId, part: part.instanceId }, part);
  for (const { body } of island.fixtures) for (const m of body?.modules ?? []) for (const s of m.sets) look({ craft: m.craft, part: s.part }, s.of);
  for (const { key, part } of at.partsAtHome(p.frame, p.p, FETCHED_WITHIN)) look(key, part);
  return out;
}

/**
 * They swim, or drift outside of everything. Whoever is in the air over ground or sea is not astray: they come down, and being fetched
 * would save them from the fall, or carry them where they like for a jump.
 */
function astray({ person: p }: Somebody, at: Surroundings): boolean {
  if (p.body.hurt >= 1) return false;
  return p.mode === 'swim' || (p.mode === 'float' && p.frame.kind !== 'body' && at.room(p.frame, p.p) === null && !falling(at.height(p.frame, p.p)));
}

/** What comes of it, or one sentence. */
export function fetchedTo(island: IslandImpl, s: Somebody): Way | string {
  const { person: p } = s;
  const at = around(island);
  if (!astray(s, at)) return 'Only for whoever is adrift';
  const berth = nearest(berths(island, at, s, island.deps.rules.person!.rescue.mark));
  if (berth !== null) return { op: { op: 'woke', frame: berth.frame, p: berth.p }, door: null };
  const base = island.frames.base(island.bodyId);
  const place = at.onBody(p.frame, p.p);
  if (place === null || !base.def.ocean || !base.hasTerrain || !island.deps.terrain.bodyLoaded(island.bodyId)) return NOBODY;
  const water = base.info.radius + base.seaLevel;
  if (v3.len(place) - water > FETCHED_WITHIN) return NOBODY;
  const shore = shoreNear(place, water, (dir) => island.deps.terrain.stableHeightAt(island.bodyId, dir, 0) - base.seaLevel);
  return shore === null ? NOBODY : { op: { op: 'woke', frame: { kind: 'body', body: island.bodyId }, p: shore }, door: null };
}
