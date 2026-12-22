/**
 * RINGSHINE (round picture-stability 7, item 2): the light a ringed body's rings put on its own deck. In
 * Cassini's backlit pictures (PIA08329, PIA17172, PIA10476 "Saturn by Ringshine") the night hemisphere that faces the
 * rings' lit face glows in their light, with a dark band where the rings overhead lie in the planet's shadow; the frame's
 * planetshine is light from bodies (`planetshineAt`) and the rings are none.
 *
 * The light depends on where on the deck a point stands (which part of the annulus is over its horizon, which part of it
 * the planet's shadow darkens), so it is not one irradiance per frame as planetshine is: it is a TABLE over the deck, a
 * function of the latitude and of the longitude from the sun's meridian (the configuration of the axis and the sun is
 * symmetric about that meridian, so 0 to 180 degrees), computed here on the CPU from the definitions and the sun's
 * elevation over the ring plane alone - the light per unit of the sun's illuminance, colour by colour - and sampled by the
 * deferred lighting (lighting/deferred.ts, `ringshineLight`). It is this function's table that the shader reads: the CPU
 * twin and the producer are one.
 *
 * THE SUM, for a point p of the deck (the body's sphere space: the ellipsoid of BodyDef.shape is the sphere of
 * BodyDef.radius, the ring radii scaled by R / a; the sphere's up as the receiver's normal): over a grid of the annulus,
 * RINGSHINE_RADIAL radial bins (each the mean of its entries of RingRenderDef.litIF, and the optical depth of its entries'
 * mean transmittance) x RINGSHINE_AZIMUTH sectors, every element q over p's horizon adds
 *     L(q -> p) x cos(at p) x cos(at q) x dA / d^2,
 * L the rings' own law as the giants' shader has it (src/render/giants/rings.ts `ringsHint`: the lit face's single
 * scattering mu0 / (mu0 + mu) (1 - exp(-tau (1 / mu + 1 / mu0))) where p and the sun are on one side of the plane, the
 * unlit face's diffuse transmission mu0 (e^(-tau / mu0) - e^(-tau / mu)) / (mu0 - mu) where not; times the phase function's
 * two Henyey-Greenstein lobes over their value at opposition, x 2 / pi, x the lit face's I/F where opaque), and times the
 * planet's shadow on the ring (the sphere's cylinder behind it from the sun, as the giants' shader takes it). The table
 * holds the irradiance on a surface facing up, per channel over the sun's illuminance, and the irradiance-weighted mean
 * direction of the light in the point's (east, north, up), east toward growing longitude.
 */
import type { RingRenderDef } from '@/core/contracts/defs';
import type { Vec3Tuple } from '@/core/math';

/** Rows of the table over the latitude, -90 to 90 degrees (row centres). */
export const RINGSHINE_LAT = 24;
/** Columns of the table over the longitude from the sun's meridian, 0 to 180 degrees (column centres). */
export const RINGSHINE_LON = 16;
/** Radial bins and azimuth sectors of the annulus in the sum. */
export const RINGSHINE_RADIAL = 32;
export const RINGSHINE_AZIMUTH = 48;
/**
 * Where the ringshine lights the deck: where the sun is under the point's horizon, none where it stands `RINGSHINE_DAY_SIN`
 * (3 degrees) over it, a smoothstep in the sine between (the giants' day side must not change; there the
 * sun is a hundred times the rings' light).
 */
export const RINGSHINE_NIGHT_SIN = 0;
export const RINGSHINE_DAY_SIN = 0.05;
/** The sun's elevation over the ring plane (its sine) by which the table is computed again (0.1 degree). */
export const RINGSHINE_RECOMPUTE_SIN = 0.0017;

export interface RingshineGeometry {
  /** BodyDef.radius: the radius of the body's sphere space, m. */
  radius: number;
  /** RingDef's radii in the equatorial plane, m (true space), and its optical depth scale. */
  innerRadius: number;
  outerRadius: number;
  tauScale: number;
  /** R / a: the ring radii into sphere space (1 for a sphere). */
  equatorScale: number;
  /** RingRenderDef's tables by radius (entry i at inner + (i + 0.5) / n x span) and its phase function. */
  opticalDepth: readonly number[];
  litIF: readonly Vec3Tuple[];
  phase: RingRenderDef['phase'];
  /** Sine of the sun's elevation over the ring plane (sphere space): positive on the side of the axis. */
  sunSin: number;
}

export interface RingshineTable {
  /** RINGSHINE_LAT x RINGSHINE_LON texels, row by row from the south: rgb, the irradiance on a surface facing up over the sun's. */
  e: Float32Array;
  /** The same texels: the light's mean direction in (east, north, up), unit (0, 0, 1 where there is none). */
  d: Float32Array;
}

const hg = (c: number, g: number): number => (1 - g * g) / Math.pow(Math.max(1 + g * g - 2 * g * c, 1e-5), 1.5);

/** The ring geometry of a body for the sun at `sunSin` over its ring plane, or null for a body without rings or their tables. */
export function ringshineGeometryOf(def: { radius: number; shape?: { equatorialRadius: number } | null; rings?: readonly { innerRadius: number; outerRadius: number; opticalDepthScale: number }[]; render: { rings?: RingRenderDef } }, sunSin: number): RingshineGeometry | null {
  const ring = def.rings?.[0];
  const r = def.render.rings;
  if (!ring || !r || !(r.opticalDepth?.length > 0) || !(r.litIF?.length > 0)) return null;
  return { radius: def.radius, innerRadius: ring.innerRadius, outerRadius: ring.outerRadius, tauScale: ring.opticalDepthScale, equatorScale: def.shape ? def.radius / def.shape.equatorialRadius : 1, opticalDepth: r.opticalDepth, litIF: r.litIF, phase: r.phase, sunSin };
}

/** The table (see the file's head). */
export function ringshineTable(g: RingshineGeometry): RingshineTable {
  const R = g.radius;
  const sunSin = Math.max(-1, Math.min(1, g.sunSin));
  const sun = [Math.sqrt(1 - sunSin * sunSin), 0, sunSin] as const;
  const mu0 = Math.max(Math.abs(sunSin), 1e-3);
  const pf = (c: number): number => (1 - g.phase.forwardShare) * hg(c, g.phase.backwardG) + g.phase.forwardShare * hg(c, g.phase.forwardG);
  const k0 = 2 / Math.PI / pf(-1);
  // The annulus' elements: position (sphere space), I/F where opaque x dA x the planet's shadow, optical depth.
  const n = g.opticalDepth.length;
  const span = g.outerRadius - g.innerRadius;
  const dr = (span / RINGSHINE_RADIAL) * g.equatorScale;
  const dphi = (2 * Math.PI) / RINGSHINE_AZIMUTH;
  const count = RINGSHINE_RADIAL * RINGSHINE_AZIMUTH;
  const qx = new Float64Array(count);
  const qy = new Float64Array(count);
  const tau = new Float64Array(count);
  const cr = new Float64Array(count);
  const cg = new Float64Array(count);
  const cb = new Float64Array(count);
  for (let k = 0; k < RINGSHINE_RADIAL; k++) {
    const rs = (g.innerRadius + ((k + 0.5) / RINGSHINE_RADIAL) * span) * g.equatorScale;
    // The bin's entries of the tables: the I/F's mean, the optical depth of the mean transmittance.
    const from = Math.floor((k * n) / RINGSHINE_RADIAL);
    const to = Math.max(from + 1, Math.floor(((k + 1) * n) / RINGSHINE_RADIAL));
    let tr = 0;
    const c: [number, number, number] = [0, 0, 0];
    for (let i = from; i < to; i++) {
      tr += Math.exp(-g.opticalDepth[i]! * g.tauScale);
      const f = g.litIF[Math.min(i, g.litIF.length - 1)]!;
      c[0] += f[0];
      c[1] += f[1];
      c[2] += f[2];
    }
    const binTau = -Math.log(Math.max(tr / (to - from), 1e-6));
    for (let m = 0; m < RINGSHINE_AZIMUTH; m++) {
      const phi = (m + 0.5) * dphi;
      const j = k * RINGSHINE_AZIMUTH + m;
      qx[j] = rs * Math.cos(phi);
      qy[j] = rs * Math.sin(phi);
      tau[j] = binTau;
      // The planet's shadow on the ring: within the sphere's cylinder behind it from the sun.
      const along = qx[j]! * sun[0];
      const lit = along < 0 && rs * rs - along * along < R * R ? 0 : 1;
      const w = (lit * rs * dr * dphi * k0) / (to - from);
      cr[j] = c[0] * w;
      cg[j] = c[1] * w;
      cb[j] = c[2] * w;
    }
  }
  const e = new Float32Array(RINGSHINE_LAT * RINGSHINE_LON * 3);
  const d = new Float32Array(RINGSHINE_LAT * RINGSHINE_LON * 3);
  for (let row = 0; row < RINGSHINE_LAT; row++) {
    const lat = -Math.PI / 2 + ((row + 0.5) / RINGSHINE_LAT) * Math.PI;
    for (let col = 0; col < RINGSHINE_LON; col++) {
      const lon = ((col + 0.5) / RINGSHINE_LON) * Math.PI;
      const up = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)] as const;
      const px = R * up[0];
      const py = R * up[1];
      const pz = R * up[2];
      const litSide = pz * sunSin > 0;
      let er = 0;
      let eg = 0;
      let eb = 0;
      let vx = 0;
      let vy = 0;
      let vz = 0;
      for (let j = 0; j < count; j++) {
        if (cr[j] === 0 && cg[j] === 0 && cb[j] === 0) continue;
        const wx = qx[j]! - px;
        const wy = qy[j]! - py;
        const wz = -pz;
        const d2 = wx * wx + wy * wy + wz * wz;
        const dist = Math.sqrt(d2);
        const cosUp = (wx * up[0] + wy * up[1] + wz * up[2]) / dist;
        if (cosUp <= 0) continue;
        const mu = Math.max(Math.abs(wz) / dist, 1e-3);
        const t = tau[j]!;
        let law: number;
        if (litSide) law = (mu0 / (mu0 + mu)) * (1 - Math.exp(-t * (1 / mu + 1 / mu0)));
        else {
          const e0 = Math.exp(-t / mu0);
          const e1 = Math.exp(-t / mu);
          law = Math.abs(mu0 - mu) > 1e-4 ? (mu0 * (e0 - e1)) / (mu0 - mu) : (t * e0) / mu0;
        }
        // The scattering angle between the sunlight's way and the way from the ring to the point.
        const k = Math.max(law, 0) * pf((sun[0] * wx + sun[2] * wz) / dist) * ((cosUp * mu) / d2);
        er += cr[j]! * k;
        eg += cg[j]! * k;
        eb += cb[j]! * k;
        const y = (0.2126 * cr[j]! + 0.7152 * cg[j]! + 0.0722 * cb[j]!) * k;
        vx += (y * wx) / dist;
        vy += (y * wy) / dist;
        vz += (y * wz) / dist;
      }
      const o = (row * RINGSHINE_LON + col) * 3;
      e[o] = er;
      e[o + 1] = eg;
      e[o + 2] = eb;
      // The direction in (east, north, up).
      const east = [-Math.sin(lon), Math.cos(lon), 0] as const;
      const north = [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)] as const;
      const de = vx * east[0] + vy * east[1];
      const dn = vx * north[0] + vy * north[1] + vz * north[2];
      const du = vx * up[0] + vy * up[1] + vz * up[2];
      const len = Math.hypot(de, dn, du);
      if (len > 0) {
        d[o] = de / len;
        d[o + 1] = dn / len;
        d[o + 2] = du / len;
      } else d[o + 2] = 1;
    }
  }
  return { e, d };
}

/** The table's irradiance at a latitude and a longitude from the sun's meridian (radians; bilinear, as the shader samples it). */
export function ringshineAt(t: RingshineTable, lat: number, lon: number): [number, number, number] {
  const u = Math.min(Math.abs(((((lon + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI), Math.PI) / Math.PI;
  const x = Math.min(Math.max(u * RINGSHINE_LON - 0.5, 0), RINGSHINE_LON - 1);
  const y = Math.min(Math.max(((lat + Math.PI / 2) / Math.PI) * RINGSHINE_LAT - 0.5, 0), RINGSHINE_LAT - 1);
  const x0 = Math.min(Math.floor(x), RINGSHINE_LON - 2);
  const y0 = Math.min(Math.floor(y), RINGSHINE_LAT - 2);
  const fx = x - x0;
  const fy = y - y0;
  const at = (c: number, r: number, k: number): number => t.e[(r * RINGSHINE_LON + c) * 3 + k]!;
  return [0, 1, 2].map((k) => (at(x0, y0, k) * (1 - fx) + at(x0 + 1, y0, k) * fx) * (1 - fy) + (at(x0, y0 + 1, k) * (1 - fx) + at(x0 + 1, y0 + 1, k) * fx) * fy) as [number, number, number];
}
