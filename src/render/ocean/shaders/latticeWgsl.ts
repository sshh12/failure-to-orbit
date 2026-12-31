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

/// Value noise at lattice coordinate 'q' on a lattice that repeats every 'period' cells (across: a multiple of 64). Each row
/// is moved along by its own part of a cell, or the streaks side by side would all begin and end on one line.
fn oceanStreakLattice(q: vec2f, period: vec2f) -> f32 {
  let row = floor(q.y) + vec2f(0.0, 1.0);
  let along = q.x + fract(row * (25.0 / 64.0));
  let i = floor(along);
  let f = along - i;
  let s = f * f * (3.0 - 2.0 * f);
  let a = mix(oceanStreakHash(vec2f(i.x, row.x), period), oceanStreakHash(vec2f(i.x + 1.0, row.x), period), s.x);
  let b = mix(oceanStreakHash(vec2f(i.y, row.y), period), oceanStreakHash(vec2f(i.y + 1.0, row.y), period), s.y);
  return mix(a, b, smoothstep(0.0, 1.0, q.y - row.x));
}
`;
