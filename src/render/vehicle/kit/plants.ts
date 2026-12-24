/**
 * Plants in beds, and small trees: cards cut out along their leaves, each with a whole sprig on it, its stem at v = 1. The bed's middle is at
 * the origin, its soil the plane z = 0. The same seed grows the same bed.
 */
import { hash4, hashToUnit } from '@/core/math/hash';
import type { Vec3Tuple } from '@/core/math';
import { cross3, norm3, type MeshBuilder } from '../geom/builder';
import { TAU, box, tube } from '../geom/prims';
import type { PieceContext, PieceDef } from './schema';

/** How a kind of plant is built: m of height and spread, cards of one plant, how far they lean out. */
interface Growth {
  tall: number;
  wide: number;
  cards: number;
  /** 0 upright .. 1 flat on the soil. */
  lean: number;
  /** A trunk carries the cards from this share of the height on. */
  trunk?: number;
}
const KINDS = {
  /** Heads of leaves on the soil. */
  greens: { tall: 0.26, wide: 0.3, cards: 5, lean: 0.55 },
  /** Upright and close: grain, beans. */
  stalks: { tall: 0.75, wide: 0.32, cards: 3, lean: 0.12 },
  /** Up a string to over a person's head. */
  vines: { tall: 1.9, wide: 0.5, cards: 9, lean: 0.35, trunk: 0.06 },
  tree: { tall: 2.6, wide: 1.5, cards: 26, lean: 0.4, trunk: 0.42 },
} as const satisfies Record<string, Growth>;

type Rand = (k: number) => number;

/** One card from its foot up and out: `dir` the way it grows, `turn` its own twist about that. Shaded as if part of a round bush. */
function card(b: MeshBuilder, foot: Vec3Tuple, dir: Vec3Tuple, turn: number, wide: number, long: number, shade: number): void {
  const side0 = norm3(Math.abs(dir[2]) < 0.95 ? cross3(dir, [0, 0, 1]) : cross3(dir, [0, 1, 0]));
  const side1 = cross3(side0, dir);
  const [c, s] = [Math.cos(turn), Math.sin(turn)];
  const across: Vec3Tuple = [side0[0] * c + side1[0] * s, side0[1] * c + side1[1] * s, side0[2] * c + side1[2] * s];
  const flat = cross3(across, dir);
  // Shaded a little as if it lay flatter than it stands: more would turn the side seen from under it black.
  const up = flat[2] < 0 ? -1 : 1;
  const n = norm3([up * flat[0], up * flat[1], up * flat[2] + 0.25]);
  const t = norm3([across[0] - n[0] * (across[0] * n[0] + across[1] * n[1] + across[2] * n[2]), across[1] - n[1] * (across[0] * n[0] + across[1] * n[1] + across[2] * n[2]), across[2] - n[2] * (across[0] * n[0] + across[1] * n[1] + across[2] * n[2])]);
  const ids = ([[-1, 0], [1, 0], [1, 1], [-1, 1]] as const).map(([x, y]) => {
    b.masks(0, shade * (0.6 + 0.4 * y), 0, 0);
    return b.vt([foot[0] + (across[0] * x * wide) / 2 + dir[0] * y * long, foot[1] + (across[1] * x * wide) / 2 + dir[1] * y * long, foot[2] + (across[2] * x * wide) / 2 + dir[2] * y * long], n, t, (x + 1) / 2, 1 - y);
  });
  if (up > 0) b.quad(ids[0]!, ids[1]!, ids[2]!, ids[3]!);
  else b.quad(ids[1]!, ids[0]!, ids[3]!, ids[2]!);
}

function plants(args: Readonly<Record<string, unknown>>, ctx: PieceContext, b: MeshBuilder): void {
  const { density, seed } = args as { density: number; seed: number };
  const [ax, ay] = args.area as [number, number];
  const kind: Growth = KINDS[args.kind as keyof typeof KINDS];
  const { level } = ctx;
  const rand: Rand = (k) => hashToUnit(hash4(Math.round(seed), k, 7, 41));

  ctx.face('soil');
  b.masks(0, 0.8, 0, 0);
  box(b, ax, ay, 0.05, [0, 0, -0.025], 'soil');

  // In rows, a little out of line. Farther off fewer plants with larger leaves cover the same ground.
  const thin = [1, 1.7, 3, 8][level]!;
  const spread = Math.sqrt(thin);
  const wanted = Math.max(1, Math.round((ax * ay * density) / (kind.trunk && level < 2 ? 1 : thin)));
  const columns = Math.max(1, Math.round(Math.sqrt((wanted * ax) / ay)));
  const rows = Math.max(1, Math.round(wanted / columns));
  const cards = Math.max(2, Math.round(kind.cards / [1, 1.5, 2, 5][level]!));
  const sites = Array.from({ length: rows * columns }, (_, i) => {
    const jx = (rand(i * 8) - 0.5) * 0.4;
    const jy = (rand(i * 8 + 1) - 0.5) * 0.4;
    return { x: (((i % columns) + 0.5 + jx) / columns - 0.5) * ax, y: ((Math.floor(i / columns) + 0.5 + jy) / rows - 0.5) * ay, tall: kind.tall * (0.8 + 0.4 * rand(i * 8 + 2)), turn: rand(i * 8 + 3) * TAU };
  });

  if (kind.trunk !== undefined && level < 3) {
    ctx.face('stem');
    b.masks(0, 0.9, 0, 0);
    sites.forEach((q, i) => {
      const r = Math.min(0.045, 0.02 * q.tall + 0.002);
      const bend = 0.04 * q.tall;
      const at = (t: number, k: number): Vec3Tuple => [q.x + bend * (rand(i * 8 + 4 + k) - 0.5), q.y + bend * (rand(i * 8 + 6 + k) - 0.5), q.tall * t];
      const path: Vec3Tuple[] = level === 0 ? [[q.x, q.y, -0.03], at(0.35, 0), at(0.85, 1)] : [[q.x, q.y, -0.03], at(0.85, 1)];
      tube(b, path, (k, n) => r * (1 - (0.6 * k) / (n - 1)), { segs: [7, 4, 3][level]!, tag: 'stem' });
    });
  }

  ctx.face('leaf');
  b.begin(false, 'leaf');
  // Leaves keep to their bed.
  const [hx, hy] = [ax / 2, ay / 2];
  sites.forEach((q, i) => {
    for (let k = 0; k < cards; k++) {
      const seedOf = 4096 + (i * 64 + k) * 4;
      const a = q.turn + (k + 0.35 * rand(seedOf)) * 2.4;
      const from = kind.trunk ?? 0;
      const share = kind.trunk === undefined ? 0 : (k + 0.5) / cards;
      const foot = q.tall * (from + (0.92 - from) * share);
      const lean = Math.min(1, kind.lean * (0.7 + 0.6 * rand(seedOf + 1)) * (kind.trunk === undefined ? 1 : 1.5 - share));
      const dir = norm3([Math.sin(a) * lean, Math.cos(a) * lean, 1 - 0.75 * lean]);
      let long = kind.trunk === undefined ? q.tall / Math.max(0.35, dir[2]) : (kind.wide / 2) * (1.15 - 0.45 * share) + 0.12;
      long *= [1, 1.2, 1.5, 1.8][level]!;
      const wide = Math.min(1.1 * long, kind.wide * (kind.trunk === undefined ? 0.8 * spread : 0.75 * Math.min(1.5, spread)));
      const [ex, ey] = [q.x + dir[0] * long, q.y + dir[1] * long];
      const over = kind.trunk === undefined ? Math.max(Math.abs(ex) - hx, Math.abs(ey) - hy) - 0.1 : 0;
      if (over > 0) long *= Math.max(0.4, 1 - over / long);
      card(b, [q.x, q.y, foot - 0.01], dir, (rand(seedOf + 2) - 0.5) * 1.2, wide, long, 0.75 + 0.25 * share);
    }
  });
}

export const plantsPieces: readonly PieceDef[] = [
  {
    // `density`: plants a square metre.
    id: 'plants',
    faces: ['leaf', 'soil', 'stem'],
    args: { area: { is: 'numbers', size: 2 }, kind: { is: 'word', of: Object.keys(KINDS) }, density: { is: 'number', over: 0 }, seed: { is: 'number', or: 1 } },
    make: plants,
  },
];
