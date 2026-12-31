/**
 * Where the controls of a scheme lie on this screen: the one table of slots (`placeSlot`), the ground on which a stick
 * appears under the thumb, and which of them give way to something that lies over them.
 */
import { placeSlot, TOUCH_SLOTS, type PlacedSlot, type ThumbScreen, type TouchSlot } from '@/core/defs/controlsSlots';

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A control as a scheme puts it on the glass (`GlassControl` of the input). */
export interface GlassItem {
  slot: string;
  kind: 'stick' | 'lever' | 'springLever' | 'bells' | 'slider' | 'button' | 'dial' | 'strip' | 'ring';
  label: string;
  icon: string | null;
  act: string | null;
  sectors: readonly string[];
  /** It stands where the table has another control, for as long as that one is off the glass; 'head': in the middle of the row at the top of a glass held upright. */
  at?: TouchSlot | 'head';
}

export interface PlacedItem extends GlassItem {
  /** Its middle and what takes the touch about it: a circle across `w` when round. */
  x: number;
  y: number;
  w: number;
  h: number;
  round: boolean;
  /** As drawn about the same middle. */
  drawn: { w: number; h: number };
  zone?: Box;
}

export const formOf = (on: Pick<ThumbScreen, 'width' | 'height'>): 'wide' | 'tall' => (on.width > on.height ? 'wide' : 'tall');
export const touchBox = (p: Pick<PlacedItem, 'x' | 'y' | 'w' | 'h'>): Box => ({ x: p.x - p.w / 2, y: p.y - p.h / 2, w: p.w, h: p.h });
export const meets = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Where a thumb that comes down has the stick under it: its corner of the glass, and no farther up than it reaches. */
function stickZone(p: PlacedItem, on: ThumbScreen): Box {
  const right = Math.min(on.width * 0.42, p.x + 190);
  const top = Math.max(on.height * 0.4, p.y - p.drawn.h / 2 - 24);
  return { x: 0, y: top, w: right, h: on.height - top };
}

/** Between the pairs in the corners of an upright glass, as large as those on the right. */
function headSlot(on: ThumbScreen, size: number): PlacedSlot {
  const [left, right] = [placeSlot('auto', on, size), placeSlot('map', on, size)];
  return { ...right, x: (left.x + left.touch.w / 2 + right.x - right.touch.w / 2) / 2 };
}

/** `over`: what lies on the glass and takes the fingers there; a control under it is off the glass as long as it does. */
export function placeGlass(items: readonly GlassItem[], on: ThumbScreen, { size = 1, over = null }: { size?: number; over?: Box | null } = {}): PlacedItem[] {
  const out: PlacedItem[] = [];
  for (const item of items) {
    if (!(item.slot in TOUCH_SLOTS.wide)) continue;
    const at = item.at === 'head' ? headSlot(on, size) : placeSlot(item.at ?? (item.slot as TouchSlot), on, size);
    const p: PlacedItem = { ...item, x: at.x, y: at.y, w: at.touch.w, h: at.touch.h, round: at.touch.round, drawn: { w: at.w, h: at.h } };
    if (over && meets(touchBox(p), over)) continue;
    if (item.kind === 'stick') p.zone = stickZone(p, on);
    out.push(p);
  }
  return out;
}
