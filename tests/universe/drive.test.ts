/** A car of the harbour that somebody sends off: the server drives it, for whoever sent it is gone, and it runs nobody over. */
import { expect, it } from 'vitest';
import type { GoalRecord } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { UniverseHost } from '@/universe/host';
import type { Universe } from '@/universe/universe';
import { countryDefs, landOf, worldIn } from '../unit/plan/country';
import { makeRig } from '../unit/server/rig';

const CAR = 'jeeps-east#0';
const FIELD = { kind: 'place', id: 'east-field' } as const;

it('a car of the harbour goes to the airfield though its page is closed, and waits for somebody who stands before it', async () => {
  const shipped = await countryDefs();
  const world = shipped.world!;
  const stands = world.places['east-dock-stands']!;
  // (One begins beside the cars, the other a few metres down the road.)
  const at = (id: string, x: number, y: number) => ({ [id]: { ...stands, id, spots: { origin: [x, y, 0] as [number, number, number], count: 1, spacing: 1 } } });
  const defs = { ...shipped, world: { ...world, places: { ...world.places, ...at('east-dock', -2, 0), ...at('west-dock', -23, -11) } } };
  const rig = await makeRig(null, { defs, rules: 'default', terrain: landOf(defs) });
  const { host, dir } = rig.core as unknown as { host: UniverseHost; dir: { u: Universe } };
  const enters = async (session: number, who: string, place: string): Promise<void> => {
    rig.tell({ t: 'open', session, accountId: `acc-${who}`, callsign: who.toUpperCase(), token: `tok-${who}`, resume: false });
    await rig.run(0.5);
    rig.client(session, { type: 'enter', reqId: 1, request: { kind: 'place', place } });
    await rig.run(1);
  };
  const goal = (): GoalRecord => JSON.parse(String([...rig.stored.rows.get('goal')!.values()][0])) as GoalRecord;
  const person = (account: string): Vec3 => dir.u.present!.whereIs([...dir.u.persons.values()].find((p) => p.doc.account === account)!.doc.id)!.p;
  /** The car in the axes that turn with the Earth, or nothing when nobody steps it. */
  const car = (): { p: Vec3; speed: number } | null => {
    const island = host.islandOfMember(CAR)?.island;
    const vessel = island?.member(CAR)?.vessel;
    if (!vessel) return null;
    const { system } = dir.u;
    return { p: quat.rotateInv(system.orientation('earth', island!.ut), vessel.r), speed: v3.len(v3.sub(vessel.v, v3.cross(system.spin('earth'), vessel.r))) };
  };

  await enters(1, 'ann', 'east-dock');
  await enters(2, 'bob', 'west-dock');
  await rig.run(5);
  rig.client(1, { type: 'enter', reqId: 2, request: { kind: 'station', craft: CAR } });
  await rig.run(1);
  rig.client(1, { type: 'goal', cmdId: 1, ask: { kind: 'set', id: null, enter: null, tasks: [{ craft: 'mine', goal: { kind: 'reach', at: FIELD, arrive: 'stop' } }], after: [], coast: 'soon' } });
  await rig.run(1);
  expect(rig.said.find((m) => m.t === 'cmd')).toMatchObject({ ok: true });
  rig.tell({ t: 'lost', session: 1, over: false });

  const stood = person('acc-bob');
  await rig.run(20);
  expect(goal().leg?.say).toBe('Something is in the way: waiting.');
  expect(car()!.speed).toBeLessThan(0.05);
  expect(v3.dist(car()!.p, stood)).toBeLessThan(15);
  expect(v3.dist(person('acc-bob'), stood)).toBeLessThan(0.1);

  rig.client(2, { type: 'enter', reqId: 2, request: { kind: 'place', place: 'west-field' } });
  let last = car()!;
  for (let t = 0; t < 200 && goal().state === 'flying'; t++) {
    await rig.run(1);
    last = car() ?? last;
  }
  expect(goal()).toMatchObject({ state: 'done', reason: null });
  const there = worldIn(defs).resolve(FIELD, 0) as { p: Vec3 };
  expect(v3.len(v3.reject(v3.sub(last.p, there.p), v3.normalize(there.p)))).toBeLessThan(0.35);
}, 60_000);
