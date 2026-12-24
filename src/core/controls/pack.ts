/**
 * A HAND IN BYTES: a mask over the channels said, lowest bit first, then the integer of each that is not neutral in the 1, 2 or 4
 * bytes of its channel, lowest byte first. Whoever holds the profile reads them; the wire between carries them as they are.
 *
 * A sample says what hands move and nothing else (`packControls`): a switch or a channel of the law stands with the station, so a
 * pilot's next sample cannot turn back what a passenger switched. A station's state says every channel (`packState`).
 */
import type { ChannelDef, ControlProfile, Driver } from '../contracts/control';
import { fullSteps } from './bind';

/** Room for any hand: a profile has at most 32 channels of at most 4 bytes. */
export const MAX_CONTROLS_BYTES = 5 + 32 * 4;

type Channels = Pick<ControlProfile, 'channels'>;

const byHand = (c: ChannelDef): boolean => c.by === undefined;
const anybody = (): boolean => true;

const greatest = (c: ChannelDef): number => (c.range === 'flags' && c.flags !== undefined ? 2 ** c.flags.length - 1 : fullSteps(c));

/** Whether a channel can stand at this integer, 0 aside. Each half of a direction counts from 1. */
function stands(c: ChannelDef, n: number): boolean {
  if (!Number.isInteger(n) || n > greatest(c) || n < (c.range === 'signed' ? -greatest(c) : 0)) return false;
  return c.range !== 'dir' || (n >= 65536 && n % 65536 !== 0);
}

function pack(profile: Channels, values: readonly number[], out: Uint8Array, said: (c: ChannelDef) => boolean): number {
  let mask = 0;
  let bit = 1;
  for (let i = 0; i < profile.channels.length; i++) {
    if (!said(profile.channels[i]!)) continue;
    if (values[i] !== 0) mask += bit;
    bit *= 2;
  }
  let at = 0;
  for (; mask >= 128; mask = Math.floor(mask / 128)) out[at++] = (mask % 128) + 128;
  out[at++] = mask;
  for (let i = 0; i < profile.channels.length; i++) {
    const c = profile.channels[i]!;
    const n = values[i]!;
    if (n === 0 || !said(c)) continue;
    if (!stands(c, n)) throw new RangeError(`channel "${c.id}" cannot stand at ${n}`);
    for (let k = 0; k < c.bits; k += 8) out[at++] = (n >> k) & 255;
  }
  return at;
}

const read: number[] = [];

function unpack(profile: Channels, bytes: Uint8Array, out: number[], said: (c: ChannelDef) => boolean): boolean {
  let at = 0;
  let mask = 0;
  for (let scale = 1; ; scale *= 128) {
    if (at >= bytes.length || at >= 5) return false;
    const b = bytes[at++]!;
    mask += (b % 128) * scale;
    if (b >= 128) continue;
    if (b === 0 && at > 1) return false;
    break;
  }
  const channels = profile.channels;
  for (let i = 0; i < channels.length; i++) {
    const c = channels[i]!;
    if (!said(c)) continue;
    let n = 0;
    if (mask % 2 === 1) {
      const size = c.bits / 8;
      if (at + size > bytes.length) return false;
      for (let k = 0; k < size; k++) n += bytes[at++]! * 256 ** k;
      if (c.range === 'signed' && n >= 2 ** (c.bits - 1)) n -= 2 ** c.bits;
      if (n === 0 || !stands(c, n)) return false;
    }
    mask = Math.floor(mask / 2);
    read[i] = n;
  }
  if (mask !== 0 || at !== bytes.length) return false;
  for (let i = 0; i < channels.length; i++) {
    if (said(channels[i]!)) out[i] = read[i]!;
    else out[i] ??= 0;
  }
  return true;
}

/** The sample of a hand: `values` by channel of the profile, in wire steps (./bind.ts). Returns its length in `out`. */
export const packControls = (profile: Channels, values: readonly number[], out: Uint8Array): number => pack(profile, values, out, byHand);

/**
 * Puts a sample into `out`, whose switches and channels of the law stay as they are. False, and `out` untouched: a wrong length, a
 * value out of range, a bit past the last channel. Such a sample is refused, not repaired.
 */
export const readControls = (profile: Channels, bytes: Uint8Array, out: number[]): boolean => unpack(profile, bytes, out, byHand);

/** Every channel of a station, its switches and what its law writes among them. */
export const packState = (profile: Channels, values: readonly number[], out: Uint8Array): number => pack(profile, values, out, anybody);
export const readState = (profile: Channels, bytes: Uint8Array, out: number[]): boolean => unpack(profile, bytes, out, anybody);

/** Who moves a group, by its two bits on the wire. */
export const DRIVERS: readonly Driver[] = ['hand', 'assist', 'plan'];

/** Who moves which group, the first group in the lowest two bits. A profile has at most 8. */
export function packDrivers(drivers: readonly Driver[]): number {
  let bits = 0;
  for (let i = 0; i < drivers.length; i++) bits += DRIVERS.indexOf(drivers[i]!) * 4 ** i;
  return bits;
}

/** False: it names nobody, or a group past the last of the `groups` that `out` is filled with. */
export function readDrivers(bits: number, groups: number, out: Driver[]): boolean {
  if (bits >= 4 ** groups) return false;
  for (let i = 0; i < groups; i++) if (Math.floor(bits / 4 ** i) % 4 === 3) return false;
  out.length = groups;
  for (let i = 0; i < groups; i++) out[i] = DRIVERS[Math.floor(bits / 4 ** i) % 4]!;
  return true;
}
