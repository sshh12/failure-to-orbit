/** Blades alone, whatever turns them: their tone and the wash of the air they throw. */
import { clamp01, type MachineKind } from './kind';
import { buildBlades, FULL_TIP } from './propeller';

interface RotorParams {
  blades: number;
  rpm: number;
  fall: number;
  /** Middle of the wash at full, Hz, and its share. */
  washHz: number;
  wash: number;
}

export const rotor: MachineKind<RotorParams> = {
  channels: { rpm: 0, load: 0.5, tip: 0.6 },
  read: (n) => ({
    blades: n.get('blades').num({ min: 2, max: 12, int: true }),
    rpm: n.get('rpm').num({ gt: 0 }),
    fall: n.get('fall').num({ min: 1, max: 20 }),
    washHz: n.get('washHz').num({ gt: 0 }),
    wash: n.get('wash').num({ min: 0, max: 10 }),
  }),
  full: (p) => ({ rpm: p.rpm, load: 1, tip: FULL_TIP }),
  build(p, b) {
    const blades = buildBlades(p, b);
    const noise = b.noise('white', 0.6);
    const band = b.filter('band', p.washHz, noise, 0.6);
    // The wash swells as every blade goes by.
    const beat = b.wave([0, 1]);
    const swell = b.gain(0, [beat]);
    const wash = b.gain(0, [band], [swell]);
    b.gain(1, [b.gain(0.35, [blades.out]), wash]);
    return (c, { doppler }, set) => {
      const rpm = Math.max(0, c['rpm']!);
      const turn = Math.min(1.2, rpm / p.rpm);
      const level = p.wash * turn ** 2.5 * (0.4 + 0.6 * clamp01(c['load']!));
      blades.drive(rpm, c['tip']!, doppler, set);
      set[noise] = doppler;
      set[band] = p.washHz * (0.3 + 0.7 * turn) * doppler;
      set[beat] = (rpm / 60) * p.blades * doppler;
      set[swell] = 0.5 * level;
      set[wash] = level;
    };
  },
};
