/** A pilot who does what the card says to meet another ship in the shared universe, where faster time leaves everybody else behind. */
import { afterEach, describe, expect, it } from 'vitest';
import { library } from '../../net/client/harness/world';
import { AtTheKeys } from './atTheKeys';
import { KESTREL, meet, PELICAN, type Meeting } from './meetScene';

const defs = await library();
let m: Meeting;
afterEach(() => {
  m.ann.bot.session.dispose();
  m.bob.bot.session.dispose();
});

describe('"Meet another pilot" in the shared universe', () => {
  /** Ann with Bob's ship as her target, 40 minutes before their paths meet. */
  async function apart(o: { seconds?: number; annsBoth?: boolean } = {}): Promise<AtTheKeys> {
    m = await meet(defs, { ann: KESTREL, bob: PELICAN }, { crossing: { speed: 50, seconds: o.seconds ?? 2400 }, annsBoth: o.annsBoth ?? false });
    const ann = new AtTheKeys(defs, m.ann.bot);
    await m.world.run(3);
    return ann;
  }
  /** She does what the card says until she is beside the other ship. How long that was on her clock, s. */
  async function meets(ann: AtTheKeys): Promise<number> {
    ann.snapshot.vessels.forEach((v) => v.id !== ann.snapshot.activeVesselId && m.ann.bot.session.commands.setTarget({ kind: 'vessel', id: v.id }));
    await m.world.run(1);
    expect(ann.snapshot.readouts.target!.range).toBeGreaterThan(10_000);
    const start = ann.snapshot.simUt;
    ann.pursue('meet');
    const together = (): boolean => ann.snapshot.readouts.target !== null && ann.snapshot.readouts.target.range < 5000 && ann.snapshot.readouts.target.relSpeed! < 1;
    await m.world.run(700, together);
    expect(together()).toBe(true);
    return ann.snapshot.simUt - start;
  }

  it('sends the pilot ahead in time and then has the friend invited, who is there in time for the meeting', async () => {
    const ann = await apart();
    const bob = new AtTheKeys(defs, m.bob.bot);
    bob.answers();
    expect(await meets(ann)).toBeGreaterThan(2000);
    expect(ann.notes.filter((n) => /is invited/.test(n))).toHaveLength(1);
    expect(Math.abs(bob.snapshot.simUt - ann.snapshot.simUt)).toBeLessThan(2);
  }, 240_000);

  it('sends the pilot ahead to a ship of her own that nobody flies, and has it targeted when it is in view again', async () => {
    const ann = await apart({ annsBoth: true });
    expect(await meets(ann)).toBeGreaterThan(2000);
    expect(ann.notes.some((n) => /is invited/.test(n))).toBe(false);
  }, 240_000);

  it("keeps the pilot in the present for a ship that another one has parked: it is there on no other clock", async () => {
    const ann = await apart({ seconds: 600 });
    m.bob.bot.session.dispose();
    m.bob.bot.hidden = true;
    const nobody = (): boolean => ann.snapshot.vessels.every((v) => v.id === ann.snapshot.activeVesselId || v.helm.accountId === null);
    await m.world.run(200, nobody);
    expect(nobody()).toBe(true);
    await meets(ann);
    expect(m.world.server.u.pilots.get('ann')!.clockId).toBe('live');
  }, 240_000);
});
