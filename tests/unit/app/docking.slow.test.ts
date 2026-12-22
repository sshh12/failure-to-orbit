/**
 * Two friends dock with one key each and the thrusters, by what the docking card shows: no pilot of the game's flies here.
 * Each is behind the own 150 ms link, on the product's shard; what the page wires is wired here (src/app/game.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDocking, type Docking } from '@/app/docking';
import { createPortRig } from '@/camera';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { library } from '../../net/client/harness/world';
import { KESTREL, meet, own, PELICAN, STILL, type Friend, type Meeting } from '../client/meetScene';

let defs: DefLibrary;
let m: Meeting;
let ann: Page;
let bob: Page;

const clamp = (x: number): number => Math.max(-1, Math.min(1, x));

/** The part of a page this is about: the card, the key, the view it asks for. */
class Page {
  readonly notes: string[] = [];
  /** Every sentence the card said, once in a row. */
  readonly said: string[] = [];
  readonly docking: Docking;
  alongPort = false;

  constructor(readonly friend: Friend) {
    const { bot } = friend;
    const keys = { dock: '=', sas: 'T', slide: 'J L H N', along: 'I K', roll: 'Q E' };
    this.docking = createDocking({ defs, me: () => bot.accountId.toUpperCase(), commands: () => bot.session.commands, notify: (t) => this.notes.push(t), look: (on) => (this.alongPort = on), keys });
    bot.onFrame = (s) => {
      this.docking.update(s, m.world.scheduler.now() / 1000);
      const text = this.docking.card?.text;
      if (text !== undefined && !/\d+ m from port/.test(text) && text !== this.said.at(-1)) this.said.push(text);
    };
    bot.pilot = () => STILL;
  }

  get snapshot(): SimSnapshot {
    return this.friend.bot.session.peek();
  }

  /** Hands on the thrusters: toward the dot, and in, slowly, once it is in the ring. */
  fliesByTheCard(): void {
    let last: { x: number; y: number; t: number } | null = null;
    this.friend.bot.pilot = (s) => {
      const scope = this.docking.card?.scope;
      const d = s.readouts.docking;
      if (!scope || !d || d.phase === 'soft' || !d.targetArmed || !d.within.angle) return STILL;
      const at = { x: scope.x * 0.2, y: scope.y * 0.2, t: s.simUt };
      const dt = last ? Math.max(1 / 60, at.t - last.t) : 1;
      const slide = (now: number, was: number): number => clamp(20 * (Math.max(-0.1, Math.min(0.1, 0.12 * now)) + (last ? (now - was) / dt : 0)));
      const c = { ...STILL, roll: clamp((Math.max(-4, Math.min(4, 0.4 * d.rollDeg)) * DEG - own(s)!.w.y) / (2 * DEG)), translate: { x: slide(at.x, last?.x ?? at.x), y: clamp(20 * ((Math.hypot(at.x, at.y) < 0.1 + d.axial * 0.05 && d.within.roll ? Math.max(0.1, Math.min(0.5, d.axial * 0.04)) : 0) - d.closing)), z: slide(at.y, last?.y ?? at.y) } };
      last = at;
      return c;
    };
  }
}

beforeAll(async () => {
  defs = await library();
  m = await meet(defs, { ann: KESTREL, bob: PELICAN }, { gap: 30 });
  [ann, bob] = [new Page(m.ann), new Page(m.bob)];
}, 120_000);
afterAll(() => {
  m?.ann.bot.session.dispose();
  m?.bob.bot.session.dispose();
});

describe('docking with a friend, by the card', () => {
  it('ships that are near offer to dock; one presses the key, and the other is told', async () => {
    await m.world.run(2);
    expect(ann.docking.card).toMatchObject({ title: 'BOB is near', action: { label: 'Dock' } });
    const offered = parseFloat(ann.docking.card!.text);
    ann.docking.press();
    await m.world.run(3);
    expect(ann.alongPort).toBe(true);
    expect(ann.snapshot.readouts.sasMode).toBe('target');
    expect(ann.docking.card).toMatchObject({ title: 'Docking with BOB', text: "BOB's port is closed. Ask them to press =." });
    expect(bob.docking.card).toMatchObject({ title: "ANN's port is open", action: { label: 'Dock' } });
    // The same distance as offered, though the ships still point elsewhere.
    expect(Math.abs(parseFloat(ann.docking.card!.scope!.rows.find((r) => r.label === 'Distance')!.value) - offered)).toBeLessThan(3);
  }, 120_000);

  it('both ports turn to each other; the view looks along the port at the friend', async () => {
    bob.docking.press();
    await m.world.run(60, () => [ann, bob].every((p) => p.snapshot.readouts.sasMode === 'portAlign'));
    await m.world.run(5);
    for (const p of [ann, bob]) expect(p.snapshot.readouts).toMatchObject({ sasMode: 'portAlign', docking: { targetArmed: true, within: { angle: true } } });
    const rig = createPortRig({ defs });
    const s = ann.snapshot;
    const camera = rig.update(s, { yaw: 0, pitch: 0, zoom: 1 }, 0);
    const friend = s.vessels.find((v) => v.id === m.bob.vesselId)!;
    const seen = quat.rotateInv(camera.qViewToRoot, v3.sub(friend.rRoot, camera.positionRoot));
    expect(-seen.z / v3.len(seen)).toBeGreaterThan(Math.cos(20 * DEG));
    // What the scope shows to the right and up is to the right and up in the picture.
    const scope = ann.docking.card!.scope!;
    if (Math.abs(scope.x) > 1) expect(Math.sign(scope.x)).toBe(Math.sign(seen.x));
    if (Math.abs(scope.y) > 1) expect(Math.sign(scope.y)).toBe(Math.sign(seen.y));
  }, 120_000);

  it('she flies in by the card and docks; both read who has the helm', async () => {
    ann.fliesByTheCard();
    await m.world.run(400, () => ann.snapshot.readouts.docking?.phase === 'hard');
    expect(ann.notes, ann.said.join(' | ')).toEqual([]);
    await m.world.run(2);
    ann.friend.bot.pilot = () => STILL;
    expect(ann.said).toContain('The latches have it. Hands off: they pull you together.');
    expect(ann.docking.card).toMatchObject({ title: "Docked with BOB's Tern (seeded)", text: 'BOB has the helm.', action: { label: 'Undock' } });
    expect(bob.docking.card).toMatchObject({ title: "Docked with ANN's Heron (seeded)", text: 'You have the helm.', action: { label: 'Undock' } });
    expect([ann.alongPort, bob.alongPort]).toEqual([false, false]);
  }, 420_000);

  it('the one at the helm leaves: the other is told that the ship is hers', async () => {
    void m.bob.bot.session.universe.detach();
    await m.world.run(3);
    expect(ann.notes).toEqual(['You have the helm']);
    expect(ann.docking.card).toMatchObject({ text: 'You have the helm.' });
    await m.world.seat(m.bob.bot, own(ann.snapshot)!.id);
    await m.world.run(2);
    expect(bob.docking.card).toMatchObject({ text: 'ANN has the helm.' });
  }, 120_000);

  it('the guest undocks with two presses, not with one', async () => {
    bob.docking.press();
    await m.world.run(1);
    expect(bob.docking.card).toMatchObject({ action: { label: 'Press again to undock' } });
    await m.world.run(6);
    expect(bob.docking.card).toMatchObject({ action: { label: 'Undock' } });
    bob.docking.press();
    bob.docking.press();
    await m.world.run(4);
    expect([own(ann.snapshot)!.id, own(bob.snapshot)!.id]).toEqual([m.ann.vesselId, m.bob.vesselId]);
    for (const p of [ann, bob]) expect(p.notes.at(-1)).toBe('Undocked. Back away slowly');
    // Both fly from the cabin again.
    for (const p of [ann, bob]) expect(p.snapshot.readouts.docking).toBeNull();
  }, 120_000);
});
