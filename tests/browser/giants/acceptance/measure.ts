/**
 * planet-render round 3: the measures of review 1 (its scripts under
 * out/scratch/planet-render-review-1/tools/, git-ignored) ported to TypeScript, so that the acceptance spec measures the
 * game's frames as the reviewer measured them, and measures that the review did not make but round 3 is held to (the
 * lead's request planet-render-1: streaks, the approach's pops, the pass's boil). Every picture is an 8-bit sRGB PNG of
 * the page; "linear" is the sRGB decoding; luminance is Rec. 709's. Pure: no page, no GPU.
 */
import { PNG } from 'pngjs';

export const LUMA = [0.2126, 0.7152, 0.0722] as const;

export interface Picture {
  width: number;
  height: number;
  /** RGBA, 8 bits a channel, row 0 at the top. */
  data: Uint8Array;
}

export function decodePng(buf: Buffer): Picture {
  const png = PNG.sync.read(buf);
  return { width: png.width, height: png.height, data: new Uint8Array(png.data.buffer, png.data.byteOffset, png.data.byteLength) };
}

const LIN = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
export const linOf8 = (v: number): number => LIN[v]!;
export const to8 = (v: number): number => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));

/** Linear luminance of every pixel. */
export function luminance(p: Picture): Float64Array {
  const out = new Float64Array(p.width * p.height);
  for (let i = 0; i < out.length; i++) out[i] = LUMA[0] * LIN[p.data[i * 4]!]! + LUMA[1] * LIN[p.data[i * 4 + 1]!]! + LUMA[2] * LIN[p.data[i * 4 + 2]!]!;
  return out;
}

/** numpy's percentile (linear interpolation between the order statistics). */
export function percentile(values: ArrayLike<number>, q: number): number {
  const s = Float64Array.from(values).sort();
  const x = (q / 100) * (s.length - 1);
  const i = Math.floor(x);
  return i + 1 < s.length ? s[i]! + (s[i + 1]! - s[i]!) * (x - i) : s[i]!;
}

/**
 * The reviewer's box: a centred mean of 2r + 1 samples with the edge repeated, down the columns then along the rows
 * (detail.py `box`).
 */
export function boxBlur(a: Float64Array, w: number, h: number, r: number): Float64Array {
  const k = 2 * r + 1;
  const tmp = new Float64Array(w * h);
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let j = -r; j <= r; j++) s += a[Math.min(h - 1, Math.max(0, j)) * w + x]!;
    for (let y = 0; y < h; y++) {
      tmp[y * w + x] = s / k;
      s += a[Math.min(h - 1, y + r + 1) * w + x]! - a[Math.max(0, y - r) * w + x]!;
    }
  }
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let j = -r; j <= r; j++) s += tmp[y * w + Math.min(w - 1, Math.max(0, j))]!;
    for (let x = 0; x < w; x++) {
      out[y * w + x] = s / k;
      s += tmp[y * w + Math.min(w - 1, x + r + 1)]! - tmp[y * w + Math.max(0, x - r)]!;
    }
  }
  return out;
}

export interface HighPass {
  /** Luminance, its blur (6 px box twice) and the difference. */
  L: Float64Array;
  blur: Float64Array;
  hp: Float64Array;
  /** The lit region 12 px inside its edge (detail.py's `inner`). */
  inner: Uint8Array;
  innerCount: number;
}

/** detail.py's decomposition of a 1280-px picture (the game's frames are 1280 wide: no resampling). */
export function highPass(p: Picture): HighPass {
  const { width: w, height: h } = p;
  const L = luminance(p);
  const blur = boxBlur(boxBlur(L, w, h, 6), w, h, 6);
  const hp = new Float64Array(L.length);
  for (let i = 0; i < L.length; i++) hp[i] = L[i]! - blur[i]!;
  const p99 = percentile(L, 99);
  const m = new Float64Array(L.length);
  for (let i = 0; i < L.length; i++) m[i] = blur[i]! > 0.05 * p99 ? 1 : 0;
  const mb = boxBlur(m, w, h, 12);
  const inner = new Uint8Array(L.length);
  let innerCount = 0;
  for (let i = 0; i < L.length; i++) {
    if (mb[i]! > 0.999) {
      inner[i] = 1;
      innerCount++;
    }
  }
  return { L, blur, hp, inner, innerCount };
}

/**
 * FINE CONTRAST (review 1, finding 1; detail.py): the RMS of luminance minus its 13-px box blur taken twice, over the
 * mean, in per cent, over the lit region 12 px inside its edge. null when under 1,000 pixels are lit.
 */
export function fineContrast(p: Picture): { percent: number; litShare: number } | null {
  const f = highPass(p);
  if (f.innerCount < 1000) return null;
  let s2 = 0;
  let sl = 0;
  for (let i = 0; i < f.L.length; i++) {
    if (!f.inner[i]) continue;
    s2 += f.hp[i]! ** 2;
    sl += f.L[i]!;
  }
  return { percent: (100 * Math.sqrt(s2 / f.innerCount)) / (sl / f.innerCount), litShare: f.innerCount / f.L.length };
}

/**
 * STREAKS AND TEXELS (round 3's measure for the ice giants, finding 1: "no streak and no texel visible"): a structure
 * drawn out along a line of the picture (a streak, or the edge of a magnified texel, which is a straight kink across
 * the frame) survives the mean of the high pass along that line, the tone curve's dither and isotropic detail do not.
 * The high pass here is luminance minus its 41-px box blur taken twice (Uranus' streaks are 20 to 50 px wide; the
 * 13-px high pass of the fine contrast misses them). The RMS over the columns of the column means of the high pass,
 * and the same over the rows, per cent of the mean luminance, inside the frame less 64 px at the sides and 36 px at the
 * top and bottom, which must be lit throughout: `percent` the larger, `anisotropy` the larger over the smaller (about
 * 1 for detail without a direction; review 1's Uranus 1.9 to 3.2 at radii 1.25 to 300 km, Neptune 0.84 to 1.19).
 */
export function streaks(p: Picture, r = 20): { percent: number; anisotropy: number; columns: number; rows: number } | null {
  const { width: w, height: h } = p;
  const L = luminance(p);
  const blur = boxBlur(boxBlur(L, w, h, r), w, h, r);
  const p99 = percentile(L, 99);
  const x0 = 64;
  const x1 = w - 64;
  const y0 = 36;
  const y1 = h - 36;
  let mean = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (!(blur[y * w + x]! > 0.05 * p99)) return null;
      mean += L[y * w + x]!;
    }
  }
  mean /= (x1 - x0) * (y1 - y0);
  let c2 = 0;
  for (let x = x0; x < x1; x++) {
    let s = 0;
    for (let y = y0; y < y1; y++) s += L[y * w + x]! - blur[y * w + x]!;
    c2 += (s / (y1 - y0)) ** 2;
  }
  let r2 = 0;
  for (let y = y0; y < y1; y++) {
    let s = 0;
    for (let x = x0; x < x1; x++) s += L[y * w + x]! - blur[y * w + x]!;
    r2 += (s / (x1 - x0)) ** 2;
  }
  const columns = (100 * Math.sqrt(c2 / (x1 - x0))) / mean;
  const rows = (100 * Math.sqrt(r2 / (y1 - y0))) / mean;
  return { percent: Math.max(columns, rows), anisotropy: Math.max(columns, rows) / Math.max(Math.min(columns, rows), 1e-9), columns, rows };
}

export interface Disc {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
}

/** The reviewer's disc of a picture (meridian.py): pixels over 40 in any channel; rows by percentile, width from the middle row. */
export function discOfMeridian(p: Picture): Disc {
  const { width: w, height: h, data } = p;
  const ys: number[] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (Math.max(data[(y * w + x) * 4]!, data[(y * w + x) * 4 + 1]!, data[(y * w + x) * 4 + 2]!) > 40) ys.push(y);
  const y0 = percentile(ys, 0.2);
  const y1 = percentile(ys, 99.8);
  const cy = (y0 + y1) / 2;
  const row = Math.floor(cy);
  let xmin = w;
  let xmax = -1;
  for (let x = 0; x < w; x++) {
    const o = (row * w + x) * 4;
    if (Math.max(data[o]!, data[o + 1]!, data[o + 2]!) > 40) {
      xmin = Math.min(xmin, x);
      xmax = Math.max(xmax, x);
    }
  }
  return { cx: (xmin + xmax) / 2, cy, rx: (xmax - xmin) / 2, ry: (y1 - y0) / 2 };
}

/** The reviewer's disc for a near-full disc (discprofile.py): the box of the pixels over 40 by percentile. */
export function discOfProfile(p: Picture): Disc {
  const { width: w, height: h, data } = p;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (Math.max(data[o]!, data[o + 1]!, data[o + 2]!) > 40) {
        xs.push(x);
        ys.push(y);
      }
    }
  }
  const x0 = percentile(xs, 0.2);
  const x1 = percentile(xs, 99.8);
  const y0 = percentile(ys, 0.2);
  const y1 = percentile(ys, 99.8);
  return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, rx: (x1 - x0) / 2, ry: (y1 - y0) / 2 };
}

export interface MeridianScan {
  disc: Disc;
  /** Linear RGB of the brightest and the darkest row (by luminance), each the mean over |x - cx| < 0.25 rx, smoothed over 2 % of ry. */
  brightest: [number, number, number];
  darkest: [number, number, number];
  /** darkest / brightest per channel and in luminance. */
  ratio: [number, number, number];
  luminanceRatio: number;
  /** The largest blue over red of any (smoothed) row. */
  maxRowBlueOverRed: number;
  rows: [number, number, number][];
}

/**
 * THE CENTRAL MERIDIAN (review 1, findings 3 and 9; meridian.py): rows of linear RGB over |x - cx| < 0.25 rx between
 * cy - 0.6 ry and cy + 0.6 ry (or the rows `fromTo` of the disc, in units of ry about cy), smoothed by a running mean of
 * max(1, int(0.02 ry)) rows; the darkest over the brightest by luminance.
 */
export function meridian(p: Picture, disc: Disc = discOfMeridian(p), fromTo: [number, number] = [-0.6, 0.6]): MeridianScan {
  const { width: w } = p;
  const xa = Math.floor(disc.cx - 0.25 * disc.rx);
  const xb = Math.floor(disc.cx + 0.25 * disc.rx);
  const rows: [number, number, number][] = [];
  for (let y = Math.floor(disc.cy + fromTo[0] * disc.ry); y < Math.floor(disc.cy + fromTo[1] * disc.ry); y++) {
    const s = [0, 0, 0];
    for (let x = xa; x < xb; x++) for (let c = 0; c < 3; c++) s[c]! += LIN[p.data[(y * w + x) * 4 + c]!]!;
    rows.push([s[0]! / (xb - xa), s[1]! / (xb - xa), s[2]! / (xb - xa)]);
  }
  const k = Math.max(1, Math.floor(0.02 * disc.ry));
  const sm: [number, number, number][] = [];
  for (let i = 0; i + k <= rows.length; i++) {
    const s = [0, 0, 0];
    for (let j = i; j < i + k; j++) for (let c = 0; c < 3; c++) s[c]! += rows[j]![c]!;
    sm.push([s[0]! / k, s[1]! / k, s[2]! / k]);
  }
  const lum = sm.map((v) => LUMA[0] * v[0] + LUMA[1] * v[1] + LUMA[2] * v[2]);
  let hi = 0;
  let lo = 0;
  for (let i = 1; i < lum.length; i++) {
    if (lum[i]! > lum[hi]!) hi = i;
    if (lum[i]! < lum[lo]!) lo = i;
  }
  const b = sm[hi]!;
  const d = sm[lo]!;
  return {
    disc,
    brightest: b,
    darkest: d,
    ratio: [d[0] / b[0], d[1] / b[1], d[2] / b[2]],
    luminanceRatio: lum[lo]! / lum[hi]!,
    maxRowBlueOverRed: Math.max(...sm.map((v) => v[2] / Math.max(v[0], 1e-9))),
    rows: sm,
  };
}

export interface ProfileRing {
  mu: [number, number];
  srgb: [number, number, number];
  /** Linear mean relative to the centre's, per channel. */
  relative: [number, number, number];
  rOverG: number;
  bOverG: number;
}

/** THE DISC'S RADIAL PROFILE (review 1, findings 4 and 7; discprofile.py): the centre (rho < 0.12) and rings of mu. */
export function discProfile(p: Picture, disc: Disc = discOfProfile(p), rings: [number, number][] = [[0.9, 1.0], [0.7, 0.8], [0.5, 0.6], [0.3, 0.4], [0.15, 0.25]]): { disc: Disc; centreSrgb: [number, number, number]; centre: [number, number, number]; rOverG: number; bOverG: number; rings: ProfileRing[] } {
  const { width: w, height: h, data } = p;
  const acc = (lo: number, hi: number): { lin: [number, number, number]; srgb: [number, number, number] } => {
    const s = [0, 0, 0];
    const e = [0, 0, 0];
    let n = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const rho = Math.hypot((x - disc.cx) / disc.rx, (y - disc.cy) / disc.ry);
        if (rho < lo || rho >= hi) continue;
        const o = (y * w + x) * 4;
        for (let c = 0; c < 3; c++) {
          s[c]! += LIN[data[o + c]!]!;
          e[c]! += data[o + c]!;
        }
        n++;
      }
    }
    return { lin: [s[0]! / n, s[1]! / n, s[2]! / n], srgb: [Math.round(e[0]! / n), Math.round(e[1]! / n), Math.round(e[2]! / n)] };
  };
  const c = acc(-1, 0.12);
  const out: ProfileRing[] = rings.map(([m0, m1]) => {
    const v = acc(Math.sqrt(1 - m1 * m1), Math.sqrt(1 - m0 * m0));
    return { mu: [m0, m1], srgb: v.srgb, relative: [v.lin[0] / c.lin[0], v.lin[1] / c.lin[1], v.lin[2] / c.lin[2]], rOverG: v.lin[0] / v.lin[1], bOverG: v.lin[2] / v.lin[1] };
  });
  return { disc, centreSrgb: c.srgb, centre: c.lin, rOverG: c.lin[0] / c.lin[1], bOverG: c.lin[2] / c.lin[1], rings: out };
}

/**
 * THE LIMB ALONG THE EQUATOR (the lead's line for Jupiter): linear RGB along the rows within
 * `band` x ry of the disc's centre row, binned by mu (= sqrt(1 - rho^2) of the pixel's place on the row), relative to
 * the centre (mu > 0.95); both sides of the centre together.
 */
export function equatorProfile(p: Picture, disc: Disc, mus: number[] = [0.8, 0.6, 0.4], halfBin = 0.05, band = 0.03): { mu: number; relative: [number, number, number]; luminance: number }[] {
  const { width: w, data } = p;
  const sums = new Map<number, { s: number[]; n: number }>();
  const centre = { s: [0, 0, 0], n: 0 };
  for (let y = Math.round(disc.cy - band * disc.ry); y <= Math.round(disc.cy + band * disc.ry); y++) {
    for (let x = Math.floor(disc.cx - disc.rx); x <= Math.ceil(disc.cx + disc.rx); x++) {
      const rho = Math.abs((x - disc.cx) / disc.rx);
      if (rho >= 1) continue;
      const mu = Math.sqrt(1 - rho * rho);
      const o = (y * w + x) * 4;
      const v = [LIN[data[o]!]!, LIN[data[o + 1]!]!, LIN[data[o + 2]!]!];
      if (mu > 0.95) {
        for (let c = 0; c < 3; c++) centre.s[c]! += v[c]!;
        centre.n++;
      }
      for (const m of mus) {
        if (Math.abs(mu - m) > halfBin) continue;
        const e = sums.get(m) ?? { s: [0, 0, 0], n: 0 };
        for (let c = 0; c < 3; c++) e.s[c]! += v[c]!;
        e.n++;
        sums.set(m, e);
      }
    }
  }
  const cm = centre.s.map((v) => v / centre.n);
  const cy = LUMA[0] * cm[0]! + LUMA[1] * cm[1]! + LUMA[2] * cm[2]!;
  return mus.map((m) => {
    const e = sums.get(m)!;
    const v = e.s.map((x) => x / e.n);
    return { mu: m, relative: [v[0]! / cm[0]!, v[1]! / cm[1]!, v[2]! / cm[2]!], luminance: (LUMA[0] * v[0]! + LUMA[1] * v[1]! + LUMA[2] * v[2]!) / cy };
  });
}

/** Mean colour of a box (fractions of the picture; boxcolour.py): sRGB mean and the linear mean. */
export function boxColour(p: Picture, f: [number, number, number, number]): { srgb: [number, number, number]; linear: [number, number, number]; rOverG: number } {
  const { width: w, height: h, data } = p;
  const s = [0, 0, 0];
  const e = [0, 0, 0];
  let n = 0;
  for (let y = Math.floor(f[1] * h); y < Math.floor(f[3] * h); y++) {
    for (let x = Math.floor(f[0] * w); x < Math.floor(f[2] * w); x++) {
      const o = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        s[c]! += data[o + c]!;
        e[c]! += LIN[data[o + c]!]!;
      }
      n++;
    }
  }
  const lin: [number, number, number] = [e[0]! / n, e[1]! / n, e[2]! / n];
  return { srgb: [Math.round(s[0]! / n), Math.round(s[1]! / n), Math.round(s[2]! / n)], linear: lin, rOverG: lin[0] / lin[1] };
}

/**
 * STAINS (review 1, finding 7): the largest R/G (linear) of a 16 x 16 block wholly inside the disc (rho < 0.9) over
 * the disc's mean R/G there.
 */
export function blockRedOverGreen(p: Picture, disc: Disc, block = 16): { worst: number; at: [number, number]; discRG: number } {
  const { width: w, data } = p;
  let sr = 0;
  let sg = 0;
  const blocks: { x: number; y: number; rg: number }[] = [];
  for (let by = Math.floor(disc.cy - disc.ry); by + block <= disc.cy + disc.ry; by += block) {
    for (let bx = Math.floor(disc.cx - disc.rx); bx + block <= disc.cx + disc.rx; bx += block) {
      let inside = true;
      for (const [x, y] of [[bx, by], [bx + block, by], [bx, by + block], [bx + block, by + block]] as const) if (Math.hypot((x - disc.cx) / disc.rx, (y - disc.cy) / disc.ry) >= 0.9) inside = false;
      if (!inside) continue;
      let r = 0;
      let g = 0;
      for (let y = by; y < by + block; y++) {
        for (let x = bx; x < bx + block; x++) {
          r += LIN[data[(y * w + x) * 4]!]!;
          g += LIN[data[(y * w + x) * 4 + 1]!]!;
        }
      }
      sr += r;
      sg += g;
      blocks.push({ x: bx, y: by, rg: r / g });
    }
  }
  const discRG = sr / sg;
  let best = blocks[0]!;
  for (const b of blocks) if (b.rg > best.rg) best = b;
  return { worst: best.rg / discRG, at: [best.x, best.y], discRG };
}

/**
 * PALE-CYAN STRIPES (review 1, finding 3: "no row of the disc whose blue exceeds its red by more than 5 % in the
 * picture (the pale-cyan stripes are 190, 225, 230 of 255 today)"): the 16 x 16 blocks of the picture that are lit
 * throughout (every pixel's brightest channel over 0.05 linear); the largest linear B/R of a block and the share over
 * 1.05. (Rows averaged across the disc do not see the stripes: on round 2's full disc the largest row's B/R is 1.00 and
 * the largest block's 1.05; at 1.5 radii the stripes fill the frame and a block reaches 1.17.)
 */
export function blockBlueOverRed(p: Picture, block = 16): { worst: number; shareOver: number; blocks: number } {
  const { width: w, height: h, data } = p;
  let worst = 0;
  let over = 0;
  let n = 0;
  for (let by = 0; by + block <= h; by += block) {
    for (let bx = 0; bx + block <= w; bx += block) {
      let r = 0;
      let b = 0;
      let lit = true;
      for (let y = by; y < by + block && lit; y++) {
        for (let x = bx; x < bx + block; x++) {
          const o = (y * w + x) * 4;
          if (Math.max(LIN[data[o]!]!, LIN[data[o + 1]!]!, LIN[data[o + 2]!]!) <= 0.05) {
            lit = false;
            break;
          }
          r += LIN[data[o]!]!;
          b += LIN[data[o + 2]!]!;
        }
      }
      if (!lit) continue;
      n++;
      worst = Math.max(worst, b / r);
      if (b / r > 1.05) over++;
    }
  }
  return { worst, shareOver: n ? over / n : 0, blocks: n };
}

/**
 * RULED LINES (review 1, finding 7: "no row-to-row step over 2 levels of 255 sustained along more than 50 px"): a step
 * between rows y and y + 1 is the red difference (8-bit) less the median of the differences of the three rows above and
 * the three below (a smooth gradient is not a step); the longest run of columns, inside the disc (rho < 0.9), where it
 * exceeds 2 levels.
 */
export function ruledLines(p: Picture, disc: Disc, levels = 2): { longestRunPx: number; row: number } {
  const { width: w, data } = p;
  const R = (x: number, y: number): number => data[(y * w + x) * 4]!;
  let longest = 0;
  let where = -1;
  for (let y = Math.ceil(disc.cy - 0.9 * disc.ry) + 3; y < Math.floor(disc.cy + 0.9 * disc.ry) - 4; y++) {
    let run = 0;
    for (let x = Math.ceil(disc.cx - disc.rx); x < Math.floor(disc.cx + disc.rx); x++) {
      if (Math.hypot((x - disc.cx) / disc.rx, (y - disc.cy) / disc.ry) >= 0.9) {
        run = 0;
        continue;
      }
      const d = R(x, y + 1) - R(x, y);
      const around = [-3, -2, -1, 1, 2, 3].map((k) => R(x, y + k + 1) - R(x, y + k)).sort((a, b) => a - b);
      const med = (around[2]! + around[3]!) / 2;
      if (Math.abs(d - med) > levels) {
        run++;
        if (run > longest) {
          longest = run;
          where = y;
        }
      } else run = 0;
    }
  }
  return { longestRunPx: longest, row: where };
}

/**
 * WHITE CLOUDS (review 1, finding 7: "clouds, where there are any, are white"): 16 x 16 blocks inside the disc whose
 * luminance is over 1.08 times their 64-px surroundings; for each the spread of its linear R, G, B (max / min - 1).
 */
export function cloudWhiteness(p: Picture, disc: Disc, block = 16): { clouds: number; worstSpread: number } {
  const { width: w, height: h, data } = p;
  const L = luminance(p);
  const around = boxBlur(boxBlur(L, w, h, 32), w, h, 32);
  let clouds = 0;
  let worst = 0;
  for (let by = Math.floor(disc.cy - disc.ry); by + block <= disc.cy + disc.ry; by += block) {
    for (let bx = Math.floor(disc.cx - disc.rx); bx + block <= disc.cx + disc.rx; bx += block) {
      if (Math.hypot((bx + block / 2 - disc.cx) / disc.rx, (by + block / 2 - disc.cy) / disc.ry) >= 0.8) continue;
      const s = [0, 0, 0];
      let l = 0;
      let a = 0;
      for (let y = by; y < by + block; y++) {
        for (let x = bx; x < bx + block; x++) {
          for (let c = 0; c < 3; c++) s[c]! += LIN[data[(y * w + x) * 4 + c]!]!;
          l += L[y * w + x]!;
          a += around[y * w + x]!;
        }
      }
      if (l <= 1.08 * a) continue;
      clouds++;
      worst = Math.max(worst, Math.max(s[0]!, s[1]!, s[2]!) / Math.max(Math.min(s[0]!, s[1]!, s[2]!), 1e-9) - 1);
    }
  }
  return { clouds, worstSpread: worst };
}

/**
 * Round 5, ruling E: NEPTUNE's TWO LINES RESTATED. The 16 x 16 blocks wholly inside the disc
 * (rho < 0.9); a block is CLOUD where its luminance is at least `cloud` (1.25) times the median of its latitude's (its
 * block row's) blocks. The stain line holds every other block: its R/G (linear) over the disc's (all its blocks). The
 * clouds' colour spread (max / min of linear R, G, B, less 1): every cloud block's, reported (the lead sets the line
 * from the picture). `overlay`: the picture with the masks over it - cloud blocks framed white, the other blocks framed
 * by their stain ratio (green under 1.1, yellow to 1.25, red over), the reddest held block filled red.
 */
export function cloudAndStainMasks(p: Picture, disc: Disc, cloud = 1.25, block = 16): { stains: { worst: number; at: [number, number]; blocks: number }; clouds: { count: number; worstSpread: number; medianSpread: number; p90Spread: number }; discRG: number; overlay: Picture } {
  const { width: w, data } = p;
  type B = { x: number; y: number; l: number; rg: number; spread: number };
  const rows = new Map<number, B[]>();
  let sr = 0;
  let sg = 0;
  for (let by = Math.floor(disc.cy - disc.ry); by + block <= disc.cy + disc.ry; by += block) {
    for (let bx = Math.floor(disc.cx - disc.rx); bx + block <= disc.cx + disc.rx; bx += block) {
      let inside = true;
      for (const [x, y] of [[bx, by], [bx + block, by], [bx, by + block], [bx + block, by + block]] as const) if (Math.hypot((x - disc.cx) / disc.rx, (y - disc.cy) / disc.ry) >= 0.9) inside = false;
      if (!inside) continue;
      const s = [0, 0, 0];
      for (let y = by; y < by + block; y++) for (let x = bx; x < bx + block; x++) for (let c = 0; c < 3; c++) s[c]! += LIN[data[(y * w + x) * 4 + c]!]!;
      sr += s[0]!;
      sg += s[1]!;
      const b: B = { x: bx, y: by, l: LUMA[0] * s[0]! + LUMA[1] * s[1]! + LUMA[2] * s[2]!, rg: s[0]! / s[1]!, spread: Math.max(s[0]!, s[1]!, s[2]!) / Math.max(Math.min(s[0]!, s[1]!, s[2]!), 1e-9) - 1 };
      if (!rows.has(by)) rows.set(by, []);
      rows.get(by)!.push(b);
    }
  }
  const discRG = sr / sg;
  const out = new Uint8Array(data);
  const frame = (b: B, rgb: [number, number, number], fill = false): void => {
    for (let y = b.y; y < b.y + block; y++) {
      for (let x = b.x; x < b.x + block; x++) {
        if (!fill && y !== b.y && y !== b.y + block - 1 && x !== b.x && x !== b.x + block - 1) continue;
        const o = (y * w + x) * 4;
        out[o] = rgb[0];
        out[o + 1] = rgb[1];
        out[o + 2] = rgb[2];
      }
    }
  };
  let worst: B | null = null;
  let held = 0;
  const spreads: number[] = [];
  for (const list of rows.values()) {
    const ls = list.map((b) => b.l).sort((a, b) => a - b);
    const median = ls.length % 2 ? ls[ls.length >> 1]! : (ls[ls.length / 2 - 1]! + ls[ls.length / 2]!) / 2;
    for (const b of list) {
      if (b.l >= cloud * median) {
        spreads.push(b.spread);
        frame(b, [255, 255, 255]);
      } else {
        held++;
        const r = b.rg / discRG;
        frame(b, r > 1.25 ? [255, 40, 40] : r > 1.1 ? [255, 220, 0] : [60, 200, 60]);
        if (!worst || b.rg > worst.rg) worst = b;
      }
    }
  }
  if (worst) frame(worst, [255, 0, 0], true);
  spreads.sort((a, b) => a - b);
  const q = (f: number): number => (spreads.length ? spreads[Math.min(spreads.length - 1, Math.floor(f * spreads.length))]! : 0);
  return {
    stains: { worst: worst ? worst.rg / discRG : 0, at: worst ? [worst.x, worst.y] : [0, 0], blocks: held },
    clouds: { count: spreads.length, worstSpread: spreads.length ? spreads[spreads.length - 1]! : 0, medianSpread: q(0.5), p90Spread: q(0.9) },
    discRG,
    overlay: { width: p.width, height: p.height, data: out },
  };
}

/** A picture as PNG bytes. */
export function encodePng(p: Picture): Buffer {
  const png = new PNG({ width: p.width, height: p.height });
  png.data = Buffer.from(p.data);
  return PNG.sync.write(png);
}

/**
 * THE CRESCENT'S BELTS (review 1, finding 12): along the crescent's ridge (each row's five brightest pixels, the
 * rows within 0.7 ry of the centre), the luminance over its smooth trend (a quadratic in the row); min / max of that.
 */
export function crescentRidge(p: Picture, disc: Disc): { minOverMax: number; rows: number } {
  const { width: w } = p;
  const L = luminance(p);
  const ys: number[] = [];
  const v: number[] = [];
  for (let y = Math.ceil(disc.cy - 0.7 * disc.ry); y <= Math.floor(disc.cy + 0.7 * disc.ry); y++) {
    const row = Array.from(L.subarray(y * w, (y + 1) * w)).sort((a, b) => b - a);
    ys.push(y - disc.cy);
    v.push((row[0]! + row[1]! + row[2]! + row[3]! + row[4]!) / 5);
  }
  // Least squares of v = a + b y + c y^2.
  const S = [0, 0, 0, 0, 0];
  const T = [0, 0, 0];
  for (let i = 0; i < ys.length; i++) {
    let p0 = 1;
    for (let k = 0; k < 5; k++) {
      S[k]! += p0;
      if (k < 3) T[k]! += p0 * v[i]!;
      p0 *= ys[i]!;
    }
  }
  const M = [
    [S[0]!, S[1]!, S[2]!],
    [S[1]!, S[2]!, S[3]!],
    [S[2]!, S[3]!, S[4]!],
  ];
  const det = (m: number[][]): number => m[0]![0]! * (m[1]![1]! * m[2]![2]! - m[1]![2]! * m[2]![1]!) - m[0]![1]! * (m[1]![0]! * m[2]![2]! - m[1]![2]! * m[2]![0]!) + m[0]![2]! * (m[1]![0]! * m[2]![1]! - m[1]![1]! * m[2]![0]!);
  const D = det(M);
  const coef = [0, 1, 2].map((j) => det(M.map((row, i) => row.map((x, k) => (k === j ? T[i]! : x)))) / D);
  const r = v.map((x, i) => x / (coef[0]! + coef[1]! * ys[i]! + coef[2]! * ys[i]! ** 2));
  return { minOverMax: Math.min(...r) / Math.max(...r), rows: r.length };
}

/** OKLab (Ottosson 2020) of a linear sRGB colour: L, a, b, the hue angle (deg, atan2(b, a)) and the chroma. */
export function oklab(c: readonly [number, number, number] | readonly number[]): { L: number; a: number; b: number; hueDeg: number; chroma: number } {
  const [r, g, b] = [c[0]!, c[1]!, c[2]!];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { L, a: A, b: B, hueDeg: (Math.atan2(B, A) * 180) / Math.PI, chroma: Math.hypot(A, B) };
}

/** The smallest difference of two hue angles (deg). */
export const hueDifference = (a: number, b: number): number => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

/**
 * NO COLOUR OF ITS OWN (round 4, the lead's ruling 2 point 1: "a pixel shows the colour the map holds at a displaced
 * latitude and longitude. No grey, no tint that the map does not have near that latitude"): picture B (the deck with its
 * detail) against picture A (the map alone, `detail=0`, from three times the altitude, so that it holds the map's
 * colours over the neighbourhood the displacement draws from). Every 8 x 8 block of B (its mean linear colour, OKLab)
 * is compared with every pixel of A on a 2-px lattice; a block is OWN COLOUR when no sample of A lies within `tolerance`
 * (OKLab distance). Both pictures exposed by the meter over a deck that fills them; the frame's edges (64 px) are left
 * out. The share of own-colour blocks and the 99th percentile of the blocks' distance.
 */
export function ownColour(b: Picture, a: Picture, tolerance = 0.02): { share: number; p99Distance: number; blocks: number } {
  const lab = (r: number, g: number, bb: number): [number, number, number] => {
    const o = oklab([r, g, bb]);
    return [o.L, o.a, o.b];
  };
  const ref: [number, number, number][] = [];
  for (let y = 64; y < a.height - 64; y += 2) {
    for (let x = 64; x < a.width - 64; x += 2) {
      const o = (y * a.width + x) * 4;
      ref.push(lab(LIN[a.data[o]!]!, LIN[a.data[o + 1]!]!, LIN[a.data[o + 2]!]!));
    }
  }
  // A coarse grid over OKLab for the nearest-colour search (cells of the tolerance).
  const cell = tolerance;
  const grid = new Map<string, [number, number, number][]>();
  const key = (p: readonly number[]): string => `${Math.floor(p[0]! / cell)},${Math.floor(p[1]! / cell)},${Math.floor(p[2]! / cell)}`;
  for (const p of ref) {
    const k = key(p);
    const list = grid.get(k);
    if (list) list.push(p);
    else grid.set(k, [p]);
  }
  const nearest = (p: [number, number, number]): number => {
    let best = Infinity;
    const i0 = Math.floor(p[0] / cell);
    const j0 = Math.floor(p[1] / cell);
    const k0 = Math.floor(p[2] / cell);
    for (let r = 1; r <= 8 && best > (r - 1) * cell; r++) {
      for (let i = i0 - r; i <= i0 + r; i++) for (let j = j0 - r; j <= j0 + r; j++) for (let k = k0 - r; k <= k0 + r; k++) {
        if (Math.max(Math.abs(i - i0), Math.abs(j - j0), Math.abs(k - k0)) !== r && r > 1) continue;
        for (const q of grid.get(`${i},${j},${k}`) ?? []) best = Math.min(best, Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]));
      }
    }
    // (Searched out to eight cells: a block farther than that from every colour of A counts as nine.)
    return Math.min(best, 9 * cell);
  };
  const d: number[] = [];
  for (let by = 64; by + 8 <= b.height - 64; by += 8) {
    for (let bx = 64; bx + 8 <= b.width - 64; bx += 8) {
      const s = [0, 0, 0];
      for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) for (let c = 0; c < 3; c++) s[c]! += LIN[b.data[(y * b.width + x) * 4 + c]!]!;
      d.push(nearest(lab(s[0]! / 64, s[1]! / 64, s[2]! / 64)));
    }
  }
  return { share: d.filter((v) => v > tolerance).length / d.length, p99Distance: percentile(d, 99), blocks: d.length };
}

/** Bilinear sample of a single-channel image (edge clamped). */
function sample(a: Float64Array, w: number, h: number, x: number, y: number): number {
  const xc = Math.min(w - 1.001, Math.max(0, x));
  const yc = Math.min(h - 1.001, Math.max(0, y));
  const x0 = Math.floor(xc);
  const y0 = Math.floor(yc);
  const fx = xc - x0;
  const fy = yc - y0;
  const i = y0 * w + x0;
  return (a[i]! * (1 - fx) + a[i + 1]! * fx) * (1 - fy) + (a[i + w]! * (1 - fx) + a[i + w + 1]! * fx) * fy;
}

/**
 * THE SAME DETAIL FRAME TO FRAME (round 3's measure of pops, swimming and boil; request planet-render-1, item 1): the
 * high pass of picture B against that of picture A carried by the map that takes A's pixels to B's - a zoom by `scale`
 * about the picture's centre (an approach along the nadir) and a shift - over the box `box` (fractions of B). The
 * shift is searched (integer, then a parabola) when `search` > 0. Residual = RMS(hpB - hpA moved) / RMS(hpB): about
 * 0 for detail fixed to the deck, about 1.4 for two independent patterns of one contrast (boil), between for detail
 * that drifts or appears at a threshold.
 */
export function registeredResidual(a: Picture, b: Picture, opts: { scale?: number; search?: number; box?: [number, number, number, number] } = {}): { residual: number; shift: [number, number]; rmsB: number } {
  const { width: w, height: h } = b;
  const ha = highPass(a).hp;
  const hb = highPass(b).hp;
  const box = opts.box ?? [0.25, 0.25, 0.75, 0.75];
  const s = opts.scale ?? 1;
  const x0 = Math.round(box[0] * w);
  const x1 = Math.round(box[2] * w);
  const y0 = Math.round(box[1] * h);
  const y1 = Math.round(box[3] * h);
  const cx = w / 2;
  const cy = h / 2;
  const err = (dx: number, dy: number, step = 2): number => {
    let e = 0;
    let n = 0;
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        // B's pixel (x, y) shows what A showed at (cx + (x - cx) / s - dx, ...).
        const va = sample(ha, w, h, cx + (x - cx) / s - dx, cy + (y - cy) / s - dy);
        e += (hb[y * w + x]! - va) ** 2;
        n++;
      }
    }
    return e / n;
  };
  let bx = 0;
  let by = 0;
  const R = opts.search ?? 0;
  if (R > 0) {
    let best = Infinity;
    for (let dy = -R; dy <= R; dy += 2) {
      for (let dx = -R; dx <= R; dx += 2) {
        const e = err(dx, dy, 4);
        if (e < best) {
          best = e;
          bx = dx;
          by = dy;
        }
      }
    }
    for (const [dx, dy] of [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]] as const) {
      const e = err(bx + dx, by + dy, 2);
      if (e < best) {
        best = e;
        bx += dx;
        by += dy;
      }
    }
    // Sub-pixel by a parabola along each axis.
    const ex = [err(bx - 1, by), err(bx, by), err(bx + 1, by)];
    const ey = [err(bx, by - 1), err(bx, by), err(bx, by + 1)];
    const px = ex[0]! - 2 * ex[1]! + ex[2]! > 0 ? (0.5 * (ex[0]! - ex[2]!)) / (ex[0]! - 2 * ex[1]! + ex[2]!) : 0;
    const py = ey[0]! - 2 * ey[1]! + ey[2]! > 0 ? (0.5 * (ey[0]! - ey[2]!)) / (ey[0]! - 2 * ey[1]! + ey[2]!) : 0;
    bx += Math.max(-0.5, Math.min(0.5, px));
    by += Math.max(-0.5, Math.min(0.5, py));
  }
  let sb = 0;
  let n = 0;
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      sb += hb[y * w + x]! ** 2;
      n++;
    }
  }
  const rmsB = Math.sqrt(sb / n);
  return { residual: Math.sqrt(err(bx, by)) / Math.max(rmsB, 1e-12), shift: [bx, by], rmsB };
}

export interface EdgeRow {
  /** The edge's mean row in the box (px of the picture) and its strength (the column mean of |dL/dy| there, linear luminance per px). */
  row: number;
  strength: number;
  /** RMS (px) of the edge's row about a quadratic in x (its parallel's projection): on the map alone and on the picture. */
  map: number;
  picture: number;
  /** RMS (px) of the picture's edge row minus the map's, column by column. */
  added: number;
  columns: number;
}

/**
 * Round 5, ruling A (request planet-render-3): A BELT's EDGE AGAINST ITS PARALLEL. `ref` is the same view with the map
 * alone (the lab's detail=0). In the box (fractions of the picture) the edges are the `k` strongest peaks of ref's
 * column-mean signed vertical gradient (at least 2 `win` px apart); for each edge and each column, the row where the
 * signed gradient (dL/dy over two rows, smoothed over three columns) is largest within +-`win` px of the edge's mean row,
 * refined by a parabola - in ref and in the picture. The deviation from the parallel is the RMS of those rows about
 * their least-squares quadratic in x.
 */
export function edgeDeviation(p: Picture, ref: Picture, box: [number, number, number, number], k = 4, win = 6): EdgeRow[] {
  const w = p.width;
  const h = p.height;
  const x0 = Math.round(box[0] * w);
  const x1 = Math.round(box[2] * w);
  const y0 = Math.max(win + 2, Math.round(box[1] * h));
  const y1 = Math.min(h - win - 3, Math.round(box[3] * h));
  const grad = (pic: Picture): Float64Array => {
    const L = luminance(pic);
    const g = new Float64Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        let s = 0;
        for (let dx = -1; dx <= 1; dx++) s += L[(y + 1) * w + x + dx]! - L[(y - 1) * w + x + dx]!;
        g[y * w + x] = s / 6;
      }
    }
    return g;
  };
  const gm = grad(ref);
  const gp = grad(p);
  const profile: number[] = [];
  for (let y = y0; y < y1; y++) {
    let s = 0;
    for (let x = x0; x < x1; x++) s += gm[y * w + x]!;
    profile.push(s / (x1 - x0));
  }
  const peaks: { row: number; strength: number; sign: number }[] = [];
  for (let i = 1; i + 1 < profile.length; i++) {
    const a = Math.abs(profile[i]!);
    if (a > Math.abs(profile[i - 1]!) && a >= Math.abs(profile[i + 1]!)) peaks.push({ row: y0 + i, strength: a, sign: Math.sign(profile[i]!) });
  }
  peaks.sort((a, b) => b.strength - a.strength);
  const chosen: typeof peaks = [];
  for (const pk of peaks) if (chosen.length < k && chosen.every((c) => Math.abs(c.row - pk.row) >= 2 * win)) chosen.push(pk);
  const rowsOf = (g: Float64Array, e: { row: number; sign: number }): number[] => {
    const out: number[] = [];
    for (let x = x0; x < x1; x++) {
      let best = e.row;
      let bv = -Infinity;
      for (let y = e.row - win; y <= e.row + win; y++) {
        const v = e.sign * g[y * w + x]!;
        if (v > bv) {
          bv = v;
          best = y;
        }
      }
      const a = e.sign * g[(best - 1) * w + x]!;
      const c = e.sign * g[(best + 1) * w + x]!;
      const den = a - 2 * bv + c;
      out.push(best + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0));
    }
    return out;
  };
  const aboutQuadratic = (rows: number[]): number => {
    // Least squares of row = c0 + c1 t + c2 t^2, t = (x - centre) / half-width.
    const n = rows.length;
    const ts = rows.map((_, i) => (i - (n - 1) / 2) / ((n - 1) / 2));
    const S = [0, 0, 0, 0, 0].map((_, p2) => ts.reduce((s, t) => s + t ** p2, 0));
    const B = [0, 1, 2].map((p2) => rows.reduce((s, r, i) => s + r * ts[i]! ** p2, 0));
    const M = [
      [S[0]!, S[1]!, S[2]!],
      [S[1]!, S[2]!, S[3]!],
      [S[2]!, S[3]!, S[4]!],
    ];
    const det = (m: number[][]): number => m[0]![0]! * (m[1]![1]! * m[2]![2]! - m[1]![2]! * m[2]![1]!) - m[0]![1]! * (m[1]![0]! * m[2]![2]! - m[1]![2]! * m[2]![0]!) + m[0]![2]! * (m[1]![0]! * m[2]![1]! - m[1]![1]! * m[2]![0]!);
    const D = det(M);
    const c = [0, 1, 2].map((j) => det(M.map((r, i) => r.map((v, jj) => (jj === j ? B[i]! : v)))) / D);
    return Math.sqrt(rows.reduce((s, r, i) => s + (r - (c[0]! + c[1]! * ts[i]! + c[2]! * ts[i]! ** 2)) ** 2, 0) / n);
  };
  return chosen
    .sort((a, b) => a.row - b.row)
    .map((e) => {
      const rm = rowsOf(gm, e);
      const rp = rowsOf(gp, e);
      const diff = rp.map((r, i) => r - rm[i]!);
      const md = diff.reduce((s, v) => s + v, 0) / diff.length;
      return { row: e.row, strength: e.strength, map: aboutQuadratic(rm), picture: aboutQuadratic(rp), added: Math.sqrt(diff.reduce((s, v) => s + (v - md) ** 2, 0) / diff.length), columns: rm.length };
    });
}
