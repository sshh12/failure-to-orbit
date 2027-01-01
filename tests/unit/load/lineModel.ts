/** A line with one narrow place: whatever is sent to the page waits there behind what was sent before it, the game's own words too. */
import type { Carrier, LoadQueue } from '@/app/load';

const STEP_MS = 5;

export interface LineModel {
  readonly now: number;
  /** Bytes sent to the page so far. */
  readonly carried: number;
  /** Bytes from a server: resolves when the last of them is through. */
  carry(bytes: number, signal?: AbortSignal): Promise<void>;
  /** A server that answers with pieces of files of these sizes, as `fetch`. */
  server(sizes: Record<string, number>): (path: string, init: RequestInit) => Promise<Response>;
  /** The page's pack reader with always more to read. */
  reader(): Carrier;
  /** Time passes with frames of the page, and the socket's round trip measured every second. Every answer to the pilot in it, ms. */
  run(seconds: number, frame?: (ms: number) => void): Promise<number[]>;
}

export interface LineOptions {
  mbit: number;
  rttMs: number;
  socket: boolean;
  /** What a word of the game's socket takes longer at a time of the page, ms, for no fault of the loads. */
  late?(ms: number): number;
  /** What the servers of the files take to begin, ms. */
  serverMs?: number;
  /** The page draws, and hears its socket, this often, ms. */
  frameMs?: number;
}

export function lineModel(o: LineOptions, queueOf: (now: () => number) => LoadQueue): { line: LineModel; queue: LoadQueue } {
  let now = 0;
  /** When the narrow place is through with what has reached it. */
  let free = 0;
  const waiting: { at: number; done: () => void }[] = [];
  const bytesPerMs = (o.mbit * 1e6) / 8 / 1000;
  const at = (ms: number): Promise<void> => new Promise((done) => waiting.push({ at: ms, done }));
  /** The page asks now; the answer's last byte is here at the time this gives. */
  const arrival = (bytes: number): number => {
    carried += bytes;
    free = Math.max(free, now + o.rttMs / 2) + bytes / bytesPerMs;
    return free + o.rttMs / 2;
  };
  let heard: { floorMs: number; excessMs: number } | null = null;
  const frameMs = o.frameMs ?? 15;
  let floor = Infinity;
  let probeAt = 0;
  let carried = 0;
  let probes = 0;
  const queue = queueOf(() => now);
  const line: LineModel = {
    get now() {
      return now;
    },
    get carried() {
      return carried;
    },
    carry: (bytes) => at(arrival(bytes)),
    server: (sizes) => async (path, init) => {
      const total = sizes[path]!;
      const asked = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range') ?? '')!;
      const [from, to] = [Number(asked[1]), Math.min(total - 1, Number(asked[2]))];
      await at(arrival(to - from + 1) + (o.serverMs ?? 0));
      return new Response(new Uint8Array(to - from + 1), { status: 206, headers: { 'Content-Range': `bytes ${from}-${to}/${total}`, ETag: '"1"' } });
    },
    reader() {
      let room = 0;
      let onWay = 0;
      let received = 0;
      const send = (): void => {
        for (;;) {
          const bytes = Math.min(4e6, Math.max(32 * 1024, room / 4));
          if (onWay > 0 && onWay + bytes > room) return;
          onWay += bytes;
          void at(arrival(bytes) + (o.serverMs ?? 0)).then(() => {
            onWay -= bytes;
            received += bytes;
            send();
          });
        }
      };
      return {
        allow(bytes) {
          room = bytes;
          send();
        },
        read: async () => ({ received, onWay }),
      };
    },
    async run(seconds, frame) {
      const answers: number[] = [];
      for (const end = now + seconds * 1000; now < end; now += STEP_MS) {
        for (const w of waiting.filter((x) => x.at <= now)) {
          waiting.splice(waiting.indexOf(w), 1);
          w.done();
        }
        // (What an answer sets off goes through a few promises, and a body through the platform's own turns.)
        await new Promise((r) => setImmediate(r));
        const answer = arrival(200) - now + (o.late?.(now) ?? 0);
        if (now % 100 === 0) answers.push(answer);
        if (o.socket && now >= probeAt) {
          const due = now + answer;
          const heardAt = o.frameMs ? Math.ceil(due / frameMs) * frameMs : due;
          const asked = heardAt - now;
          // (A page's timer is never on the beat, or it would meet the same moment of every request.)
          probeAt += 1000 + ((probes++ * 137) % 230);
          void at(heardAt).then(() => {
            floor = Math.min(floor, asked);
            heard = { floorMs: floor, excessMs: asked - floor };
          });
        }
        if (now % frameMs === 0) {
          queue.step({ calm: true, line: heard });
          frame?.(now);
        }
      }
      return answers;
    },
  };
  return { line, queue };
}
