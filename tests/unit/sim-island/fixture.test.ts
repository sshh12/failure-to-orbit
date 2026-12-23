/**
 * Recorded island blobs (fixtures/island-v11*.bin, under the frozen definitions of ./fixtureDefs.ts): each decodes to the
 * island it was written from, is written again to the same bytes, and flies on to the recorded states. A change of the
 * layout that did not raise the codec version, or of the rules that moves a flight, is caught here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import { decodeIsland, ISLAND_CODEC_VERSION, IslandOpError, type Island } from '@/sim/island';
import type { IslandImpl } from '@/sim/island/island';
import { stateHash } from '@/sim/vessel';
import { fixtureLibrary } from './fixtureDefs';
import { loadLibrary, relabelDefs, setup, type Setup } from './helpers';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

interface SceneRecord {
  bytes: number;
  /** The island as it was written: its tick, every member's state hash, the queued inputs (`<kind>@+<ticks ahead>`) and the seats. */
  at: { tick: number; members: Record<string, string>; queued: string[]; seats: string[] };
  /** Where the flight led: the events of it (`<type>@+<ticks>`) and every member's state hash. */
  after: { tick: number; events: string[]; members: Record<string, string> };
}
const record = JSON.parse(fs.readFileSync(path.join(dir, 'island-v11.json'), 'utf8')) as { defsHash: string; scenes: Record<string, SceneRecord> };
const blobOf = (name: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(dir, `island-v11-${name}.bin`)));
const membersOf = (island: Island): Record<string, string> => Object.fromEntries(island.members.map((m) => [m.vessel.id, stateHash(m.vessel)]));

let s: Setup;
beforeAll(async () => {
  s = setup(fixtureLibrary(await loadLibrary()));
});

describe('the recorded island blobs', () => {
  for (const [name, scene] of Object.entries(record.scenes)) {
    it(`${name}: decodes to the island it was written from, is written again to the same bytes, and flies on to the recorded states`, () => {
      const bytes = blobOf(name);
      expect([bytes.length, bytes[4], bytes[5]]).toEqual([scene.bytes, ISLAND_CODEC_VERSION, 0]);
      const island = decodeIsland(s.deps, bytes);
      expect(island.tick).toBe(scene.at.tick);
      expect(membersOf(island)).toEqual(scene.at.members);
      expect((island as IslandImpl).queue.map((q) => `${q.kind}@+${q.tick - island.tick}`).sort()).toEqual(scene.at.queued);
      const accounts = scene.at.seats.map((x) => x.slice(0, x.indexOf(':')));
      expect(accounts.map((a) => ((x) => `${a}: ${x.vesselId} ${x.craftId} ${x.controlPartKey ?? null}`)(island.seatOf(a) as unknown as Record<string, unknown>))).toEqual(scene.at.seats);
      expect(Buffer.from(relabelDefs(island.encode(), hashLibrary(s.defs), record.defsHash)).equals(Buffer.from(bytes))).toBe(true);

      const events: string[] = [];
      // A clock's jump lands on the canonical cut, so that flight is advanced in runs as a host advances it.
      if (name === 'jump') (island as IslandImpl).canonicalCut = true;
      while (island.tick < scene.after.tick) {
        const r = name !== 'jump' || island.mustIntegrate() ? island.step() : island.advanceTo(scene.after.tick);
        for (const e of r.events) events.push(`${e.type}@+${island.tick - scene.at.tick}`);
      }
      expect(island.tick).toBe(scene.after.tick);
      expect(events).toEqual(scene.after.events);
      expect(membersOf(island)).toEqual(scene.after.members);
    });
  }

  it('a blob of another version is refused by its number', () => {
    for (const version of [ISLAND_CODEC_VERSION - 1, ISLAND_CODEC_VERSION + 1]) {
      const bytes = blobOf('seats');
      bytes[4] = version;
      expect(() => decodeIsland(s.deps, bytes)).toThrow(IslandOpError);
      expect(() => decodeIsland(s.deps, bytes)).toThrow(new RegExp(`version ${version} and this build reads version ${ISLAND_CODEC_VERSION} only`));
    }
  });
});
