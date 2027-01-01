/**
 * WHERE THE HUD'S PARTS LIE ON GLASS that thumbs hold, about the controls' own places: the strip, the dial, the card of the
 * guide, the notes and the sheet. Points of the screen. Wide: held across. Tall: held upright.
 */
import { placeSlot, type ThumbScreen, type TouchSlot } from '@/core/defs/controlsSlots';
import type { Box } from '../../touch/place';

export interface PhoneBoxes {
  form: 'wide' | 'tall';
  /** Under 1 on a screen smaller than the layout has room on: everything shrinks alike. */
  k: number;
  /** What the HUD measures by (`--u` of phoneStyles.ts), CSS px. */
  unit: number;
  /** How many instruments the strip has room for at the size of the text. */
  readings: 1 | 2 | 3;
  strip: Box;
  dial: Box;
  /** What to do now: the guide's or the docking card. */
  card: Box;
  /** News, questions and what others say. Upright they stand above the card, in its box. */
  notes: Box;
  /** Everything without a control of its own; it leaves the thumbs what flies. */
  sheet: Box;
  /** What the hands and the card leave of the picture: the craft stands in it. */
  free: { width: number; height: number; x0: number; y0: number; x1: number; y1: number };
  /** Where the arrow to a ship out of the picture may stand: never down between the controls. */
  arrow: PhoneBoxes['free'];
  /** All of the glass inside its margins: where nothing else has room, the arrow stands at the edge of this. */
  glass: Pick<PhoneBoxes['free'], 'x0' | 'y0' | 'x1' | 'y1'>;
  /** The card has no room for a line of its own that names the control. */
  short: boolean;
  /** Nor the docking card for its scope between the words and the button. */
  tight: boolean;
}

const GAP = 8;
const SHEET = { least: 250, most: 420 };
/** A larger text gets a wider card, as far as the notes beside it can spare it. */
const CARD = { most: 300, wider: 1.4 };
const NOTES_LEAST = 160;
/** Four lines of text, the control's name and the steps. */
const CARD_WHOLE = 130;
/** The docking card with its scope, five numbers and its button. */
const DOCK_WHOLE = 235;
/** Upright, up to here from the lower edge the controls that fly stay clear of the sheet. */
const FLYING = 254;

const boxOf = (slot: TouchSlot, on: ThumbScreen): Box => {
  const p = placeSlot(slot, on);
  return { x: p.x - p.w / 2, y: p.y - p.h / 2, w: p.w, h: p.h };
};

const room = (card: Box, size: number): Pick<PhoneBoxes, 'short' | 'tight'> => ({ short: card.h < CARD_WHOLE * size, tight: card.h < DOCK_WHOLE * size });

/** `text`: the player's size of text, 1 to 2. */
export function phoneBoxes(on: ThumbScreen, text = 1): PhoneBoxes {
  const form = on.width > on.height ? 'wide' : 'tall';
  const strip = boxOf('strip', on);
  const dial = boxOf('dial', on);
  const steady = boxOf('steady', on);
  const k = steady.w / 56;
  const unit = 7 * k * text;
  const gap = GAP * k;
  const left = on.left + 10 * k;
  const right = on.width - on.right - 10 * k;
  const bottom = on.height - on.bottom - 10 * k;
  const under = strip.y + strip.h + gap;
  const { width, height } = on;
  const glass = { x0: left, y0: on.top + 10 * k, x1: right, y1: bottom };
  const readings = text > 1.5 ? 1 : text > 1.05 ? 2 : 3;
  if (form === 'wide') {
    const stick = boxOf('stick', on);
    const inner = boxOf('b', on);
    const end = Math.min(inner.x, right) - gap;
    const card: Box = { x: left, y: Math.max(under, steady.y + steady.h + gap), w: Math.min(CARD.most * Math.min(text, CARD.wider), end - NOTES_LEAST * k - gap - left), h: 0 };
    card.h = stick.y - gap - card.y;
    const from = card.x + card.w + gap;
    const notes: Box = { x: from, y: under, w: end - from, h: dial.y - gap - under };
    const across = Math.min(SHEET.most, Math.max(SHEET.least * k, right - (dial.x + dial.w + gap)));
    const free = { width, height, x0: notes.x, y0: notes.y, x1: notes.x + notes.w, y1: notes.y + notes.h };
    return { form, k, unit, readings, strip, dial, card, notes, free, arrow: free, glass, ...room(card, k * text), sheet: { x: right - across, y: under, w: across, h: bottom - under } };
  }
  const top = boxOf('d', on).y;
  const card: Box = { x: left, y: under, w: right - left, h: Math.min(240 * text, top - 4 * k - gap - under) };
  // Over the hands, and under the card where that leaves enough; on a small screen the craft is seen behind the controls.
  const y0 = Math.max(under, Math.min(under + 110, dial.y - 160));
  const low = dial.y - y0 < 150;
  const free = { width, height, x0: 0, y0, x1: width, y1: low ? boxOf('main', on).y : dial.y };
  return { form, k, unit, readings, strip, dial, card, notes: card, free, arrow: low ? { ...free, y1: top } : free, glass, ...room(card, k * text), sheet: { x: left, y: under, w: right - left, h: on.height - on.bottom - FLYING * k - gap - under } };
}
