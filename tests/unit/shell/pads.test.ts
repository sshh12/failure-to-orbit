/** Which pad a launch is offered, and which one it is told it has. */
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND, type PadState } from '@/core/contracts/net';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { padsOf } from '@/core/defs/sites';
import { grantedRequest, padRows, recommendedPad } from '@/shell/pads';

const defs = await loadDefs(fsDefSource('data/defs'));
const site = Object.values(defs.sites).find((s) => padsOf(s).filter((p) => p.class === padsOf(s)[0]!.class).length > 1)!;
const [first, second] = padsOf(site).filter((p) => p.class === padsOf(site)[0]!.class);
const states = (taken: string | null, by: string | null = null): PadState[] =>
  padsOf(site).map((p) => ({ siteId: site.id, padId: p.id, state: p.id === taken ? 'occupied' : 'free', vesselId: p.id === taken ? by : null, nextLiveTick: 0, nextCohortTick: 0 }) as unknown as PadState);

describe('the pad of a launch', () => {
  it('a pad somebody stands on is not offered while another one is free', () => {
    expect(recommendedPad([site], states(null), first!.class, 0)).toMatchObject({ pad: first!.id, free: true });
    expect(recommendedPad([site], states(first!.id), first!.class, 0)).toMatchObject({ pad: second!.id, free: true });
  });

  it('before any word of the pads a craft is offered one of its own size, not the first larger one that takes it', () => {
    const light = padsOf(site).find((p) => p.class === 'light')!;
    expect(padsOf(site)[0]!.class).not.toBe('light');
    expect(recommendedPad([site], [], 'light', 0)).toMatchObject({ pad: light.id, free: false });
  });

  it('an empty pad that somebody ahead of the live clock has booked is not offered as free: a launch would be put on another', () => {
    const booked = states(null).map((s) => ({ ...s, nextLiveTick: s.padId === first!.id ? 1000 + 300 * TICKS_PER_SECOND : 1000 }));
    // (The menu's own live tick may be a little older than the pads' report.)
    for (const liveTick of [1000, 400]) expect(recommendedPad([site], booked, first!.class, liveTick)).toMatchObject({ pad: second!.id, free: true });
    const row = padRows([site], booked, first!.class, 1000).find((r) => r.padId === first!.id)!;
    expect(row).toMatchObject({ free: false, liveWaitSeconds: 300 });
  });

  it('the only empty pad is not called free while it is booked', () => {
    const full = states(null).map((s) => (s.padId === first!.id ? { ...s, nextLiveTick: 1000 + 300 * TICKS_PER_SECOND } : { ...s, state: 'occupied' as const, nextLiveTick: null }));
    expect(padRows([site], full, first!.class, 1000).filter((r) => r.free)).toEqual([]);
    expect(recommendedPad([site], full, first!.class, 1000)).toMatchObject({ free: false });
  });

  it('a craft that was put on another pad than the one asked for is told that one', () => {
    const asked = { site: site.id, pad: first!.id, vehicleId: 'x' } as unknown as Parameters<typeof grantedRequest>[0];
    expect(grantedRequest(asked, 'mine', states(second!.id, 'mine'))).toEqual({ ...asked, pad: second!.id });
    expect(grantedRequest(asked, 'mine', states(first!.id, 'mine'))).toBe(asked);
    // (A universe that has not stated the craft's pad yet: what was asked for stands.)
    expect(grantedRequest(asked, 'mine', states(second!.id, 'theirs'))).toBe(asked);
  });
});
