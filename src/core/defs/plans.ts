/**
 * PLANS OF TOWNS AND STATIONS (data/defs/plans/<id>.json, src/core/contracts/townPlan.ts), held to what everybody who follows one
 * relies on: every name means one place, every join leads to a slot, no door is given to two, and some order fills all of it.
 */
import type { DefLibrary } from '../contracts/defs';
import type { PlanSlot, PlanSpot, TownPlan } from '../contracts/townPlan';

type Refuse = (file: string, what: string) => never;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isName = (x: unknown): x is string => typeof x === 'string' && x.trim() !== '';
const isPoint = (x: unknown): x is [number, number] => Array.isArray(x) && x.length === 2 && x.every(isNumber);

export function checkPlans(lib: Pick<DefLibrary, 'plans' | 'bodies'>, refuse: Refuse): void {
  for (const [id, plan] of Object.entries(lib.plans ?? {})) checkPlan(plan, new Set(Object.keys(lib.bodies)), (what) => refuse(`plans/${id}.json`, what));
}

/** Throws, by `refuse`, at the first thing in `plan` nobody could build by. */
export function checkPlan(plan: TownPlan, bodies: ReadonlySet<string>, refuse: (what: string) => never): void {
  if (!isName(plan.name)) refuse('"name" must be a non-empty string');
  if (!Array.isArray(plan.slots) || plan.slots.length === 0) refuse('"slots" must be a non-empty list');
  if (!Array.isArray(plan.sites) || !Array.isArray(plan.spots)) refuse('"sites" and "spots" must be lists (they may be empty)');
  const { orbit } = plan;
  if (orbit !== null) {
    if (!isObject(orbit) || !bodies.has(orbit.body) || !(isNumber(orbit.altitude) && orbit.altitude > 0) || !(isNumber(orbit.inclinationDeg) && orbit.inclinationDeg >= 0 && orbit.inclinationDeg <= 180)) refuse('"orbit" must be null or a known "body", an "altitude" in metres and an "inclinationDeg" from 0 to 180');
    if (plan.sites.length > 0 || plan.spots.length > 0) refuse('a plan in orbit has no sites and no spots on the ground');
  }

  const names = new Set<string>();
  const take = (id: unknown, taken: Set<string>, what: string): void => {
    if (!isName(id)) refuse(`${what} needs a non-empty string "id"`);
    if (taken.has(id as string)) refuse(`"${String(id)}" names two places: ids of slots and spots are unique together`);
    taken.add(id as string);
  };
  for (const s of plan.slots) take(s.id, names, 'every slot');
  for (const s of plan.slots) checkSlot(s, plan, refuse);
  for (const s of plan.spots) {
    take(s.id, names, 'every spot');
    checkSpot(s, 'the layout', refuse);
  }
  const sites = new Set<string>();
  for (const site of plan.sites) {
    take(site.id, sites, 'every site');
    const at = `site "${site.id}"`;
    if (!isName(site.name)) refuse(`${at}: "name" must be a non-empty string`);
    if (!bodies.has(site.body)) refuse(`${at}: unknown body "${String(site.body)}"`);
    if (!isNumber(site.lat) || Math.abs(site.lat) > 90 || !isNumber(site.lon) || Math.abs(site.lon) > 180 || !isNumber(site.headingDeg)) refuse(`${at} needs "lat", "lon" and "headingDeg" in degrees`);
    if (!Array.isArray(site.spots)) refuse(`${at}: "spots" must be a list`);
    const here = new Set(names);
    for (const s of site.spots) {
      take(s.id, here, `every spot of ${at}`);
      checkSpot(s, at, refuse);
    }
  }
  checkJoins(plan, refuse);
  checkOrder(plan, refuse);
}

function checkSlot(s: PlanSlot, plan: TownPlan, refuse: (what: string) => never): void {
  const at = `slot "${s.id}"`;
  if (!Array.isArray(s.accepts) || s.accepts.length === 0 || !s.accepts.every(isName)) refuse(`${at}: "accepts" must name at least one class`);
  if (!isNumber(s.headingDeg)) refuse(`${at}: "headingDeg" must be a number`);
  if (plan.orbit === null ? !isPoint(s.at) : s.at !== null) refuse(plan.orbit === null ? `${at}: "at" must be [x, y] in metres` : `${at}: "at" must be null: in orbit the place follows from "join"`);
  const o = s.outline;
  if (o !== undefined && !(Array.isArray(o) && o.length === 4 && o.every(isNumber) && o[0] < o[2] && o[1] < o[3])) refuse(`${at}: "outline" must be [x0, y0, x1, y1] with x0 < x1 and y0 < y1`);
  if (!Array.isArray(s.join) || !Array.isArray(s.after)) refuse(`${at}: "join" and "after" must be lists (they may be empty)`);
}

function checkSpot(s: PlanSpot, where: string, refuse: (what: string) => never): void {
  if (!isPoint(s.at) || !isNumber(s.headingDeg) || !(isNumber(s.radius) && s.radius > 0) || !isName(s.kind)) refuse(`spot "${s.id}" of ${where} needs "at" [x, y], "headingDeg", a positive "radius" and a "kind"`);
}

/** A door has one door across from it. */
function checkJoins(plan: TownPlan, refuse: (what: string) => never): void {
  const slots = new Map(plan.slots.map((s) => [s.id, s]));
  const used = new Map<string, string>();
  const use = (slot: string, socket: unknown, by: string): void => {
    if (!isName(socket)) refuse(`slot "${by}": a join needs "slot", "socket" and "own"`);
    const door = `${slot}:${String(socket)}`;
    if (used.has(door)) refuse(`"${door}" is joined by "${used.get(door)}" and by "${by}": a socket takes one`);
    used.set(door, by);
  };
  for (const s of plan.slots) {
    for (const j of s.join) {
      if (j.slot === s.id || !slots.has(j.slot)) refuse(`slot "${s.id}" joins "${String(j.slot)}", which is no other slot of the plan`);
      use(j.slot, j.socket, s.id);
      use(s.id, j.own, s.id);
      // In orbit a piece comes to what is there: its host is always the earlier one.
      if (plan.orbit !== null && !s.after.includes(j.slot)) refuse(`slot "${s.id}" docks to "${j.slot}" and must name it in "after"`);
    }
  }
  if (plan.orbit !== null && plan.slots.filter((s) => s.join.length === 0).length !== 1) refuse('a plan in orbit begins with exactly one slot without "join"');
}

/** Every slot can be reached: `after` leads round in no circle. */
function checkOrder(plan: TownPlan, refuse: (what: string) => never): void {
  const names = new Set(plan.slots.map((s) => s.id));
  for (const s of plan.slots) for (const a of s.after) if (!names.has(a)) refuse(`slot "${s.id}" comes after "${String(a)}", which is no slot of the plan`);
  const done = new Set<string>();
  for (let left = plan.slots; left.length > 0; ) {
    const now = left.filter((s) => s.after.every((a) => done.has(a)));
    if (now.length === 0) refuse(`the slots ${left.map((s) => s.id).join(', ')} wait for each other`);
    for (const s of now) done.add(s.id);
    left = left.filter((s) => !done.has(s.id));
  }
}
