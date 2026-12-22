/** One flight for the page over two sessions (src/app/flightSwitch.ts): what is held over the ground stays over the ground when the session changes. */
import { describe, expect, it } from 'vitest';
import { createFlightSwitch } from '@/app/flightSwitch';
import type { FlightSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import { FrameEpochTracker, rebasePoint } from '@/core/math/frame';
import { v3, type Vec3 } from '@/core/math/vec3';

/** Where the bodies stand, and a session whose picture has its origin at one of them. */
const AT: Record<string, Vec3> = { home: { x: 1.5e11, y: 0, z: 0 }, moon: { x: 1.5e11, y: 3.8e8, z: 0 } };

function session(name: string): FlightSession & { epoch: number; root: string; revision: number } {
  const previous: { epoch: number; root: string }[] = [];
  const picture = (): SimSnapshot => {
    const { root, epoch } = s;
    if (previous[0]?.epoch !== epoch) previous.unshift({ epoch, root });
    return {
      revision: s.revision,
      activeVesselId: name,
      frame: { epoch, origin: { kind: 'body', bodyId: root }, rebase: null, previous: previous.slice(1).map((p) => ({ epoch: p.epoch, offset: v3.sub(AT[p.root]!, AT[root]!), velocity: v3.zero() })) },
      bodies: Object.keys(AT).map((id) => ({ id, rRoot: v3.sub(AT[id]!, AT[root]!), vRoot: v3.zero() })),
    } as unknown as SimSnapshot;
  };
  const s = { epoch: 1, root: 'home', revision: 1, snapshot: () => picture(), peek: () => picture() };
  return s as unknown as ReturnType<typeof session>;
}

/** A holder of a place on the ground of a body: its ROOT position, moved as the frame says. */
function holder(first: SimSnapshot, bodyId: string, height: Vec3): (s: SimSnapshot) => Vec3 {
  const tracker = new FrameEpochTracker();
  tracker.observe(first.frame);
  let held = v3.add(first.bodies.find((b) => b.id === bodyId)!.rRoot, height);
  return (s) => {
    const rebase = tracker.observe(s.frame);
    if (rebase) held = rebasePoint(held, rebase);
    return v3.sub(held, s.bodies.find((b) => b.id === bodyId)!.rRoot);
  };
}

describe('the flight switch', () => {
  it('carries a held place over a change of session, and back', () => {
    const [home, net] = [session('scene'), session('ship')];
    const flight = createFlightSwitch(home);
    const place = { x: 0, y: 0, z: 6.4e6 };
    const over = holder(flight.snapshot(), 'home', place);
    net.epoch = 7;
    net.root = 'moon';
    flight.use(net);
    expect(flight.snapshot().activeVesselId).toBe('ship');
    expect(over(flight.peek())).toEqual(place);
    // (The ship's own session moves its origin in flight.)
    net.epoch = 8;
    net.root = 'home';
    expect(over(flight.snapshot())).toEqual(place);
    flight.use(home);
    expect(over(flight.snapshot())).toEqual(place);
  });

  it('states the rebase once, on the first picture that is shown, and counts on', () => {
    const [home, net] = [session('scene'), session('ship')];
    net.root = 'moon';
    const flight = createFlightSwitch(home);
    const a = flight.snapshot();
    flight.use(net);
    expect(flight.peek().frame.rebase, 'a peek drains nothing').not.toBeNull();
    const b = flight.snapshot();
    expect(b.frame.rebase?.offset).toEqual(v3.sub(AT['home']!, AT['moon']!));
    const c = flight.snapshot();
    expect(c.frame.rebase).toBeNull();
    expect(c.frame.epoch).toBe(b.frame.epoch);
    expect(b.frame.epoch).toBeGreaterThan(a.frame.epoch);
    expect(b.revision, 'another session is a change of the picture').toBeGreaterThan(a.revision);
  });
});
