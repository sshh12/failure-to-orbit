/**
 * WHAT CAN BE DONE WITH THE THING ONE POINTS AT: goals ready to be planned, best first, six at most. A goal that cannot be is there too, with
 * the reason: a grey button that explains beats a missing one. It is asked at every tap, so it looks at what is at hand and plans nothing.
 */
import type { BodyDef, BodyId } from '@/core/contracts/defs';
import type { CraftId, PartKey, PlaceId, SettlementId } from '@/core/contracts/ids';
import type { Capabilities, Goal, PlaceRef, PlanState, Strip } from '@/core/contracts/plan';
import { facesFit } from '@/core/defs/sockets';
import { hasGround, lowOf } from './body';
import { metres } from './say';
import { combinations } from './state';

export type Target =
  | { kind: 'body'; body: BodyId }
  | { kind: 'point'; body: BodyId; lat: number; lon: number; water: boolean; /** rad */ slope: number | null }
  | { kind: 'place'; id: PlaceId; body: BodyId }
  | {
      kind: 'craft';
      craft: CraftId;
      body: BodyId;
      ports: { key: PartKey; cls: string; free: boolean }[];
      strips: { id: string; role: Strip['role']; length: number }[];
      moving: 'orbit' | 'surface' | 'air' | 'landed';
    }
  | { kind: 'slot'; settlement: SettlementId; slot: string; body: BodyId; onGround: boolean };

/** What of the player's own craft an offer depends on. */
export type OwnCraft = Pick<PlanState, 'craft' | 'body' | 'landed' | 'loads'> & {
  /** The port of its own, or of its load, that is docked to the craft one points at. */
  heldBy: PartKey | null;
  /** What it carries and could set down. */
  carries: CraftId | null;
};

export interface Offer {
  goal: Goal;
  label: string;
  blocked: string | null;
}

const MOST = 6;
/** Where a ship waits beside another, and a plane circles over a point, m. */
const BESIDE = 100;
const CIRCLE = 1000;

type Medium = 'space' | 'air' | 'ground' | 'sea' | null;

function mediumOf(caps: Capabilities): Medium {
  if (caps.ground) return 'ground';
  if (caps.sea) return 'sea';
  if (caps.air) return 'air';
  return [...combinations(caps)].some((c) => c.space) ? 'space' : null;
}

const some = (caps: Capabilities, has: (c: Capabilities) => unknown): boolean => [...combinations(caps)].some(has);

const GO: Record<NonNullable<Medium>, string> = { space: 'Land here', air: 'Fly over it', ground: 'Drive here', sea: 'Sail here' };
const CANNOT_MOVE = 'It cannot move by itself.';
const LOADED = 'It is loaded already.';

/** Down onto ground: what it lands with, or null when all is there. */
function landing(caps: Capabilities, body: BodyDef | undefined): string | null {
  if (!body) return null;
  if (!hasGround(body)) return `${body.name} has no ground.`;
  if (body.atmosphere === null) return some(caps, (c) => c.space?.legs) ? null : 'No landing legs.';
  if (!some(caps, (c) => c.space?.shield)) return 'No heat shield.';
  return some(caps, (c) => c.space?.legs ?? c.space?.chutes) ? null : 'No landing legs and no parachutes.';
}

function ofBody(target: Extract<Target, { kind: 'body' }>, medium: Medium, caps: Capabilities, body: BodyDef | undefined): Offer[] {
  if (!body) return [];
  const low = lowOf(body);
  const away = medium === 'space' ? null : medium === null ? CANNOT_MOVE : 'This craft cannot leave the ground, the water or the air.';
  return [
    { goal: { kind: 'orbit', body: target.body, pe: low, ap: low, plane: 'any' }, label: 'Orbit it', blocked: away },
    // (Where to land is chosen by pointing at the ground: the goal here is the middle of the map, and the page asks for a place first.)
    { goal: { kind: 'reach', at: { kind: 'point', body: target.body, lat: 0, lon: 0 }, arrive: 'stop' }, label: 'Land', blocked: away ?? landing(caps, body) ?? 'Choose a place on the ground.' },
  ];
}

function ofPoint(target: Extract<Target, { kind: 'point' }>, own: OwnCraft, medium: Medium, caps: Capabilities, body: BodyDef | undefined): Offer[] {
  const at: PlaceRef = { kind: 'point', body: target.body, lat: target.lat, lon: target.lon };
  if (medium === null) return [{ goal: { kind: 'reach', at, arrive: 'stop' }, label: GO.space, blocked: CANNOT_MOVE }];
  let blocked: string | null = null;
  if (medium !== 'space' && target.body !== own.body) blocked = 'It cannot go to another world.';
  else if (medium === 'ground' && target.water) blocked = 'There is water.';
  else if (medium === 'sea' && !target.water) blocked = 'There is no water.';
  else if (medium === 'ground' && target.slope !== null && target.slope > caps.ground!.grade) blocked = 'Too steep there.';
  else if (medium === 'space') {
    const slope = Math.max(...[...combinations(caps)].map((c) => c.space?.legs?.slope ?? 0));
    blocked = landing(caps, body) ?? (slope > 0 && target.slope !== null && target.slope > slope ? 'Too steep there.' : null);
  }
  const goal: Goal = medium === 'air' ? { kind: 'reach', at, height: CIRCLE, arrive: 'hold' } : { kind: 'reach', at, arrive: 'stop' };
  return [{ goal, label: GO[medium], blocked }];
}

function ofCraft(target: Extract<Target, { kind: 'craft' }>, own: OwnCraft, medium: Medium, caps: Capabilities): Offer[] {
  const ports = [...combinations(caps)].flatMap((c) => c.ports);
  if (target.craft === own.craft) return [{ goal: { kind: 'hold', seconds: null }, label: 'Stay here', blocked: null }];
  if (own.heldBy !== null) return [{ goal: { kind: 'undock', own: own.heldBy }, label: 'Undock', blocked: null }];
  if (own.loads.includes(target.craft)) return [{ goal: { kind: 'load', craft: target.craft }, label: 'Take it up', blocked: LOADED }];
  const out: Offer[] = [];
  const strip = caps.air && target.strips.filter((x) => x.role === 'landing').sort((a, b) => b.length - a.length)[0];
  if (caps.air && strip) {
    const short = !caps.air.hook && strip.length < caps.air.land;
    out.push({
      goal: { kind: 'reach', at: { kind: 'craft', craft: target.craft, drive: strip.id }, arrive: 'stop' },
      label: 'Land on it',
      blocked: short ? `Its deck is ${metres(strip.length)}, this craft needs ${metres(caps.air.land)}.` : null,
    });
  }
  const reachable = medium === null ? CANNOT_MOVE : medium !== 'space' && target.body !== own.body ? 'It is on another world.' : null;
  const beside = reachable ?? (target.moving === 'landed' && medium === 'space' ? 'It stands on the ground.' : null);
  if (medium !== 'air' && (target.ports.length > 0 || medium === 'space')) {
    const fits = target.ports.filter((p) => ports.some((q) => facesFit(q, { cls: p.cls, mates: [] })));
    const port = fits.find((p) => p.free) ?? fits[0] ?? target.ports[0];
    const no = ports.length === 0 ? 'No docking port.' : target.ports.length === 0 ? 'It has no docking port.' : fits.length === 0 ? 'No port that fits.' : fits.some((p) => p.free) ? null : 'Its ports are taken.';
    out.push({ goal: { kind: 'dock', with: port ? { kind: 'port', key: port.key } : { kind: 'craft', craft: target.craft } }, label: 'Dock', blocked: beside ?? no });
  }
  if (caps.latches.length > 0) out.push({ goal: { kind: 'load', craft: target.craft }, label: 'Take it up', blocked: own.carries === null ? reachable : LOADED });
  out.push({ goal: { kind: 'meet', with: target.craft, distance: BESIDE }, label: 'Stay beside it', blocked: beside });
  return out;
}

function ofSlot(target: Extract<Target, { kind: 'slot' }>, own: OwnCraft, medium: Medium, caps: Capabilities, body: BodyDef | undefined): Offer[] {
  const at: PlaceRef = { kind: 'slot', settlement: target.settlement, slot: target.slot };
  const reachable = medium === null ? CANNOT_MOVE : medium !== 'space' && target.body !== own.body ? 'It is on another world.' : null;
  const out: Offer[] = [];
  if (own.carries !== null) out.push({ goal: { kind: 'place', craft: own.carries, slot: at, join: true }, label: 'Put the load there', blocked: reachable });
  if (target.onGround) out.push({ goal: { kind: 'reach', at, arrive: 'stop' }, label: medium === 'space' ? 'Land there' : 'Go there', blocked: reachable ?? (medium === 'space' ? landing(caps, body) : null) });
  else if (own.carries === null) out.push({ goal: { kind: 'dock', with: at }, label: 'Dock there', blocked: reachable ?? (some(caps, (c) => c.ports.length > 0) ? null : 'No docking port.') });
  return out;
}

export function offersFor(target: Target, own: OwnCraft, caps: Capabilities, bodies: Readonly<Record<BodyId, BodyDef>>): Offer[] {
  const medium = mediumOf(caps);
  const body = bodies[target.body];
  const offers = (): Offer[] => {
    switch (target.kind) {
      case 'body':
        return ofBody(target, medium, caps, body);
      case 'point':
        return ofPoint(target, own, medium, caps, body);
      case 'craft':
        return ofCraft(target, own, medium, caps);
      case 'slot':
        return ofSlot(target, own, medium, caps, body);
      case 'place':
        return [
          {
            goal: { kind: 'reach', at: { kind: 'place', id: target.id }, arrive: 'stop' },
            label: medium === 'space' ? 'Land there' : 'Go there',
            blocked: medium === null ? CANNOT_MOVE : medium !== 'space' && target.body !== own.body ? 'It is on another world.' : medium === 'space' ? landing(caps, body) : null,
          },
        ];
    }
  };
  // (What can be done stands before what cannot; within each the best is first.)
  return offers()
    .sort((a, b) => Number(a.blocked !== null) - Number(b.blocked !== null))
    .slice(0, MOST);
}
