/**
 * THE HOST'S VESSEL CODEC IS MADE WHEN THE HOST IS. It holds the hash of the whole
 * definition library (the canonical text of every body, site, part, vehicle, rule and scenario: 13 to 15 ms),
 * which the first vessel a host put into an island paid inside the turn that seated a pilot: in a session that
 * begins in the menu's universe, the frame of its first launch. Nothing is written or decided by making it; the
 * hash and the bytes of an `add` row are what they were.
 */
import { describe, expect, it, vi } from 'vitest';
import * as hash from '@/core/defs/hash';
import { v3 } from '@/core/math/vec3';
import { FERRY, hostRig } from './hostRig';

vi.mock('@/core/defs/hash', async (original) => {
  const actual = await original<typeof hash>();
  return { ...actual, hashLibrary: vi.fn(actual.hashLibrary) };
});

describe('the vessel codec of a host', () => {
  it('is made in the constructor: the library is hashed once, there, and the turn that seats the first pilot hashes nothing', async () => {
    const hashed = vi.mocked(hash.hashLibrary);
    hashed.mockClear();
    // (A host that writes nothing ahead, as a session's: no checkpoint is made, so nothing but the host's own
    // codec asks for the library's hash. With checkpoints the island's codec asks for it too, at its first.)
    const rg = await hostRig(undefined, { padDuties: false, checkpoints: null });
    expect(hashed).toHaveBeenCalledTimes(1);
    expect(rg.storage.batches.flatMap((b) => b.writes).filter((w) => w.kind === 'journal' || w.kind === 'parked' || w.kind === 'checkpoint')).toEqual([]);
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    hashed.mockClear();
    // The seat: an island is opened and the craft enters it by value (an `add` row with the vessel in the codec).
    const { islandId } = rg.seat('ann', 'alpha');
    const adds = rg.host.journalOf(islandId).filter((row) => row.kind === 'add');
    expect(adds.length).toBe(1);
    expect(adds[0]!.bytes!.length).toBeGreaterThan(100);
    expect(hashed).not.toHaveBeenCalled();
    rg.host.dispose();
  });
});
