/** WGSL: the value noise that foam's streaks are made of, on a lattice that repeats, so that its coordinates can stay small. */
export const FOAM_LATTICE_WGSL = /* wgsl */ `
/// A hash in [0, 1) of the lattice point 'i', the lattice wrapped every 'period' cells.
fn oceanStreakHash(i: vec2f, period: vec2f) -> f32 {
  let w = i - period * floor(i / period);
  var h = u32(w.x) * 374761393u + u32(w.y) * 668265263u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h = h ^ (h >> 16u);
  return f32(h) * (1.0 / 4294967296.0);
}

/// Value noise at lattice coordinate 'q' on a lattice that repeats every 'period' cells.
fn oceanStreakLattice(q: vec2f, period: vec2f) -> f32 {
  let i = floor(q);
  let f = q - i;
  let s = f * f * (3.0 - 2.0 * f);
  let a = mix(oceanStreakHash(i, period), oceanStreakHash(i + vec2f(1.0, 0.0), period), s.x);
  let b = mix(oceanStreakHash(i + vec2f(0.0, 1.0), period), oceanStreakHash(i + vec2f(1.0, 1.0), period), s.x);
  return mix(a, b, s.y);
}
`;
