/**
 * THE READER'S ANSWERS, PACED (src/terrain/packReader.ts `ReaderPacing`): what
 * a reader of packs posts on a port, in COUNTS - no line here is a time.
 *
 * A reader without a pacing posts every answer as a message of its own the moment its source has it (a body's
 * resident pyramid from the reader's memory: hundreds of messages, each a task of the asking thread, in one
 * burst). With one, a port never has more than `inFlight` messages its client has not said it has taken, a message
 * carries at most `batchBytes` of answers (one answer at least), and what waits leaves when the client says
 * `taken`. The answers are the same bytes for the same asks, and a height authority over a paced reader caches
 * the same bits as one over the source itself.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { DefLibrary } from '../../../src/core/contracts/defs';
import type { TileSource } from '../../../src/core/contracts/terrain';
import type { FaceId, TileKey } from '../../../src/core/geo/cubeSphere';
import { BodyTerrain } from '../../../src/terrain/body';
import { createFsTileSource } from '../../../src/terrain/fsTileSource';
import { TileIntake, type YieldTurn } from '../../../src/terrain/intake';
import { connectPackReader, READER_PACING, servePackReader, type ReaderPacing, type ReaderPort } from '../../../src/terrain/packReader';
import type { PackList } from '../../../src/terrain/packIndex';
import type { PackSourceStats, PackTileSource } from '../../../src/terrain/packSource';
import { TileStore } from '../../../src/terrain/tileStore';
import { fixtureDefs, syntheticTileRoot } from '../../../tools/terrain-core/fixtures';
import { REPO_ROOT } from './helpers';

const SET = 'fixture-earth';
const turn: YieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const turns = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await turn();
};

/** Levels 0..2 of one layer: 126 keys, in a fixed order. */
const pyramid = (): TileKey[] => {
  const out: TileKey[] = [];
  for (let level = 0; level <= 2; level++) for (let face = 0; face < 6; face++) for (let y = 0; y < 2 ** level; y++) for (let x = 0; x < 2 ** level; x++) out.push({ face: face as FaceId, level, x, y });
  return out;
};
const idOf = (layer: string, k: TileKey): string => `${layer}/${k.face}/${k.level}/${k.x}/${k.y}`;

/**
 * A pack source over the fixture that holds every tile of `layers` in memory and answers AT ONCE (a resolved
 * promise: the answers reach the reader in the order asked), as the page's reader answers from its memory.
 */
async function memorySource(inner: TileSource, layers: string[]): Promise<PackTileSource & { held: Map<string, Uint8Array | null>; reads: number }> {
  const held = new Map<string, Uint8Array | null>();
  for (const layer of layers) for (const k of pyramid()) held.set(idOf(layer, k), await inner.tile(SET, layer, k));
  const stats: PackSourceStats = { requests: {}, bytesReceived: {}, failures: {}, bytesNeeded: 0, fromBoot: 0, fromCache: 0, fromNetwork: 0, fromMemory: 0, memoryBytes: 0, onWay: 0, packListLoads: 0, cacheErrors: 0, bootSetsRefused: [] };
  const out = {
    held,
    reads: 0,
    manifest: (set: string) => (set === SET ? inner.manifest(set) : Promise.reject(new Error(`the pack list offers no set "${set}"`))),
    tile: (set: string, layer: string, key: TileKey): Promise<Uint8Array | null> => {
      out.reads++;
      const b = held.get(idOf(layer, key));
      if (set === SET && b !== undefined) {
        stats.fromMemory++;
        return Promise.resolve(b);
      }
      return inner.tile(set, layer, key);
    },
    file: (set: string, rel: string) => inner.file(set, rel),
    fileRange: async (set: string, rel: string, from: number, length: number) => (await inner.file(set, rel)).subarray(from, from + length),
    limit: () => undefined,
    addBootPack: () => undefined,
    packList: () => Promise.resolve({} as PackList),
    sets: () => Promise.resolve([SET]),
    stats: () => ({ ...stats }),
  };
  return out;
}

/** A channel whose messages wait until the test delivers them (the transfer lists are ignored: one thread). */
function heldChannel(): { reader: ReaderPort; client: ReaderPort; toClient: unknown[]; toReader: unknown[]; deliverToClient(): void; deliverToReader(): void } {
  const toClient: unknown[] = [];
  const toReader: unknown[] = [];
  const reader: ReaderPort = { postMessage: (m) => void toClient.push(m), onmessage: null };
  const client: ReaderPort = { postMessage: (m) => void toReader.push(m), onmessage: null };
  return {
    reader,
    client,
    toClient,
    toReader,
    deliverToClient: () => client.onmessage!({ data: toClient.shift() }),
    deliverToReader: () => reader.onmessage!({ data: toReader.shift() }),
  };
}

type Posted = { t: 'answers'; answers: { id: number; ok: boolean; value?: unknown }[]; paced?: true };
const bytesOf = (m: Posted): number => m.answers.reduce((n, a) => n + (a.value instanceof Uint8Array ? a.value.byteLength : 0), 0);

describe("the reader's answers on a port", () => {
  it('WITHOUT A PACING every answer is a message of its own, posted the moment the source has it (the reader as it was)', async () => {
    const src = await memorySource(createFsTileSource(await syntheticTileRoot()), ['height']);
    const ch = heldChannel();
    const served = servePackReader(src, ch.reader);
    const client = connectPackReader(ch.client);
    const keys = pyramid();
    const answers = keys.map((k) => client.tile(SET, 'height', k));
    await turns(3);
    // one message of asks left the client; the reader answered each ask in a message of its own
    expect(ch.toReader.length).toBe(1);
    ch.deliverToReader();
    await turns(3);
    expect(ch.toClient.length).toBe(keys.length);
    for (const m of ch.toClient as Posted[]) {
      expect(m.answers.length).toBe(1);
      expect(m.paced).toBeUndefined();
    }
    while (ch.toClient.length > 0) ch.deliverToClient();
    // nothing is said back to a reader that does not pace
    expect(ch.toReader.length).toBe(0);
    for (const [i, k] of keys.entries()) expect(Buffer.from((await answers[i])!).equals(Buffer.from(src.held.get(idOf('height', k))!))).toBe(true);
    expect(served.counters()).toMatchObject({ messages: keys.length, answers: keys.length, largestAnswers: 1, mostInFlight: 0 });
  });

  it('PACED: never more than `inFlight` messages the client has not taken; a message at most `batchBytes` (one answer at least); the next when the client says taken; as many messages as the sizes say; the same bytes for the same asks', async () => {
    const src = await memorySource(createFsTileSource(await syntheticTileRoot()), ['height']);
    const keys = pyramid();
    const sizes = keys.map((k) => src.held.get(idOf('height', k))!.byteLength);
    const largest = Math.max(...sizes);
    // a bound of about five tiles of the fixture, and one below the largest tile (it leaves alone)
    for (const pacing of [{ batchBytes: 5 * largest, inFlight: 2 }, { batchBytes: 5 * largest, inFlight: 1 }, { batchBytes: largest - 1, inFlight: 3 }] satisfies ReaderPacing[]) {
      const ch = heldChannel();
      const served = servePackReader(src, ch.reader, pacing);
      const client = connectPackReader(ch.client);
      const answers = keys.map((k) => client.tile(SET, 'height', k));
      await turns(2);
      ch.deliverToReader();
      await turns(3);
      // every answer is with the reader now; only `inFlight` messages left it, each with one answer (the pipe was empty)
      expect(src.reads).toBeGreaterThanOrEqual(keys.length);
      expect(ch.toClient.length).toBe(pacing.inFlight);
      for (const m of ch.toClient as Posted[]) expect(m.answers.length).toBe(1);
      // THE EXPECTED MESSAGES: the first `inFlight` alone, then what waits, in the order asked, greedily up to the bound
      const expected: number[] = Array.from({ length: pacing.inFlight }, () => 1);
      for (let i = pacing.inFlight; i < sizes.length; ) {
        let n = 0;
        let b = 0;
        while (i < sizes.length && (n === 0 || b + sizes[i]! <= pacing.batchBytes)) {
          b += sizes[i++]!;
          n++;
        }
        expected.push(n);
      }
      const got: number[] = [];
      let mostOut = 0;
      let out = ch.toClient.length;
      while (ch.toClient.length > 0) {
        mostOut = Math.max(mostOut, out);
        const m = ch.toClient[0] as Posted;
        expect(m.paced).toBe(true);
        if (m.answers.length > 1) expect(bytesOf(m)).toBeLessThanOrEqual(pacing.batchBytes);
        got.push(m.answers.length);
        ch.deliverToClient();
        out--;
        // the client said it has taken them: one word back, and with it the next message (none before it)
        expect(ch.toReader).toEqual([{ t: 'taken' }]);
        const before = ch.toClient.length;
        ch.deliverToReader();
        out += ch.toClient.length - before;
        expect(ch.toClient.length - before).toBeLessThanOrEqual(1);
      }
      expect(mostOut).toBe(pacing.inFlight);
      expect(got).toEqual(expected);
      expect(served.counters()).toMatchObject({ messages: expected.length, answers: keys.length, largestAnswers: Math.max(...expected), mostInFlight: pacing.inFlight });
      if (pacing.batchBytes < largest) expect(got.every((n) => n === 1)).toBe(true);
      for (const [i, k] of keys.entries()) expect(Buffer.from((await answers[i])!).equals(Buffer.from(src.held.get(idOf('height', k))!))).toBe(true);
    }
  });

  it('while fewer than `inFlight` are out an answer leaves at once and alone; an error and the stats go through the same pace; a pacing that cannot pass is refused', async () => {
    const src = await memorySource(createFsTileSource(await syntheticTileRoot()), ['height']);
    const ch = heldChannel();
    servePackReader(src, ch.reader, { batchBytes: 1 << 20, inFlight: 2 });
    const client = connectPackReader(ch.client);
    const one = client.tile(SET, 'height', { face: 2, level: 1, x: 1, y: 1 });
    await turns(2);
    ch.deliverToReader();
    await turns(2);
    expect(ch.toClient.length).toBe(1);
    expect((ch.toClient[0] as Posted).answers.length).toBe(1);
    ch.deliverToClient();
    expect(Buffer.from((await one)!).equals(Buffer.from(src.held.get(idOf('height', { face: 2, level: 1, x: 1, y: 1 }))!))).toBe(true);
    ch.deliverToReader();
    // an error of the source, and the reader's counters asked for: answers like the others
    const bad = client.manifest('no-such-set');
    const stats = client.readStats();
    await turns(2);
    ch.deliverToReader();
    await turns(2);
    while (ch.toClient.length > 0) {
      ch.deliverToClient();
      ch.deliverToReader();
      await turns(1);
    }
    await expect(bad).rejects.toThrow('the pack list offers no set "no-such-set"');
    expect((await stats).fromMemory).toBe(1);
    // the message that leaves the reader with nothing more to answer carries its stats
    expect(client.stats().fromMemory).toBe(1);
    for (const p of [{ batchBytes: 0, inFlight: 2 }, { batchBytes: 1024, inFlight: 0 }, { batchBytes: 1024, inFlight: 1.5 }]) expect(() => servePackReader(src, heldChannel().reader, p)).toThrow('a pacing needs');
  });

  it('a further port of the reader (a tile worker\'s) is paced as well, each port on its own; over real message channels every answer arrives, in fewer messages than answers', async () => {
    const src = await memorySource(createFsTileSource(await syntheticTileRoot()), ['height', 'landcover']);
    const { port1, port2 } = new MessageChannel();
    const channels: { close(): void }[] = [port1, port2];
    try {
      const served = servePackReader(src, port2 as unknown as ReaderPort, { batchBytes: 64 * 1024, inFlight: 2 });
      const first = connectPackReader(port1 as unknown as ReaderPort, () => {
        const c = new MessageChannel();
        channels.push(c.port1, c.port2);
        return c as unknown as { port1: ReaderPort; port2: ReaderPort };
      });
      const clients = [first, connectPackReader(first.connect()), connectPackReader(first.connect())];
      const keys = pyramid();
      const got = await Promise.all(clients.map((c, i) => Promise.all(keys.map((k) => c.tile(SET, i === 1 ? 'landcover' : 'height', k)))));
      for (const [i, tiles] of got.entries()) for (const [j, k] of keys.entries()) expect(Buffer.from(tiles[j]!).equals(Buffer.from(src.held.get(idOf(i === 1 ? 'landcover' : 'height', k))!))).toBe(true);
      const c = served.counters();
      expect(c.answers).toBe(3 * keys.length);
      expect(c.messages).toBeLessThan(c.answers);
      expect(c.mostInFlight).toBeLessThanOrEqual(2);
    } finally {
      for (const p of channels) p.close();
    }
  });
});

/** Every tile of the body's pyramid (levels 0..2 of its layers) made resident in a store of its own over `source`; the digest of what is resident. */
async function digestOf(defs: DefLibrary, bodyId: string, source: TileSource, intake: TileIntake | null): Promise<{ digest: string; tiles: number }> {
  const def = defs.bodies[bodyId]!;
  const store = new TileStore(source, 4 * 1024 ** 3, null, intake);
  const terrain = new BodyTerrain(def, await source.manifest(def.terrain!.tileset), store, Object.values(defs.sites), undefined);
  await store.ensure(terrain.pyramidRequests(2), null, true);
  const hash = createHash('sha256');
  let tiles = 0;
  for (const ref of terrain.lcRef ? [terrain.heightRef, terrain.lcRef] : [terrain.heightRef]) {
    for (let level = 0; level < ref.maps.length; level++) {
      for (const num of [...ref.maps[level]!.keys()].sort((a, b) => a - b)) {
        const e = ref.maps[level]!.get(num)!;
        expect(e.state).toBe('resident');
        tiles++;
        hash.update(`${ref.layer}/${level}/${e.face}/${e.x}/${e.y}:${e.scale}:${e.offset}:${e.hMin}:${e.hMax}:${e.seamDone};`);
        if (e.q) hash.update(new Uint8Array(e.q.buffer, e.q.byteOffset, e.q.byteLength));
        if (e.data) hash.update(e.data);
      }
    }
  }
  return { digest: hash.digest('hex'), tiles };
}

describe('THE SAME BITS through a paced reader', () => {
  it("the fixture's Earth and Moon: the resident pyramid over the page's pace (with an intake, as on the page) is the one over the source itself, and over a reader without a pace", async () => {
    const root = await syntheticTileRoot();
    const defs = await fixtureDefs(REPO_ROOT);
    const fsSource = createFsTileSource(root);
    const channels: { close(): void }[] = [];
    const readerOf = (pacing: ReaderPacing | null): { client: TileSource; counters: () => ReturnType<ReturnType<typeof servePackReader>['counters']> } => {
      const { port1, port2 } = new MessageChannel();
      channels.push(port1, port2);
      const pack: PackTileSource = {
        ...fsSource,
        fileRange: async (set, rel, from, length) => (await fsSource.file(set, rel)).subarray(from, from + length),
        limit: () => undefined,
        addBootPack: () => undefined,
        packList: () => Promise.resolve({} as PackList),
        sets: () => Promise.resolve([]),
        stats: () => ({ requests: {}, bytesReceived: {}, failures: {}, bytesNeeded: 0, fromBoot: 0, fromCache: 0, fromNetwork: 0, fromMemory: 0, memoryBytes: 0, onWay: 0, packListLoads: 0, cacheErrors: 0, bootSetsRefused: [] }),
      };
      const served = servePackReader(pack, port2 as unknown as ReaderPort, pacing);
      return { client: connectPackReader(port1 as unknown as ReaderPort), counters: served.counters };
    };
    try {
      for (const bodyId of ['earth', 'moon']) {
        const reference = await digestOf(defs, bodyId, fsSource, null);
        expect(reference.tiles).toBeGreaterThanOrEqual(126);
        const unpaced = readerOf(null);
        expect(await digestOf(defs, bodyId, unpaced.client, null)).toEqual(reference);
        const paced = readerOf(READER_PACING);
        expect(await digestOf(defs, bodyId, paced.client, new TileIntake(turn))).toEqual(reference);
        const c = paced.counters();
        expect(c.answers).toBe(unpaced.counters().answers);
        expect(c.messages).toBeLessThan(c.answers);
        expect(c.largestBytes).toBeLessThanOrEqual(READER_PACING.batchBytes);
        expect(c.mostInFlight).toBeLessThanOrEqual(READER_PACING.inFlight);
      }
    } finally {
      for (const p of channels) p.close();
    }
  }, 120_000);
});
