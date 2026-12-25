/**
 * A long file in pieces, each with a turn of its own in the queue: what a browser has been told to fetch cannot be held back any
 * more, and a file of some megabytes would fill the line in front of the game's own socket. A server that sends no pieces sends
 * the whole. No browser but one puts a file together from pieces for the next visit, so it is kept here.
 */
import type { Lane, LoadQueue } from './queue';

const PIECE_LEAST = 32 * 1024;
const PIECE_MOST = 1024 * 1024;
/** Pieces of one file on their way at once, where the line has room for them. */
const SIDE_BY_SIDE = 3;

export interface PiecesOptions {
  /** The file's address on the page's origin, and the name of this reading of it. */
  path: string;
  key: string;
  lane: Lane;
  /** Files of a lane are finished in this order. */
  by: number;
  ask(init: RequestInit): Promise<Response>;
  /** Files of earlier visits; null: this browser keeps none. */
  kept: FileStore | null;
}

export type FileStore = Pick<Cache, 'match' | 'put'>;

interface Piece {
  from: number;
  r: Response;
  body: Blob;
}

export async function fetchInPieces(queue: LoadQueue, o: PiecesOptions): Promise<Response> {
  const old = (await o.kept?.match(o.path).catch(() => undefined)) ?? null;
  let next = 0;
  let total = Infinity;
  let tag: string | null = null;
  /** As much as fits when its turn comes: half the room, so that the line does not stand while the next is asked for. */
  const size = (): number => Math.max(1, Math.min(total - next, Math.max(PIECE_LEAST, Math.min(PIECE_MOST, Math.floor(queue.line.room / 2)))));
  const piece = (): Promise<Piece | null> =>
    queue.ask({
      key: `${o.key}@${asked++}`,
      lane: o.lane,
      by: o.by,
      bytes: size,
      part: true,
      run: async (signal, got) => {
        if (next >= total) return null;
        const from = next;
        const to = from + size();
        next = to;
        // (A file that has changed since its first piece comes whole.)
        const as: Record<string, string> = tag !== null ? { 'If-Range': tag } : from === 0 && old ? { 'If-None-Match': old.headers.get('etag') ?? '' } : {};
        const r = await o.ask({ signal, ...(o.lane === 'better' || o.lane === 'idle' ? { priority: 'low' } : {}), cache: 'no-store', headers: { Range: `bytes=${from}-${to - 1}`, ...as } });
        const body = await r.blob();
        got(body.size);
        return { from, r, body };
      },
    });
  let asked = 0;

  const first = (await piece())!;
  if (first.r.status === 304 && old) return old;
  if (first.r.status === 200) return keep(o, first.body, first.r.headers);
  if (first.r.status !== 206) return answerOf(first);
  tag = first.r.headers.get('etag');
  total = Number(/\/(\d+)$/.exec(first.r.headers.get('content-range') ?? '')?.[1]);
  const pieces = [first];
  /** An answer that is not a piece: the file in a newer version, or a refusal. */
  let instead: Piece | null = null;
  const pull = async (): Promise<void> => {
    while (next < total && !instead) {
      const p = await piece();
      if (p?.r.status === 206) pieces.push(p);
      else instead ??= p;
    }
  };
  await Promise.all(Array.from({ length: SIDE_BY_SIDE }, pull));
  if (instead) return (instead as Piece).r.status === 200 ? keep(o, (instead as Piece).body, (instead as Piece).r.headers) : answerOf(instead);
  pieces.sort((x, y) => x.from - y.from);
  let have = 0;
  for (const p of pieces) {
    if (p.from !== have) break;
    have += p.body.size;
  }
  if (have !== total) throw new TypeError(`${o.path}: its pieces do not make the file`);
  const type = first.r.headers.get('content-type') ?? '';
  return keep(o, new Blob(pieces.map((p) => p.body), { type }), new Headers({ 'Content-Type': type, 'Content-Length': String(have), ...(tag !== null ? { ETag: tag } : {}) }));
}

const answerOf = ({ r, body }: Piece): Response => new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });

/** The whole file, and a copy of it for the next visit when the server can say later whether it is still the same. */
function keep(o: PiecesOptions, body: Blob, headers: Headers): Response {
  if (o.kept && headers.get('etag')) o.kept.put(o.path, new Response(body, { headers })).catch(() => undefined);
  return new Response(body, { status: 200, headers });
}
