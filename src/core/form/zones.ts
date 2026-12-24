/**
 * WHICH ROOM A POINT IS IN, and which rooms and solids are there while a thing is folded. People, listener, light and draw
 * culling ask the same function. Points are in the part's frame; '' is outside.
 */
import type { FormDef, PartChannels, When, ZoneDef } from '../contracts/form';
import type { Vec3 } from '../math/vec3';
import { channelValue } from './pose';

/** A thing is unfolded, or folded, when its channel stands this near to its end. */
const AT_END = 1e-3;

/** Whether an entry with this `when` is there now. */
export function present(form: FormDef, when: When | undefined, channels: PartChannels | null): boolean {
  if (when === undefined) return true;
  for (const name in when) if (Math.abs(channelValue(form, channels, name) - when[name]!) > AT_END) return false;
  return true;
}

/** Whether a point lies in a room, `slack` metres of its walls taken as inside too. */
export function inZone(zone: ZoneDef, p: Vec3, slack = 0): boolean {
  for (const { at, size } of zone.pieces) {
    if (Math.abs(p.x - at[0]) <= size[0] / 2 + slack && Math.abs(p.y - at[1]) <= size[1] / 2 + slack && Math.abs(p.z - at[2]) <= size[2] / 2 + slack) return true;
  }
  return false;
}

/** The room a point is in; '' = in none. The first of the form's list where two overlap, as at a doorstep. */
export function zoneAt(form: FormDef, p: Vec3, channels: PartChannels | null = null): string {
  for (const z of form.zones) if (present(form, z.when, channels) && inZone(z, p)) return z.id;
  return '';
}
