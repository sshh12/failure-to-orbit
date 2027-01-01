import type { Vec3Tuple } from '@/core/math/vec3';
import type { BuiltMesh } from '@/render/vehicle/geom/builder';

/** Triangles whose maps run against the tangent frame: light would fall into their relief from the wrong side. */
export function reliefTurned({ positions: P, normals: N, tangents: T, uvs: U, indices: I }: BuiltMesh): number {
  let bad = 0;
  for (let i = 0; i < I.length; i += 3) {
    const [a, b, c] = [I[i]!, I[i + 1]!, I[i + 2]!];
    const [u1, v1, u2, v2] = [U[b * 2]! - U[a * 2]!, U[b * 2 + 1]! - U[a * 2 + 1]!, U[c * 2]! - U[a * 2]!, U[c * 2 + 1]! - U[a * 2 + 1]!];
    const det = u1 * v2 - u2 * v1;
    const sum = (A: Float32Array, size: number, k: number): number => A[a * size + k]! + A[b * size + k]! + A[c * size + k]!;
    const [n, t] = [[0, 1, 2].map((k) => sum(N, 3, k)), [0, 1, 2].map((k) => sum(T, 4, k))] as [Vec3Tuple, Vec3Tuple];
    const w = T[a * 4 + 3]!;
    const across: Vec3Tuple = [(n[1] * t[2] - n[2] * t[1]) * w, (n[2] * t[0] - n[0] * t[2]) * w, (n[0] * t[1] - n[1] * t[0]) * w];
    let [alongU, alongV] = [0, 0];
    for (let k = 0; k < 3; k++) {
      const [p, q] = [P[b * 3 + k]! - P[a * 3 + k]!, P[c * 3 + k]! - P[a * 3 + k]!];
      alongU += ((p * v2 - q * v1) / det) * t[k]!;
      alongV += ((q * u1 - p * u2) / det) * across[k]!;
    }
    if (!(alongU > 0 && alongV > 0)) bad++;
  }
  return bad;
}
