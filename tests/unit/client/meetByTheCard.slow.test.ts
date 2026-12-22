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
  async function apart(): Promise<{ ann: AtTheKeys; bob: AtTheKeys }> {
    m = await meet(defs, { ann: KESTREL, bob: PELICAN }, { crossing: { speed: 50, seconds: 2400 } });
    const [ann, bob] = [new AtTheKeys(defs, m.ann.bot), new AtTheKeys(defs, m.bob.bot)];
    await m.world.run(3);
    return { ann, bob };
  }
  async function meets(ann: AtTheKeys): Promise<void> {
    ann.snapshot.vessels.forEach((v) => v.id !== ann.snapshot.activeVesselId && m.ann.bot.session.commands.setTarget({ kind: 'vessel', id: v.id }));
    await m.world.run(1);
    expect(ann.snapshot.readouts.target!.range).toBeGreaterThan(10_000);
    const start = ann.snapshot.simUt;
    ann.pursue('meet');
    const together = (): boolean => ann.snapshot.readouts.target !== null && ann.snapshot.readouts.target.range < 5000 && ann.snapshot.readouts.target.relSpeed! < 1;
    await m.world.run(700, together);
    expect(together()).toBe(true);
    expect(ann.snapshot.simUt - start).toBeGreaterThan(2000);
  }

  it('sends the pilot ahead in time and then has the friend invited, who is there in time for the meeting', async () => {
    const { ann, bob } = await apart();
    bob.answers();
    await meets(ann);
    expect(ann.notes.filter((n) => /is invited/.test(n))).toHaveLength(1);
    expect(Math.abs(bob.snapshot.simUt - ann.snapshot.simUt)).toBeLessThan(2);
  }, 240_000);

  it('waits for a ship that nobody flies to come into view again, and has it targeted', async () => {
    const { ann } = await apart();
    m.bob.bot.session.dispose();
    m.bob.bot.hidden = true;
    const nobody = (): boolean => ann.snapshot.vessels.every((v) => v.id === ann.snapshot.activeVesselId || v.helm.accountId === null);
    await m.world.run(200, nobody);
    expect(nobody()).toBe(true);
    await meets(ann);
    expect(ann.notes.some((n) => /is invited/.test(n))).toBe(false);
  }, 240_000);
});
