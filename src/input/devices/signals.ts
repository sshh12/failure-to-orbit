/**
 * What every device tells the hands, in one form. A device names what it has (a key, a button by its place, a control on
 * the glass by its slot) and never what it is for: that is the scheme's.
 */

/** One change of something that is pressed. `lost`: nobody let go of it (the page was left, the browser took the finger, the pad was unplugged), so nothing may be fired by it. */
export interface Edge {
  readonly code: string;
  readonly to: 'down' | 'up' | 'lost';
}

/**
 * Follows a value that trembles: stands still until the value is more than `play` away and then keeps that distance. Every
 * change of a hand is a message and a step of the server, and a thumb or a worn stick is never quite still.
 */
export const follow = (held: number, now: number, play: number): number => (now > held + play ? now - play : now < held - play ? now + play : held);

/** A stick with a round dead middle: gentle near it, full at `full`. The direction stays. */
export function shapeStick(x: number, y: number, dead: number, full: number): { x: number; y: number } {
  const r = Math.hypot(x, y);
  if (r <= dead) return { x: 0, y: 0 };
  const u = Math.min(1, (r - dead) / (full - dead));
  const k = (0.65 * u + 0.35 * u ** 3) / r;
  return { x: x * k, y: y * k };
}
