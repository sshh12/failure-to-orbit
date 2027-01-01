/** A launch seen from the next pad: the watcher's own island does not hold the rocket, and the page has only what it is told of what is near. Its flames and its cloud are those its pilot sees. */
import { expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { FrameContext } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat, v3 } from '@/core/math';
import { loadVfxData } from '@/render/vfx';
import type { CloudJet } from '@/render/vfx/billows';
import { gatherPlumeClusters, type PlumeCluster } from '@/render/vfx/clusters';
import { LaunchJets } from '@/render/vfx/launchJets';
import type { PlacedCluster } from '@/render/vfx/plumes';
import { makeShardRig } from '../../net/client/harness/shard';
import { library, profileOf, World } from '../../net/client/harness/world';
import { STILL } from './meetScene';

it('a rocket on the next pad has the flames and raises the cloud that its pilot sees', async () => {
  const base = await library();
  const first = base.scenarios['lunar-direct']!;
  const pads = base.sites[first.site]!.pads;
  const next = pads.find((p) => p.id !== first.pad && p.class === pads.find((q) => q.id === first.pad)!.class)!;
  const scenario = (id: string, pad: string): ScenarioDef => ({ ...first, id, pad, milestones: [] });
  const defs: DefLibrary = { ...base, scenarios: { ...base.scenarios, here: scenario('here', first.pad!), there: scenario('there', next.id) } };
  const data = loadVfxData(defs);
  const world = await World.on({ scenario: 'here', defs }, makeShardRig);
  await world.server.start();
  const { vesselId } = await world.server.addScenarioCraft('here', 'ann', { seated: false });
  const other = await world.server.addScenarioCraft('there', 'bob', { seated: false });
  const ann = world.addBot('ann', profileOf('rtt50', 3));
  const bob = world.addBot('bob', profileOf('rtt50', 4));
  await world.seat(ann, vesselId);
  await world.seat(bob, other.vesselId);
  let asked = false;
  ann.pilot = (_s, commands) => {
    if (!asked) asked = commands.stage().ok;
    return { ...STILL, throttle: 1 };
  };
  bob.pilot = () => STILL;

  /** What one page draws of the rocket. */
  const page = (): ((s: SimSnapshot) => { flames: PlumeCluster[]; jets: CloudJet[] }) => {
    const law = new LaunchJets(defs, data);
    let last = 0;
    return (s) => {
      const v = s.vessels.find((x) => x.id === vesselId)!;
      const body = s.bodies.find((b) => b.id === v.bodyId)!;
      const flames = gatherPlumeClusters(defs, data, v).filter((c) => c.kind === 'engine');
      const eye = v3.addScaled(v.rRoot, v3.normalize(v3.cross(v.rRoot, v3.unitZ())), 400);
      const placed = flames.map((cluster) => ({ cluster, originRelCam: v3.sub(v3.add(v.rRoot, quat.rotate(v.q, cluster.centreVes)), eye), axisX: quat.rotate(v.q, cluster.axisVes) })) as unknown as PlacedCluster[];
      const frame = { snapshot: s, bodyPose: () => ({ centerRelCam: v3.sub(body.rRoot, eye), qFixedToRoot: body.qFixedToRoot }) } as unknown as FrameContext;
      const launch = law.update(frame, placed, last ? Math.max(0, s.ut - last) : 0, false);
      last = s.ut;
      return { flames, jets: launch?.jets ?? [] };
    };
  };
  const [pilot, watcher] = [page(), page()];
  const seen = { ann: pilot(ann.session.snapshot()), bob: watcher(bob.session.snapshot()) };
  let lit = 0;
  let without = 0;
  ann.onFrame = (s) => void (seen.ann = pilot(s));
  bob.onFrame = (s) => {
    seen.bob = watcher(s);
    // (The watcher is told of it some pictures after the pilot sees it.)
    if (seen.ann.jets.length > 0 && ++lit > 10 && seen.bob.jets.length === 0) without++;
  };
  await world.run(6);
  expect({ lit: lit > 200, without }).toEqual({ lit: true, without: 0 });
  const alike = (a: number, b: number): void => void expect(Math.abs(a - b), `${a} and ${b}`).toBeLessThan(0.03 * Math.abs(a));
  expect([seen.ann.jets.length, seen.bob.jets.length, seen.bob.flames.length]).toEqual([1, 1, seen.ann.flames.length]);
  const [theirs, his] = [seen.ann.jets[0]!, seen.bob.jets[0]!];
  expect(theirs.climb).toBeGreaterThan(5);
  for (const k of ['thrust', 'speed', 'soot', 'steam', 'radius', 'height'] as const) alike(theirs[k], his[k]);
  seen.ann.flames.forEach((flame, i) => {
    const other = seen.bob.flames[i]!;
    alike(flame.length, other.length);
    // The whole flame burns, and the flash it started with is long gone.
    for (const n of other.nozzles) expect({ flash: n.flash, whole: n.front > other.length }).toEqual({ flash: 0, whole: true });
  });
  ann.session.dispose();
  bob.session.dispose();
}, 120_000);
