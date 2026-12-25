/** The page's memory (src/core/memory, src/app/load/pageMemory.ts): what is asked back first, and what a page that died does to the next one. */
import { describe, expect, it } from 'vitest';
import { createPageMemory, type PageHost } from '@/app/load';
import { createMemoryOwner, LEVEL_BACK_MS, MEMORY_LIMITS, type Lease, type MemoryOwner, type Pool } from '@/core/memory';

const store = (from: Record<string, string> = {}): Storage => {
  const held = new Map<string, string>(Object.entries(from));
  return { getItem: (k: string) => held.get(k) ?? null, setItem: (k: string, v: string) => void held.set(k, v), removeItem: (k: string) => void held.delete(k) } as unknown as Storage;
};

/** One tab of a phone: pages after one another over the same storage. */
function phone() {
  const site = store();
  const first = store();
  let wall = 1e12;
  let names = 0;
  return {
    pass: (ms: number) => (wall += ms),
    /** A second window that begins with a copy of what this tab keeps. */
    copyOfTab: () => store({ 'fto-tab': first.getItem('fto-tab')! }),
    open(tab: Storage = first) {
      let renew: () => void = () => undefined;
      let told: (seen: boolean) => void = () => undefined;
      const timers: { at: number; run: () => void }[] = [];
      const host: PageHost = {
        now: () => 0,
        wallClock: () => wall,
        random: () => ++names / 1000,
        site,
        tab,
        connection: null,
        isHidden: () => false,
        onSeen: (t) => (told = t),
        after(ms, run) {
          const timer = { at: wall + ms, run };
          timers.push(timer);
          return () => void (timers.includes(timer) && timers.splice(timers.indexOf(timer), 1));
        },
        every: (_ms, run) => void (renew = run),
      };
      const memory = createPageMemory('P1', host);
      return {
        ...memory,
        renew: () => renew(),
        leave: () => told(false),
        hide(ms: number) {
          told(false);
          wall += ms;
          for (const t of timers.splice(0)) if (t.at <= wall) t.run();
        },
        show: () => told(true),
      };
    },
  };
}

describe('a page that grew too large for its device', () => {
  it('killed three times, starts lower each time, and the third time without what only makes it prettier', () => {
    const p = phone();
    const starts = [p.open()];
    for (let killed = 0; killed < 3; killed++) {
      p.pass(20_000);
      starts.push(p.open());
    }
    expect(starts.map((s) => s.alive.level)).toEqual([0, 1, 2, 3]);
    const page = starts.map((s) => s.limits.page);
    expect(page[0]).toBe(MEMORY_LIMITS.P1.page);
    for (let i = 1; i < 4; i++) {
      expect(page[i]).toBeCloseTo(0.75 * page[i - 1]!);
      expect(starts[i]!.limits.gpu).toBeLessThan(starts[i - 1]!.limits.gpu);
    }
    const asked = starts.map((s) => {
      let begun = false;
      void s.queue.ask({ key: 'sounds', lane: 'better', bytes: 1e6, by: 0, run: async () => void (begun = true) });
      s.queue.step({ calm: true, line: null });
      return begun;
    });
    expect(asked).toEqual([true, true, true, false]);
  });

  it('left, reloaded or ended while out of sight, starts as it was', () => {
    const p = phone();
    p.open().leave();
    p.pass(1000);
    const again = p.open();
    expect(again.alive.level).toBe(0);
    again.hide(60_000);
    p.pass(3_600_000);
    expect(p.open().alive.level).toBe(0);
  });

  it('gets one step back after days without a death, and only one', () => {
    const p = phone();
    p.open();
    p.open();
    const lower = p.open();
    expect(lower.alive.level).toBe(2);
    lower.leave();
    p.pass(LEVEL_BACK_MS / 2);
    const same = p.open();
    expect(same.alive.level).toBe(2);
    same.leave();
    p.pass(LEVEL_BACK_MS / 2);
    const back = p.open();
    expect(back.alive.level).toBe(1);
    back.leave();
    p.pass(1000);
    expect(p.open().alive.level).toBe(1);
  });

  it('beside which a copy of its window was opened costs the pages after it nothing', () => {
    const p = phone();
    const living = p.open();
    const tab = p.copyOfTab();
    p.pass(4000);
    const copy = p.open(tab);
    for (let i = 0; i < 2; i++) {
      p.pass(10_000);
      living.renew();
      copy.renew();
    }
    living.leave();
    copy.leave();
    expect(p.open().alive.level).toBe(0);
    // (And the copy is a window of its own from then on: when it dies, that counts.)
    p.pass(1000);
    const again = p.open(tab);
    again.renew();
    p.pass(1000);
    expect(p.open(tab).alive.level).toBe(1);
  });

  it('or lost its graphics card again and again, starts the next one a step lower', () => {
    const p = phone();
    const page = p.open();
    page.alive.lower();
    page.leave();
    expect(p.open().alive.level).toBe(1);
  });

  it('says where the last one died', () => {
    const p = phone();
    p.open().alive.growing('finer maps');
    p.pass(5000);
    expect(p.open().alive.died).toMatchObject({ stage: 'finer maps', class: 'P1', level: 0 });
  });
});

/** A pool that holds `n` things of `bytes` each and lets the last one go first. */
function things(owner: MemoryOwner, pool: Pool, keep: 'near' | 'nice', n: number, bytes: number, gpu = false): Lease[] {
  const held = Array.from({ length: n }, () => owner.claim(pool, bytes, { gpu, keep })!);
  owner.onPressure(pool, (want, upTo) => {
    let given = 0;
    while (given < want && held.length > 0 && (keep === 'nice' || upTo === 'near')) {
      held.pop()!.free();
      given += bytes;
    }
    return given;
  });
  return held;
}

describe('the owner of the memory', () => {
  it('makes room for what is near out of what is nice, first in the order things are missed, and never out of what must be', () => {
    const owner = createMemoryOwner({ page: 100, gpu: 100 });
    owner.claim('targets', 40, { gpu: true, keep: 'must' });
    const heights = things(owner, 'heights', 'near', 2, 10);
    const sounds = things(owner, 'sound', 'nice', 2, 10);
    const models = things(owner, 'meshes', 'nice', 2, 10);
    expect(owner.claim('ground', 20, { gpu: true, keep: 'near' })).not.toBeNull();
    expect([models.length, sounds.length, heights.length]).toEqual([0, 2, 2]);
    expect(owner.claim('ground', 30, { gpu: true, keep: 'near' })).not.toBeNull();
    expect([sounds.length, heights.length]).toEqual([0, 1]);
    expect(owner.claim('ground', 30, { gpu: true, keep: 'near' })).toBeNull();
    expect(owner.used.page).toBeLessThanOrEqual(100);
    expect(owner.used.pools.targets.bytes).toBe(40);
  });

  it('lets nothing go for what is only nice', () => {
    const owner = createMemoryOwner({ page: 100, gpu: 100 });
    const models = things(owner, 'meshes', 'nice', 9, 10);
    expect(owner.claim('sound', 20, { gpu: false, keep: 'nice' })).toBeNull();
    expect(models.length).toBe(9);
    expect(owner.used.page).toBe(90);
  });

  it('out of sight for five seconds gives back its recent reads and what is not needed at once, down to two fifths where so much can be spared, and has its reads again when it is seen', () => {
    const page = phone().open();
    const { owner, limits } = page;
    const reader: number[] = [];
    page.reader((bytes) => reader.push(bytes));
    things(owner, 'heights', 'near', 60, limits.page / 100);
    const full = owner.used.page;
    page.hide(4000);
    expect(owner.used.page).toBe(full);
    page.show();
    page.hide(5000);
    expect(owner.used.page).toBeLessThanOrEqual(0.4 * limits.page);
    page.show();
    expect(reader).toEqual([0, limits.reader]);
  });

  it('out of sight keeps what must stay, however much it is', () => {
    const page = phone().open();
    page.owner.claim('ground', 0.6 * page.limits.page, { gpu: true, keep: 'must' });
    const heights = things(page.owner, 'heights', 'near', 2, 1e6);
    page.hide(5000);
    expect(heights).toHaveLength(0);
    expect(page.owner.used.page).toBeGreaterThanOrEqual(0.6 * page.limits.page);
  });
});
