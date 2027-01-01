/**
 * The packs a page fetches whole by their hash (`/pack/<hash>.pack`), as files on this process's own disk: each is read
 * from the bucket when it is first asked for, kept only when its bytes are those its name says, and sent from there. The
 * disk and not the memory, because most of them are asked for by nobody for hours. A name is a content address, so a file
 * is never stale and what an earlier process left behind is as good as new once its bytes are checked again.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** An object of the bucket, by the first half of its SHA-256. */
export interface PackObject {
  hash: string;
  bytes: number;
}
/** A pack: the file as it is read, and as it goes over the wire to a client that takes brotli. */
export interface ServedPack extends PackObject {
  br: PackObject | null;
}

const sha32 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex').slice(0, 32);
const isObject = (o: unknown): o is PackObject => typeof o === 'object' && o !== null && /^[0-9a-f]{32}$/.test((o as PackObject).hash) && (o as PackObject).bytes > 0;

/** The packs of a list (deploy/place-packs.json, or what a build before this one named): the ones that name their objects. */
export function packsOf(listed: Iterable<unknown>): ServedPack[] {
  const out: ServedPack[] = [];
  for (const p of listed) if (isObject(p)) out.push({ hash: p.hash, bytes: p.bytes, br: isObject((p as ServedPack).br) ? { hash: (p as ServedPack).br!.hash, bytes: (p as ServedPack).br!.bytes } : null });
  return out;
}

export class PackFiles {
  /** Hash -> its file, once this process has read all of it. */
  private readonly checked = new Map<string, Promise<string>>();

  constructor(
    private readonly dir: string,
    private readonly read: (hash: string) => Promise<Uint8Array>,
  ) {}

  /** The object's file; rejects when the bucket does not hold it or holds something else under its name (asked again, it is read again). */
  file(o: PackObject): Promise<string> {
    const known = this.checked.get(o.hash);
    if (known) return known;
    const file = this.fetch(o);
    this.checked.set(o.hash, file);
    file.catch(() => this.checked.delete(o.hash));
    return file;
  }

  /** An open handle on the object's file. */
  async open(o: PackObject): Promise<fs.promises.FileHandle> {
    const opened = await fs.promises.open(await this.file(o), 'r').catch(() => null);
    if (opened) return opened;
    // (The system empties temporary directories.)
    this.checked.delete(o.hash);
    return fs.promises.open(await this.file(o), 'r');
  }

  private async fetch(o: PackObject): Promise<string> {
    const file = path.join(this.dir, o.hash);
    const kept = await fs.promises.readFile(file).catch(() => null);
    if (kept && kept.length === o.bytes && sha32(kept) === o.hash) return file;
    const bytes = await this.read(o.hash);
    if (bytes.length !== o.bytes) throw new Error(`pack ${o.hash}: ${bytes.length} bytes in the bucket, its list says ${o.bytes}`);
    const h = sha32(bytes);
    if (h !== o.hash) throw new Error(`pack ${o.hash}: the bucket object hashes to ${h}`);
    await fs.promises.mkdir(this.dir, { recursive: true });
    const part = `${file}.${process.pid}.part`;
    await fs.promises.writeFile(part, bytes);
    await fs.promises.rename(part, file);
    return file;
  }
}
