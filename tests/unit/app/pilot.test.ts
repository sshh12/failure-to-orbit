/**
 * The scripted pilot's driver in the page (src/app/pilot.ts): `&pilot=1` for a mission the pilot cannot fly
 * never throws inside the frame loop (B28 of docs/qa/v2/trailer-platform-feedback.md). `createMissionPilot`
 * refuses a scenario without a target body; the frame loop's `startOrReport` stays disengaged and reports the
 * refusal once per mission (the page books it to `__test.errors`), and still engages for a mission it can fly.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createPilotDriver } from '@/app/pilot';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSession } from '@/core/contracts/session';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

/** What the driver reads of a session to start: the time of its state (no step is taken here). */
const idle = { peek: () => ({ simUt: 0 }) } as unknown as SimSession;

describe('the pilot driver at a mission it cannot fly (B28)', () => {
  it('a scenario without a target body: start throws (the test API tells its caller), startOrReport stays disengaged and reports once', () => {
    const targetless = Object.values(defs.scenarios).find((s) => s.start.kind === 'pad' && !s.target)!;
    expect(targetless, 'a pad scenario of the library without a target body').toBeDefined();
    const driver = createPilotDriver(defs, idle, targetless);
    expect(() => driver.start()).toThrow(/has no target body/);
    expect(driver.engaged).toBe(false);
    const reports: string[] = [];
    // The frame loop asks every frame until the pilot flies: the refusal is heard once.
    for (let frame = 0; frame < 3; frame++) expect(() => driver.startOrReport(undefined, (m) => reports.push(m))).not.toThrow();
    expect(driver.engaged).toBe(false);
    expect(driver.onControlTick).toBeUndefined();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(`"${targetless.id}"`);
    expect(reports[0]).toMatch(/has no target body/);
    // Another mission is another question: the menu path names the launch's mission, which the pilot can fly.
    driver.startOrReport(defs.scenarios['lunar-direct']!, (m) => reports.push(m));
    expect(driver.engaged).toBe(true);
    expect(driver.onControlTick).toBeTypeOf('function');
    expect(reports).toHaveLength(1);
  });
});
