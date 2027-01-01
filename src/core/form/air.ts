/**
 * WHAT AIR IS IN THE ROOMS OF A FORM, AND WHAT ITS DRIVES WAIT FOR. A room that holds air has that of a cabin, or of the outside where
 * that is more, unless an opening of it stands open: then it has that of the other side. So an airlock is two doors and what each of
 * them waits for, and nothing keeps a pressure.
 */
import type { FormDef, PartChannels } from '../contracts/form';
import type { DriveModuleDef } from '../contracts/machines';
import { channelValue } from './pose';

/** Pa in every room that holds air: one mixture and one pressure. */
export const ROOM_AIR = 56_500;
/** Pa across an opening that nobody walks through and no door opens against. */
export const PRESSURE_STEP = 500;
/** The share of its way at which an opening lets air through, or is no longer shut. */
const AJAR = 0.02;

/** How far a joint is from where it is shut, as a share of its way. */
export function ajar(form: FormDef, channels: PartChannels | null, joint: string): number {
  const j = form.joints.find((x) => x.id === joint);
  if (j === undefined) return 0;
  const shut = form.rest[j.channel] ?? 0;
  const { curve } = j;
  const ends = curve !== undefined && curve.length > 0 ? [curve[0]![0], curve[curve.length - 1]![0]] : (j.range ?? []);
  const way = Math.max(0, ...ends.map((x) => Math.abs(x - shut)));
  return way === 0 ? 0 : Math.abs(channelValue(form, channels, j.channel) - shut) / way;
}

/** Pa in a zone of a form; '' = outdoors. One the form does not have is a room of what it sits on. */
export function pressureIn(n: { form: FormDef; channels: PartChannels | null }, zone: string, outside: number, seen: readonly string[] = []): number {
  if (zone === '') return outside;
  const { form, channels } = n;
  const def = form.zones.find((z) => z.id === zone);
  if (def !== undefined && !def.sealed) return outside;
  for (const d of def === undefined ? [] : form.doors) {
    const other = d.zoneA === zone ? d.zoneB : d.zoneB === zone ? d.zoneA : null;
    if (other === null || seen.includes(other) || (d.joint !== null && ajar(form, channels, d.joint) < AJAR)) continue;
    return pressureIn(n, other, outside, [...seen, zone]);
  }
  return Math.max(ROOM_AIR, outside);
}

/** Why a drive does not move yet; null = it does. `bound`: where the joints of the form are sent, where that is known: a door on its way open is not shut. */
export function waitsFor(def: Pick<DriveModuleDef, 'joint' | 'waits'>, form: FormDef, channels: PartChannels | null, outside: number, bound: PartChannels | null = null): string | null {
  const w = def.waits;
  if (w === undefined) return null;
  const air = (zone: string): number => pressureIn({ form, channels }, zone, outside);
  if (w.equal !== undefined && Math.abs(air(w.equal[0]) - air(w.equal[1])) > PRESSURE_STEP) return 'It opens when there is the same air on both sides';
  if (w.below !== undefined) {
    const sides = form.doors.filter((d) => d.joint === def.joint).flatMap((d) => [d.zoneA, d.zoneB]);
    if (sides.some((z) => air(z) >= w.below!)) return 'It opens when the air is out';
  }
  if (w.shut?.some((joint) => ajar(form, channels, joint) >= AJAR || (bound !== null && ajar(form, bound, joint) >= AJAR))) return 'Another door is open';
  return null;
}
