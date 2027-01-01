/**
 * WHO LOOKS LIKE WHAT: `data/defs/render/people.json`. What somebody wears is told by their suit; how broad they are and the colours of
 * their skin and cloth come from their id, so everybody sees the same person everywhere, or from their `look` where it names one.
 */
import type { GearDef } from '@/core/contracts/person';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import { is, isObject, listOf, positive, record, share, text } from '@/core/defs/formFields';
import { hashText } from '@/core/defs/hash';
import { hash4 } from '@/core/math/hash';
import type { Vec3Tuple } from '@/core/math/vec3';
import people from '../../../data/defs/render/people.json';
import type { Piece } from './human';

/** How the kit piece of a person is made, what each of its faces is drawn with, and the colours its cloth comes in. */
export interface Outfit {
  id: string;
  wear: string;
  faces: Readonly<Record<string, string>>;
  cloth: readonly Tone[];
}
export interface Tone {
  id: string;
  /** Linear: a factor for the colour of the material. */
  color: Vec3Tuple;
}
export interface Build {
  id: string;
  girth: number;
}
export interface Wardrobe {
  builds: readonly Build[];
  skin: readonly Tone[];
  /** Every colour of cloth, whichever outfit comes in it. */
  cloth: readonly Tone[];
  /** Without a suit, by the `look` of a suit, and in a suit that nobody has described. */
  clothes: Outfit;
  suits: ReadonlyMap<string, Outfit>;
  other: Outfit;
}
export interface Looks {
  outfit: Outfit;
  girth: number;
  skin: Vec3Tuple;
  cloth: Vec3Tuple;
}

const TONE = record({ id: text, color: listOf(share, 3, 3) });
const words = is((x) => isObject(x) && Object.values(x).every((v) => typeof v === 'string' && v !== ''), 'words by name');
const PEOPLE = record({
  builds: listOf(record({ id: text, girth: positive }), 1), skin: listOf(TONE, 1), cloth: listOf(TONE, 1), clothes: text,
  suits: is((x) => words(x, '') === null && Object.keys(x as object).length > 0, 'an outfit for at least one suit'),
  outfits: (x, at) => {
    if (!isObject(x)) return `"${at}" must be an object`;
    for (const [id, outfit] of Object.entries(x)) {
      const wrong = record({ wear: text, faces: words, cloth: listOf(text, 1) })(outfit, `${at}.${id}`);
      if (wrong !== null) return wrong;
    }
    return null;
  },
});

/** The file as it is used. Throws with the place of what is wrong in it. */
export function readWardrobe(content: unknown): Wardrobe {
  const stated = isObject(content) ? Object.fromEntries(Object.entries(content).filter(([k]) => !k.startsWith('$'))) : content;
  const wrong = PEOPLE(stated, '');
  if (wrong !== null) throw new Error(`people.json: ${wrong}`);
  const { builds, skin, cloth, clothes, suits, outfits } = stated as {
    builds: Build[]; skin: Tone[]; cloth: Tone[]; clothes: string; suits: Record<string, string>; outfits: Record<string, { wear: string; faces: Record<string, string>; cloth: string[] }>;
  };
  const colour = (outfit: string, id: string): Tone => {
    const tone = cloth.find((c) => c.id === id);
    if (tone === undefined) throw new Error(`people.json: "outfits.${outfit}.cloth" names "${id}", which is no colour of cloth`);
    return tone;
  };
  const made = new Map(Object.entries(outfits).map(([id, o]): [string, Outfit] => [id, { id, wear: o.wear, faces: o.faces, cloth: o.cloth.map((c) => colour(id, c)) }]));
  const outfit = (at: string, id: string): Outfit => {
    const found = made.get(id);
    if (found === undefined) throw new Error(`people.json: "${at}" names "${id}", which is no outfit`);
    return found;
  };
  const worn = new Map(Object.entries(suits).map(([look, id]): [string, Outfit] => [look, outfit(`suits.${look}`, id)]));
  return { builds, skin, cloth, clothes: outfit('clothes', clothes), suits: worn, other: [...worn.values()][0]! };
}

/** Part of the program, as the materials are: a renderer needs it before the definitions are there. */
export const WARDROBE: Wardrobe = readWardrobe(people);

/** One number of 32 bits for an id: the same wherever somebody is seen. */
export const seedOf = (id: string): number => parseInt(hashText(id).slice(0, 8), 16) | 0;

/** What somebody has on. */
export function outfitOf(suit: string | null, gear: Readonly<Record<string, GearDef>> | undefined): Outfit {
  if (suit === null) return WARDROBE.clothes;
  const def = gear?.[suit];
  return WARDROBE.suits.get(def?.kind === 'suit' ? def.look : suit) ?? WARDROBE.other;
}

/** All of somebody that their id and their `look` decide: `build`, `skin` and `cloth` name an entry of the lists. */
export function looksOf({ id, look, suit }: Pick<PersonSnapshot, 'id' | 'look' | 'suit'>, gear: Readonly<Record<string, GearDef>> | undefined): Looks {
  const { builds, skin, cloth } = WARDROBE;
  const outfit = outfitOf(suit, gear), seed = seedOf(id);
  const pick = <T extends { id: string }>(named: string | undefined, all: readonly T[], some: readonly T[], k: number): T => all.find((x) => x.id === named) ?? some[(hash4(seed, k, 2, 7) >>> 8) % some.length]!;
  return {
    outfit,
    girth: pick(look.build, builds, builds, 0).girth,
    skin: pick(look.skin, skin, skin, 1).color,
    cloth: pick(look.cloth, cloth, outfit.cloth, 2).color,
  };
}

/** How wide a piece is against that of the middle build, across its length: the trunk all of it, limbs half; heads, hands, boots and packs are alike. */
export function girthOf(piece: Piece, girth: number): number {
  if (piece === 'hips' || piece === 'chest') return girth;
  return /^(arm|fore|thigh|shin)/.test(piece) ? 1 + (girth - 1) / 2 : 1;
}
