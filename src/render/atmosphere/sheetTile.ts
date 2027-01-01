/**
 * The two periodic tiles of the far clouds (shaders/sheetField.ts), made on the CPU (a worker's work), and what they are made of: noise
 * of a given spectrum by the Fourier transform, rounded heads, puffs, an order by rank. Pure functions of a seed.
 */
import { equalise } from './noiseVolume';

/** Texels along a side of the tiles of the far clouds (a power of two): what they show is made of lengths in texels. */
export const SHEET_TILE = 512;

/** In-place complex Fourier transform of an n x n field (n a power of two), not normalised. */
function fft2(re: Float32Array, im: Float32Array, n: number): void {
  const bits = Math.log2(n);
  const cos = new Float32Array(n >> 1);
  const sin = new Float32Array(n >> 1);
  for (let i = 0; i < n >> 1; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const flip = new Uint32Array(n);
  for (let i = 0; i < n; i++) flip[i] = ((flip[i >> 1]! >> 1) | ((i & 1) << (bits - 1))) >>> 0;
  // (Eight lines side by side: down the columns they lie in the same lines of the cache.)
  const W = 8;
  const a = new Float32Array(n * W);
  const b = new Float32Array(n * W);
  const lines = (start: number, step: number, side: number): void => {
    let any = 0;
    for (let i = 0; i < n; i++) {
      const at = start + flip[i]! * step;
      for (let w = 0; w < W; w++) {
        a[i * W + w] = re[at + w * side]!;
        b[i * W + w] = im[at + w * side]!;
        any += Math.abs(a[i * W + w]!) + Math.abs(b[i * W + w]!);
      }
    }
    if (any === 0) return;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const turn = n / size;
      for (let s = 0; s < n; s += size) {
        for (let k = 0, t = 0; k < half; k++, t += turn) {
          const c = cos[t]!;
          const d = sin[t]!;
          const p0 = (s + k) * W;
          const q0 = p0 + half * W;
          for (let w = 0; w < W; w++) {
            const p = p0 + w;
            const q = q0 + w;
            const x = a[q]! * c - b[q]! * d;
            const y = a[q]! * d + b[q]! * c;
            a[q] = a[p]! - x;
            b[q] = b[p]! - y;
            a[p]! += x;
            b[p]! += y;
          }
        }
      }
    }
    for (let i = 0; i < n; i++) {
      for (let w = 0; w < W; w++) {
        re[start + i * step + w * side] = a[i * W + w]!;
        im[start + i * step + w * side] = b[i * W + w]!;
      }
    }
  };
  for (let y = 0; y < n; y += W) lines(y * n, 1, n);
  for (let x = 0; x < n; x += W) lines(x, n, 1);
}

/** A generator of numbers in [0, 1) from a seed. */
function numbers(seed: number): () => number {
  let s = (seed * 0x9e3779b9) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Two noises of zero mean and unit deviation with the amplitude 'spectrum' gives for (kx, ky) cycles a tile. */
function noises(n: number, spectrum: (kx: number, ky: number, k: number) => number, random: () => number): [Float32Array, Float32Array] {
  const re = new Float32Array(n * n);
  const im = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    const ky = y < n / 2 ? y : y - n;
    for (let x = 0; x < n; x++) {
      const kx = x < n / 2 ? x : x - n;
      const k = Math.sqrt(kx * kx + ky * ky);
      const share = k > 0 ? spectrum(kx, ky, k) : 0;
      if (share < 1e-7) continue;
      const a = share * Math.sqrt(-2 * Math.log(1 - random()));
      const p = 2 * Math.PI * random();
      re[y * n + x] = a * Math.cos(p);
      im[y * n + x] = a * Math.sin(p);
    }
  }
  // (The real and the imaginary part of the transform of numbers that know nothing of each other do not either.)
  fft2(re, im, n);
  return [unit(re), unit(im)];
}

/** Shifted and scaled to zero mean and unit deviation, in place. */
function unit(a: Float32Array): Float32Array {
  let s = 0;
  let s2 = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i]!;
    s2 += a[i]! * a[i]!;
  }
  const mean = s / a.length;
  const scale = 1 / Math.sqrt(Math.max(s2 / a.length - mean * mean, 1e-20));
  for (let i = 0; i < a.length; i++) a[i] = (a[i]! - mean) * scale;
  return a;
}

/** The value below which a share p of a normal distribution lies. */
function probit(p: number): number {
  const q = Math.min(p, 1 - p);
  const t = Math.sqrt(-2 * Math.log(Math.max(q, 1e-12)));
  const z = t - (2.515517 + 0.802853 * t + 0.010328 * t * t) / (1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t);
  return p > 0.5 ? z : -z;
}

/** The same order of values, spread evenly over 0..1, in place. */
function even(a: Float32Array): Float32Array {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < a.length; i++) {
    lo = Math.min(lo, a[i]!);
    hi = Math.max(hi, a[i]!);
  }
  for (let i = 0; i < a.length; i++) a[i] = (a[i]! - lo) / Math.max(hi - lo, 1e-20);
  equalise(a);
  return a;
}
/** ... with a normal distribution. */
function normal(a: Float32Array): Float32Array {
  even(a);
  const least = 0.5 / a.length;
  for (let i = 0; i < a.length; i++) a[i] = probit(Math.min(Math.max(a[i]!, least), 1 - least));
  return a;
}

/** A displacement (texels): where the stuff at each place has come from. */
type Shift = readonly [Float32Array, Float32Array];

/** The field carried by a displacement. */
function carried(a: Float32Array, n: number, d: Shift): Float32Array {
  const out = new Float32Array(a.length);
  const wrap = n - 1;
  for (let y = 0, i = 0; y < n; y++) {
    for (let x = 0; x < n; x++, i++) {
      const u = x + d[0][i]!;
      const v = y + d[1][i]!;
      const x0 = Math.floor(u);
      const y0 = Math.floor(v);
      const fx = u - x0;
      const fy = v - y0;
      const r0 = (y0 & wrap) * n;
      const r1 = ((y0 + 1) & wrap) * n;
      const c0 = x0 & wrap;
      const c1 = (x0 + 1) & wrap;
      out[i] = (a[r0 + c0]! * (1 - fx) + a[r0 + c1]! * fx) * (1 - fy) + (a[r1 + c0]! * (1 - fx) + a[r1 + c1]! * fx) * fy;
    }
  }
  return out;
}

/** The displacement a after b. */
function after(a: Shift, b: Shift, n: number): Shift {
  const x = carried(b[0], n, a);
  const y = carried(b[1], n, a);
  for (let i = 0; i < x.length; i++) {
    x[i]! += a[0][i]!;
    y[i]! += a[1][i]!;
  }
  return [x, y];
}

/** What a steady swirl round the heights of 'psi' does to the air, 'amount' texels in the mean: a short way, doubled five times. */
function swirl(psi: Float32Array, n: number, amount: number): Shift {
  const x = new Float32Array(n * n);
  const y = new Float32Array(n * n);
  const wrap = n - 1;
  let s2 = 0;
  for (let r = 0, i = 0; r < n; r++) {
    for (let c = 0; c < n; c++, i++) {
      x[i] = psi[((r + 1) & wrap) * n + c]! - psi[((r - 1) & wrap) * n + c]!;
      y[i] = psi[r * n + ((c - 1) & wrap)]! - psi[r * n + ((c + 1) & wrap)]!;
      s2 += x[i]! * x[i]! + y[i]! * y[i]!;
    }
  }
  const scale = amount / 32 / Math.sqrt(s2 / (n * n));
  for (let i = 0; i < x.length; i++) {
    x[i]! *= scale;
    y[i]! *= scale;
  }
  let d: Shift = [x, y];
  for (let k = 0; k < 5; k++) d = after(d, d, n);
  return d;
}

/** The field trailed along the rows over some 'length' texels, with a slope: it begins sharply and ends as a veil. */
function trailed(a: Float32Array, n: number, length: number, slope: Float32Array): Float32Array {
  let now = a;
  let next: Float32Array = new Float32Array(n * n);
  const wrap = n - 1;
  for (let s = 1; s < 4 * length; s *= 2) {
    const k = Math.exp(-s / length);
    const own = 1 / (1 + k);
    const back = k / (1 + k);
    for (let r = 0, i = 0; r < n; r++) {
      for (let c = 0; c < n; c++, i++) {
        const y = r - s * slope[i]!;
        const y0 = Math.floor(y);
        const f = y - y0;
        const x = (c - s) & wrap;
        next[i] = own * now[i]! + back * (now[(y0 & wrap) * n + x]! * (1 - f) + now[((y0 + 1) & wrap) * n + x]! * f);
      }
    }
    const free = now === a ? new Float32Array(n * n) : now;
    now = next;
    next = free;
  }
  return now;
}

/** Of m x m points, one in each cell of a grid laid over the field and carried by 'd': the distance to the nearest, and how much further the next one is (cells). */
function cells(n: number, m: number, random: () => number, d: Shift, each: (nearest: number, further: number) => number): Float32Array {
  const px = new Float32Array(m * m);
  const py = new Float32Array(m * m);
  for (let i = 0; i < m * m; i++) {
    px[i] = 0.08 + 0.84 * random();
    py[i] = 0.08 + 0.84 * random();
  }
  const wrap = (k: number): number => ((k % m) + m) % m;
  const out = new Float32Array(n * n);
  for (let r = 0, i = 0; r < n; r++) {
    for (let c = 0; c < n; c++, i++) {
      const x = ((c + d[0][i]!) * m) / n;
      const y = ((r + d[1][i]!) * m) / n;
      const a = Math.floor(x);
      const b = Math.floor(y);
      let d1 = 9;
      let d2 = 9;
      for (let q = b - 1; q <= b + 1; q++) {
        const row = wrap(q) * m;
        for (let p = a - 1; p <= a + 1; p++) {
          const k = row + wrap(p);
          const dx = p + px[k]! - x;
          const dy = q + py[k]! - y;
          const e = dx * dx + dy * dy;
          if (e < d1) {
            d2 = d1;
            d1 = e;
          } else if (e < d2) d2 = e;
        }
      }
      d1 = Math.sqrt(d1);
      out[i] = each(d1, Math.sqrt(d2) - d1);
    }
  }
  return out;
}

/** A puff: its place, its radius (texels), and how far its middle stands over the field. */
type Puff = [x: number, y: number, r: number, rho: number];
/** Puffs laid over the field: each falls by 'c' from its middle to its radius; 'bend' bends the outlines of the larger ones. */
function puffs(field: Float32Array, n: number, of: Puff[], c: number, bend: Shift): void {
  const wrap = n - 1;
  const grow = Math.min(Math.sqrt(3.5 / c), 1.6);
  for (const [px, py, r, rho] of of) {
    const reach = r * grow;
    const bent = Math.min(r / 5, 1);
    for (let y = Math.floor(py - reach); y <= Math.ceil(py + reach); y++) {
      const row = (y & wrap) * n;
      for (let x = Math.floor(px - reach); x <= Math.ceil(px + reach); x++) {
        const k = row + (x & wrap);
        const dx = x + 0.5 + bent * bend[0][k]! - px;
        const dy = y + 0.5 + bent * bend[1][k]! - py;
        const w = rho - (c * (dx * dx + dy * dy)) / (r * r);
        if (w > field[k]!) field[k] = w;
      }
    }
  }
}

/** Every level of a tile of four channels (values 0..1) as bytes, each the mean of four texels of the one before. */
function tileLevels(channels: Float32Array[], n: number): Uint8Array<ArrayBuffer>[] {
  const levels: Uint8Array<ArrayBuffer>[] = [];
  let now = channels;
  for (let m = n; ; m >>= 1) {
    const bytes = new Uint8Array(m * m * 4);
    for (let c = 0; c < 4; c++) {
      const a = now[c]!;
      for (let i = 0; i < m * m; i++) bytes[i * 4 + c] = Math.round(Math.min(Math.max(a[i]!, 0), 1) * 255);
    }
    levels.push(bytes);
    if (m === 1) return levels;
    const h = m >> 1;
    now = now.map((a) => {
      const o = new Float32Array(h * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < h; x++) o[y * h + x] = 0.25 * (a[2 * y * m + 2 * x]! + a[2 * y * m + 2 * x + 1]! + a[(2 * y + 1) * m + 2 * x]! + a[(2 * y + 1) * m + 2 * x + 1]!);
      return o;
    });
  }
}

/** A smooth field at a larger size (cubic, which leaves no creases where a bend is taken from it). */
function enlarged(a: Float32Array, m: number, n: number): Float32Array {
  const out = new Float32Array(n * n);
  const rows = new Float32Array(m * n);
  const wrap = m - 1;
  const weights = (f: number): [number, number, number, number] => [(1 - f) ** 3 / 6, (4 - 6 * f * f + 3 * f ** 3) / 6, (1 + 3 * f + 3 * f * f - 3 * f ** 3) / 6, f ** 3 / 6];
  for (let x = 0; x < n; x++) {
    const u = ((x + 0.5) * m) / n - 0.5;
    const i = Math.floor(u);
    const w = weights(u - i);
    for (let y = 0; y < m; y++) for (let k = 0; k < 4; k++) rows[y * n + x]! += w[k]! * a[y * m + ((i + k - 1) & wrap)]!;
  }
  for (let y = 0; y < n; y++) {
    const u = ((y + 0.5) * m) / n - 0.5;
    const i = Math.floor(u);
    const w = weights(u - i);
    for (let k = 0; k < 4; k++) {
      const from = ((i + k - 1) & wrap) * n;
      for (let x = 0; x < n; x++) out[y * n + x]! += w[k]! * rows[from + x]!;
    }
  }
  return out;
}

const mixed = (n: number, of: (i: number) => number): Float32Array => {
  const o = new Float32Array(n * n);
  for (let i = 0; i < o.length; i++) o[i] = of(i);
  return o;
};
const added = (to: Float32Array, a: Float32Array, by: number): void => {
  for (let i = 0; i < to.length; i++) to[i]! += by * a[i]!;
};

/**
 * The tile of the far sheets, every channel spread evenly over 0..1: x = sheets that begin sharply and end as veils, at three
 * sizes, folded by the winds; y = heads on heads, parted by lanes; z = fibres drawn out along the rows; w = a slow noise.
 */
function windTile(seed: number): Float32Array[] {
  const n = SHEET_TILE;
  const random = numbers(seed);
  const small = 256;
  const band = (power: number, lo: number, hi: number) => (_x: number, _y: number, k: number): number => k ** -power * Math.exp(-((k / hi) ** 2)) * (1 - Math.exp(-((k / lo) ** 4)));
  const pair = (power: number, lo: number, hi: number): [Float32Array, Float32Array] => noises(n, band(power, lo, hi), random);
  const wind = (power: number, lo: number, hi: number, amount: number): Shift => {
    const d = swirl(noises(small, band(power, lo, hi), random)[0], small, (amount * small) / n);
    const grown = d.map((a) => enlarged(a, small, n).map((v) => (v * n) / small));
    return [grown[0]!, grown[1]!];
  };
  const large = wind(2.6, 2, 6, (60 * n) / 1024);
  const middle = wind(2.6, 5, 15, (26 * n) / 1024);
  const little = wind(2.4, 14, 40, (9 * n) / 1024);
  const [slopes, slow] = noises(small, band(1.8, 1.5, 60), random);
  const slope = enlarged(slopes, small, n).map((v) => 0.25 * v);

  const folds = new Float32Array(n * n);
  const step = (x: number): number => 1 / (1 + Math.exp(-x));
  const sizes: [lo: number, hi: number, length: number, share: number, by: Shift][] = [
    [3, 9, 80, 1, after(middle, large, n)],
    [9, 26, 30, 0.7, middle],
    [28, 80, 11, 0.5, little],
  ];
  for (const [lo, hi, length, share, by] of sizes) {
    const [a, b] = pair(1.8, lo, hi);
    added(folds, unit(carried(trailed(mixed(n, (i) => step(9 * a[i]!) * (0.5 + 0.5 * step(2 * b[i]!))), n, (length * n) / 1024, slope), n, by)), share);
  }
  unit(folds);

  const [grain, lumps] = pair(1.2, 12, 1e9);
  added(folds, grain, 0.12);
  const all: Shift = [mixed(n, (i) => 0.12 * large[0][i]! + 0.15 * middle[0][i]! + 0.25 * little[0][i]!), mixed(n, (i) => 0.12 * large[1][i]! + 0.15 * middle[1][i]! + 0.25 * little[1][i]!)];
  const heads = mixed(n, (i) => 0.3 * lumps[i]!);
  for (const [count, share] of [[25, 0.8], [61, 0.8], [149, 0.6], [341, 0.4]] as const) {
    added(heads, unit(cells(n, count, random, all, (nearest, further) => -(Math.min(nearest, 1.1) ** 2) - 0.25 * Math.exp(-further / 0.07))), share);
  }

  const fibres = new Float32Array(n * n);
  for (const [lo, length, share] of [[5, 150, 0.9], [16, 100, 1], [50, 60, 0.6]] as const) {
    const [a] = pair(1, lo, lo * 4);
    added(fibres, unit(trailed(mixed(n, (i) => Math.exp(0.9 * a[i]!)), n, (length * n) / 1024, slope)), share);
  }
  const bent: Shift = [mixed(n, (i) => 0.24 * large[0][i]! + 0.1 * middle[0][i]!), mixed(n, (i) => 0.24 * large[1][i]! + 0.1 * middle[1][i]!)];
  return [folds, heads, carried(fibres, n, bent), enlarged(slow, small, n)].map(even);
}

/**
 * The tile of the small clouds, every channel normally distributed (-3..3 as 0..1): puffs in rows (x), round open cells (y)
 * and in lumps (z), and the billows of a cloud (w).
 */
function puffTile(seed: number): Float32Array[] {
  const n = SHEET_TILE;
  const random = numbers(seed);
  const gauss = (): number => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const band = (power: number, lo: number, hi: number) => (_x: number, _y: number, k: number): number => k ** -power * Math.exp(-((k / hi) ** 2)) * (1 - Math.exp(-((k / lo) ** 2)));
  const [lumps] = noises(n, band(1.5, 3, 60), random);
  const [fine] = noises(n, band(1.3, 24, 230), random);
  const [soft] = noises(n, band(1.6, 4, 120), random);
  const [waves] = noises(n, (kx, ky) => (Math.abs(ky) > 4 ? Math.exp(-(((Math.abs(ky) - 16) / 8) ** 2) - (kx / 2.6) ** 2) : 0), random);
  const [faults, unrest] = noises(n, band(1.4, 2, 22), random);
  const [meander] = noises(n, (_kx, _ky, k) => Math.exp(-((k / 4.5) ** 2)), random);
  const rows = mixed(n, (i) => waves[((Math.floor(i / n) + Math.round(11 * meander[i]!) + n) % n) * n + (i % n)]! + 0.7 * faults[i]!);
  const [wx, wy] = noises(n, band(2, 2, 20), random);
  const [bx, by] = noises(n, band(1.2, 40, 110), random);

  // (Open cells: clouds stand where the two nearest of scattered middles are about as far.)
  const middles = 6;
  const open = cells(n, middles, random, [wx, wy].map((a) => a.map((v) => 6 * v)) as unknown as Shift, (_nearest, further) => Math.max((-further * n) / middles / 8, -3));
  added(open, unrest, 0.5);
  unit(open);

  const out: Float32Array[] = [];
  for (const [order, across, down, more, largest] of [[rows, 42, 64, 500, 6], [open, 54, 54, 1500, 9], [lumps, 54, 54, 1500, 9]] as const) {
    const all: Puff[] = [];
    const puff = (x: number, y: number): void => {
      const k = (Math.floor(y) & (n - 1)) * n + (Math.floor(x) & (n - 1));
      const r = 1.7 * (1 - random() * (1 - (1.7 / largest) ** 1.7)) ** (-1 / 1.7);
      all.push([x, y, r, order[k]! + 0.6 * gauss() + 0.45 * Math.log(r / 1.7)]);
    };
    for (let y = 0; y < down; y++) {
      const shift = random();
      for (let x = 0; x < across; x++) puff(((x + shift + 0.5 + 0.95 * (random() - 0.5)) * n) / across, ((y + 0.5 + 0.95 * (random() - 0.5)) * n) / down);
    }
    for (let i = 0; i < more; i++) puff(n * random(), n * random());
    const field = mixed(n, (i) => 0.35 * soft[i]! - 2.6 + 0.3 * order[i]!);
    puffs(field, n, all, 2, [bx, by].map((a) => a.map((v) => 1.1 * v)) as unknown as Shift);
    added(field, fine, 0.14);
    out.push(field);
  }
  const billows = mixed(n, () => -9);
  puffs(billows, n, Array.from({ length: 1500 }, (): Puff => [n * random(), n * random(), 6 + 8 * random(), 0]), 1, [bx, by].map((a) => a.map((v) => 2.2 * v)) as unknown as Shift);
  out.push(mixed(n, (i) => Math.max(billows[i]!, -1.5) + 0.1 * fine[i]! + 0.35 * soft[i]!));
  return out.map((a) => normal(a).map((v) => v / 6 + 0.5));
}

export interface SheetTileRequest {
  /** 'wind' = the sheets of the weather map, 'puffs' = the small clouds of fair weather. */
  kind: 'wind' | 'puffs';
}
export type SheetTileAnswer = { ok: true; levels: Uint8Array<ArrayBuffer>[] } | { ok: false; error: string };

/** One tile, the same for everybody. */
export function bakeSheetTile({ kind }: SheetTileRequest): Uint8Array<ArrayBuffer>[] {
  return tileLevels(kind === 'wind' ? windTile(7) : puffTile(7), SHEET_TILE);
}
