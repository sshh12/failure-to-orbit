/**
 * Pictures of meshes made on the processor: flat colours under one sun, with lines, dots and words over them. Good enough to see that a
 * thing is well proportioned and that nothing gapes, sticks out or is inside out; no picture of how it looks in the game.
 */
import type { PNG } from 'pngjs';
import type { Vec3Tuple as V } from '../../src/core/math/vec3';
import type { BuiltMesh, Xf } from '../../src/render/vehicle/geom/builder';
import { MeshBuilder } from '../../src/render/vehicle/geom/builder';
import { cross, dot, sub, unit } from '../../src/render/vehicle/kit/bodies';
import { PIECES } from '../../src/render/vehicle/kit/index';
import { materialDef, meanMaterialDef } from '../../src/render/vehicle/materials';

export interface Camera {
  eye: V;
  look: V;
  up: V;
  /** Degrees from the bottom of the picture to its top. */
  fov: number;
  /** Nothing nearer than this is drawn, m: what a ceiling is taken off with. */
  near?: number;
}

/** Samples a pixel each way. */
const FINE = 2;
/** The materials one sees through. */
const PANE = /^glass-(clear|tint)$/;
/** Light as a screen wants it, in 4096 steps. */
const SHOWN = Uint8Array.from({ length: 4096 }, (_, i) => Math.round(255 * (i / 4095) ** (1 / 2.2)));
/** What a pane lets through is what is behind it, with this much of its own colour. */
const GLAZE = 0.25;

export class View {
  private readonly w: number;
  private readonly h: number;
  private readonly depth: Float32Array;
  private readonly colour: Float32Array;
  private readonly ahead: V;
  private readonly right: V;
  private readonly up: V;
  private readonly sun: V;
  private readonly scale: number;
  private readonly eye: V;
  private readonly near: number;

  constructor(readonly width: number, readonly height: number, { eye, look, up, fov, near = 0.05 }: Camera) {
    const [w, h] = [(this.w = width * FINE), (this.h = height * FINE)];
    this.eye = eye;
    this.near = near;
    this.ahead = unit(sub(look, eye));
    this.right = unit(cross(this.ahead, up));
    this.up = cross(this.right, this.ahead);
    this.scale = h / 2 / Math.tan((fov * Math.PI) / 360);
    this.sun = unit([0, 1, 2].map((a) => 0.45 * this.right[a]! + 0.8 * this.up[a]! - 0.5 * this.ahead[a]!) as V);
    this.depth = new Float32Array(w * h).fill(Infinity);
    this.colour = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      const g = 0.62 - (0.3 * Math.floor(i / w)) / h;
      this.colour[i * 3] = g * 0.8;
      this.colour[i * 3 + 1] = g * 0.87;
      this.colour[i * 3 + 2] = g;
    }
  }

  /** How far away a globe is as large as `pixels` of a picture `height` high. */
  static fit(radius: number, pixels: number, height: number, fov: number): number {
    return (radius * height) / (pixels * Math.tan((fov * Math.PI) / 360));
  }

  /** `tint`: the share of it that is this colour instead of its own. Panes are drawn over what is there: last. */
  mesh(mesh: BuiltMesh, at: Xf, { tint, paint }: { tint?: V; paint?: (slot: string) => V } = {}): void {
    const { positions: P, normals: N, indices: I } = mesh;
    const n = P.length / 3;
    const seen = new Float32Array(n * 3);
    const light = new Float32Array(n);
    const back = new Float32Array(n);
    const { eye, right: r, up: u, ahead: f, sun } = this;
    for (let i = 0; i < n; i++) {
      const [px, py, pz, nx, ny, nz] = [P[i * 3]!, P[i * 3 + 1]!, P[i * 3 + 2]!, N[i * 3]!, N[i * 3 + 1]!, N[i * 3 + 2]!];
      const x = at[0]! * px + at[1]! * py + at[2]! * pz + at[3]! - eye[0];
      const y = at[4]! * px + at[5]! * py + at[6]! * pz + at[7]! - eye[1];
      const z = at[8]! * px + at[9]! * py + at[10]! * pz + at[11]! - eye[2];
      seen[i * 3] = x * r[0] + y * r[1] + z * r[2];
      seen[i * 3 + 1] = x * u[0] + y * u[1] + z * u[2];
      seen[i * 3 + 2] = x * f[0] + y * f[1] + z * f[2];
      const [mx, my, mz] = [at[0]! * nx + at[1]! * ny + at[2]! * nz, at[4]! * nx + at[5]! * ny + at[6]! * nz, at[8]! * nx + at[9]! * ny + at[10]! * nz];
      const [over, lit] = [mx * u[0] + my * u[1] + mz * u[2], mx * sun[0] + my * sun[1] + mz * sun[2]];
      light[i] = 0.35 + 0.2 * over + 0.85 * Math.max(0, lit);
      back[i] = 0.35 - 0.2 * over + 0.85 * Math.max(0, -lit);
    }
    for (const g of mesh.groups) {
      const id = mesh.materialIds[g.material]!;
      const def = materialDef(id);
      const own = id.startsWith('@') && paint ? paint(id.slice(1)) : def.emissive ?? (def.textures ? meanMaterialDef(id) : def).baseColor;
      const c = [0, 1, 2].map((a) => (tint ? 0.35 * own[a]! + 0.65 * tint[a]! : own[a]!)) as V;
      const glaze = PANE.test(id);
      for (let t = g.start; t < g.start + g.count; t += 3) this.clip(seen, light, back, I[t]!, I[t + 1]!, I[t + 2]!, c, glaze, def.doubleSided === true || glaze);
    }
  }

  private readonly corners = new Float64Array(16);

  /** What of a triangle is in front of the eye, as one or two. */
  private clip(seen: Float32Array, light: Float32Array, back: Float32Array, a: number, b: number, c: number, colour: V, glaze: boolean, both: boolean): void {
    const z = [seen[a * 3 + 2]!, seen[b * 3 + 2]!, seen[c * 3 + 2]!];
    if (z[0]! < this.near && z[1]! < this.near && z[2]! < this.near) return;
    const K = this.corners;
    let n = 0;
    const ids = [a, b, c];
    const { scale, w, h } = this;
    const put = (x: number, y: number, d: number, l: number): void => {
      K[n * 4] = w / 2 + (x * scale) / d;
      K[n * 4 + 1] = h / 2 - (y * scale) / d;
      K[n * 4 + 2] = 1 / d;
      K[n * 4 + 3] = l;
      n++;
    };
    // Which side is seen is asked in space: on the picture a corner behind the eye would turn it round.
    const [ax, ay, az] = [seen[a * 3]!, seen[a * 3 + 1]!, z[0]!];
    const [ex, ey, ez] = [seen[b * 3]! - ax, seen[b * 3 + 1]! - ay, z[1]! - az];
    const [fx, fy, fz] = [seen[c * 3]! - ax, seen[c * 3 + 1]! - ay, z[2]! - az];
    // Right, up and ahead are a left-handed set.
    const facing = (ey * fz - ez * fy) * ax + (ez * fx - ex * fz) * ay + (ex * fy - ey * fx) * az > 0;
    if (!facing && !both) return;
    const lit = facing ? light : back;
    for (let k = 0; k < 3; k++) {
      const [i, j] = [ids[k]!, ids[(k + 1) % 3]!];
      const [zi, zj] = [z[k]!, z[(k + 1) % 3]!];
      if (zi >= this.near) put(seen[i * 3]!, seen[i * 3 + 1]!, zi, lit[i]!);
      if (zi >= this.near !== zj >= this.near) {
        const s = (this.near - zi) / (zj - zi);
        put(seen[i * 3]! + s * (seen[j * 3]! - seen[i * 3]!), seen[i * 3 + 1]! + s * (seen[j * 3 + 1]! - seen[i * 3 + 1]!), this.near, lit[i]! + s * (lit[j]! - lit[i]!));
      }
    }
    for (let k = 1; k + 1 < n; k++) this.fill(0, k, k + 1, colour, glaze);
  }

  private fill(a: number, b: number, c: number, colour: V, glaze: boolean): void {
    const K = this.corners;
    const { w, h, depth, colour: out } = this;
    const [ax, ay, bx, by, cx, cy] = [K[a * 4]!, K[a * 4 + 1]!, K[b * 4]!, K[b * 4 + 1]!, K[c * 4]!, K[c * 4 + 1]!];
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (area === 0) return;
    const [x0, x1] = [Math.max(0, Math.floor(Math.min(ax, bx, cx))), Math.min(w - 1, Math.ceil(Math.max(ax, bx, cx)))];
    const [y0, y1] = [Math.max(0, Math.floor(Math.min(ay, by, cy))), Math.min(h - 1, Math.ceil(Math.max(ay, by, cy)))];
    const [ia, ib, ic] = [K[a * 4 + 2]!, K[b * 4 + 2]!, K[c * 4 + 2]!];
    const [la, lb, lc] = [K[a * 4 + 3]!, K[b * 4 + 3]!, K[c * 4 + 3]!];
    const [dp, dq] = [(by - cy) / area, (cy - ay) / area];
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5;
      let p = ((bx - x0 - 0.5) * (cy - py) - (by - py) * (cx - x0 - 0.5)) / area;
      let q = ((cx - x0 - 0.5) * (ay - py) - (cy - py) * (ax - x0 - 0.5)) / area;
      for (let x = x0, o = y * w + x0; x <= x1; x++, o++, p += dp, q += dq) {
        const s = 1 - p - q;
        if (p < 0 || q < 0 || s < 0) continue;
        const near = p * ia + q * ib + s * ic;
        const z = 1 / near;
        if (z >= depth[o]!) continue;
        const l = p * la + q * lb + s * lc;
        if (glaze) {
          for (let k = 0; k < 3; k++) out[o * 3 + k] = out[o * 3 + k]! * (1 - GLAZE) + GLAZE * (0.25 + 0.5 * l) * (0.4 + colour[k]!);
          continue;
        }
        depth[o] = z;
        out[o * 3] = colour[0] * l;
        out[o * 3 + 1] = colour[1] * l;
        out[o * 3 + 2] = colour[2] * l;
      }
    }
  }

  private onto(p: V): V {
    const d = sub(p, this.eye);
    return [dot(d, this.right), dot(d, this.up), dot(d, this.ahead)];
  }
  private blot(x: number, y: number, z: number, r: number, c: V): void {
    const { w, h, depth, colour } = this;
    for (let j = Math.max(0, Math.round(y - r)); j <= Math.min(h - 1, Math.round(y + r)); j++) {
      for (let i = Math.max(0, Math.round(x - r)); i <= Math.min(w - 1, Math.round(x + r)); i++) {
        const o = j * w + i;
        // Behind something it is still seen, faintly.
        const k = z * 0.995 - 0.01 <= depth[o]! ? 1 : 0.3;
        for (let a = 0; a < 3; a++) colour[o * 3 + a] = colour[o * 3 + a]! * (1 - k) + c[a]! * k;
      }
    }
  }

  line(from: V, to: V, colour: V, thick = 1): void {
    let [a, b] = [this.onto(from), this.onto(to)];
    if (a[2] < this.near && b[2] < this.near) return;
    if (a[2] > b[2]) [a, b] = [b, a];
    if (a[2] < this.near) {
      const s = (this.near - a[2]) / (b[2] - a[2]);
      a = [a[0] + s * (b[0] - a[0]), a[1] + s * (b[1] - a[1]), this.near];
    }
    const { w, h, scale } = this;
    let [t0, t1] = [0, 1];
    const [ax, ay, bx, by] = [w / 2 + (a[0] * scale) / a[2], h / 2 - (a[1] * scale) / a[2], w / 2 + (b[0] * scale) / b[2], h / 2 - (b[1] * scale) / b[2]];
    for (const [p, d, most] of [[ax, bx - ax, w], [ay, by - ay, h]] as const) {
      if (d === 0) {
        if (p < 0 || p > most) return;
        continue;
      }
      const [s, e] = [-p / d, (most - p) / d];
      t0 = Math.max(t0, Math.min(s, e));
      t1 = Math.min(t1, Math.max(s, e));
    }
    if (t0 > t1) return;
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay)) * (t1 - t0)));
    for (let i = 0; i <= n; i++) {
      const t = t0 + ((t1 - t0) * i) / n;
      this.blot(ax + t * (bx - ax), ay + t * (by - ay), 1 / ((1 - t) / a[2] + t / b[2]), thick / 2, colour);
    }
  }
  dot(at: V, colour: V, size = 4): void {
    const p = this.onto(at);
    if (p[2] > this.near) this.blot(this.w / 2 + (p[0] * this.scale) / p[2], this.h / 2 - (p[1] * this.scale) / p[2], p[2], size, colour);
  }

  /** Words over everything, their left end `x` and their middle `y` pixels from the upper left corner. */
  words(text: string, x: number, y: number, size: number, colour: V = [1, 1, 1]): void {
    const b = new MeshBuilder(0);
    const known = [...text.toUpperCase()].map((c) => (/[A-Z0-9 ./:+-]/.test(c) ? c : ' ')).join('');
    PIECES.get('text')!.make({ text: known, height: size * FINE }, { level: 0, mirrored: false, face: () => void b.mat('paint-white') }, b);
    const m = b.build();
    const K = this.corners;
    const left = m.bounds.min[0]!;
    for (let t = 0; t < m.indices.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const i = m.indices[t + k]! * 3;
        K[k * 4] = x * FINE + m.positions[i]! - left;
        K[k * 4 + 1] = y * FINE - m.positions[i + 1]!;
        K[k * 4 + 2] = 1e3;
        K[k * 4 + 3] = 1;
      }
      this.fill(0, 1, 2, colour, false);
    }
  }

  /** Another picture in this one. */
  inset(o: View, x0: number, y0: number): void {
    for (let y = 0; y < o.h; y++) this.colour.set(o.colour.subarray(y * o.w * 3, (y + 1) * o.w * 3), ((y0 * FINE + y) * this.w + x0 * FINE) * 3);
  }

  into(png: PNG, x0: number, y0: number): void {
    const { colour, w } = this;
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const to = ((y0 + y) * png.width + x0 + x) * 4;
        for (let a = 0; a < 3; a++) {
          let s = 0;
          for (let j = 0; j < FINE; j++) for (let i = 0; i < FINE; i++) s += Math.min(1, colour[((y * FINE + j) * w + x * FINE + i) * 3 + a]!);
          png.data[to + a] = SHOWN[Math.round((s / FINE / FINE) * 4095)]!;
        }
        png.data[to + 3] = 255;
      }
    }
  }
}
