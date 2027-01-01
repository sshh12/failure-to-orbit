import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { LookStore, type LookSource } from '@/render/shared/looks';
import { placePackLooks } from '@/render/shared/placePacks';
import { partLook, vehicleLook, type Look } from '../../../tools/pack/look';
import { meshContent, writePack, type BakedPack } from '../../../tools/pack/writePack';
import { loadLibrary } from '../../../tools/sim/realWorld';

let defs: DefLibrary;
let boat: BakedPack;
/** Vehicles in one piece. */
let wholes: Record<string, BakedPack>;
/** A part that a page makes itself. */
let rocket: string;
beforeAll(async () => {
  defs = await loadLibrary();
  rocket = Object.values(defs.parts).find((p) => p.visual)!.id;
  const pack = (look: Look): BakedPack => writePack(`look:${look.id}`, [meshContent({ look, level: 1 })], {} as never);
  boat = pack(partLook(defs, 'rescue-boat'));
  wholes = Object.fromEntries(['rescue-boat', 'module-hab'].map((id) => [`vehicle:${id}`, pack(vehicleLook(defs, id, (part) => partLook(defs, part)))]));
});

/** A server that has these packs and answers after `ms`, and what it was asked for. */
function server(answer: (address: string) => Response | Error, ms = 0) {
  const asked: string[] = [];
  const looks = placePackLooks(
    defs,
    async (address) => {
      asked.push(address);
      if (ms > 0) await new Promise((done) => setTimeout(done, ms));
      const a = answer(address);
      if (a instanceof Error) throw a;
      return a;
    },
    { 'look:rescue-boat': { hash: boat.hash }, 'look:jeep': { hash: 'a'.repeat(32) }, [`look:${rocket}`]: { hash: 'b'.repeat(32) }, far: { hash: 'c'.repeat(32) }, ...Object.fromEntries(Object.entries(wholes).map(([id, { hash }]) => [`look:${id}`, { hash }])) },
  );
  return { looks, asked };
}
const packed = (): Response => new Response(new Uint8Array(boat.file));

describe('the looks of things on a phone, from the packs of its build', () => {
  it('a boat comes from its pack, asked for once, in the colours its look names', async () => {
    const { looks, asked } = server(packed);
    const [near, far] = [await looks.ask('rescue-boat', 1), await looks.ask('rescue-boat', 2)];
    expect(asked).toEqual([`/pack/${boat.hash}.pack`]);
    expect(far!.triangles).toBe(near!.triangles);
    const names = near!.materials.map((m) => m.id);
    expect(names).toContain('paint/orange');
    expect(names.filter((n) => n.startsWith('@'))).toEqual([]);
  });

  it('what a page makes itself, and what no pack holds, is not asked for', async () => {
    const { looks, asked } = server(packed);
    for (const look of [rocket, 'carrier-jet', 'structure:a/b/0', 'far:1234']) expect(await looks.ask(look, 3), look).toBeNull();
    expect(asked).toEqual([]);
  });

  /** A page of 60 pictures a second that wants to draw the boat; whether it can in each, and whether anything waits for that. */
  async function watch(server: { looks: LookSource }, seconds: number, each?: (second: number) => void): Promise<{ drawn: boolean; waits: boolean }[]> {
    const store = new LookStore([server.looks], () => {});
    const seen: { drawn: boolean; waits: boolean }[] = [];
    for (let frame = 0; frame < seconds * 60; frame++) {
      if (frame % 60 === 0) each?.(frame / 60);
      store.begin(frame);
      const drawn = store.at('rescue-boat', 3) !== null;
      if (drawn) store.at('rescue-boat', 1);
      seen.push({ drawn, waits: store.pending > 0 });
      await vi.advanceTimersByTimeAsync(1000 / 60);
    }
    return seen;
  }

  it('a line that breaks off, a server that is busy and one that is away for a minute cost a thing its look only until they are back, and no launch waits for it', async () => {
    vi.useFakeTimers();
    try {
      const broken = (): Response => new Response(new ReadableStream({ start: (body) => (body.enqueue(new Uint8Array(100)), body.error(new Error('gone'))) }));
      for (const fails of [broken, () => new Response('', { status: 503 }), () => new Error('offline')]) {
        let away = true;
        const seen = await watch(server(() => (away ? fails() : packed())), 90, (second) => (away = second < 60));
        expect(seen.findIndex((f) => f.drawn) / 60).toBeGreaterThan(59);
        expect(seen.slice(85 * 60).every((f) => f.drawn)).toBe(true);
        expect(seen.slice(60).filter((f) => !f.drawn && f.waits)).toEqual([]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('a pack that takes long is waited for a few seconds and drawn when it is there, asked for once', async () => {
    vi.useFakeTimers();
    try {
      const { looks, asked } = server(packed, 20_000);
      const seen = await watch({ looks }, 25);
      expect(seen.slice(0, 60).every((f) => f.waits && !f.drawn)).toBe(true);
      expect(seen.slice(6 * 60, 19 * 60).some((f) => f.waits || f.drawn)).toBe(false);
      expect(seen[21 * 60]!.drawn).toBe(true);
      expect(asked).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a request that hangs is given up after some minutes and made anew', async () => {
    vi.useFakeTimers();
    try {
      let first = true;
      const looks = placePackLooks(defs, () => (first ? ((first = false), new Promise<Response>(() => {})) : Promise.resolve(packed())), { 'look:rescue-boat': { hash: boat.hash } });
      const seen = await watch({ looks }, 200);
      expect(seen.findIndex((f) => f.drawn) / 60).toBeGreaterThan(60);
      expect(seen.at(-1)!.drawn).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a module whose ports are painted otherwise than it is comes in one piece with the colours of both', async () => {
    const { looks } = server((address) => new Response(new Uint8Array(Object.values(wholes).find(({ hash }) => address.includes(hash))!.file)));
    const trims = [...new Set(defs.vehicles['module-hab']!.parts.flatMap((p) => defs.parts[p.def]!.look?.paint?.trim?.default ?? []))];
    expect(trims.length).toBeGreaterThan(1);
    const names = (await looks.ask('vehicle:module-hab', 3))!.materials.map((m) => m.id);
    expect(names).toEqual(expect.arrayContaining(trims.map((colour) => `paint/${colour}`)));
    expect(names.filter((n) => n.startsWith('@'))).toEqual([]);
  });

  it('a server that has no packs and answers with its page is asked once', async () => {
    const { looks, asked } = server(() => new Response('<!doctype html><html></html>'));
    expect(await looks.ask('rescue-boat', 1)).toBeNull();
    expect(await looks.ask('jeep', 1)).toBeNull();
    expect(asked).toHaveLength(1);
  });
});
