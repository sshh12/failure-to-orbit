/**
 * WHAT A PLAYER MAY CALL HERSELF AND HER SHIP, since every other player reads both. A callsign: 3 to 14 characters of A-Z,
 * 0-9 and '-', the first a letter; no word that reads as the game or its operators speaking; none of a short list of
 * slurs. A ship's name: the same characters in either case, with single spaces between words, under the same lists. The list is a door mat, not a filter of language: it holds
 * the plain spellings and the digits people write for letters, and errs towards letting a name pass.
 */
const CALLSIGN = /^[A-Z][A-Z0-9-]{2,13}$/;
const RESERVED = ['ADMIN', 'ADMINISTRATOR', 'MOD', 'MODERATOR', 'OPERATOR', 'SERVER', 'SYSTEM', 'SUPPORT', 'STAFF', 'OFFICIAL', 'FTO', 'FAILURE', 'CAPCOM', 'MISSIONCONTROL', 'NULL', 'UNDEFINED', 'ANONYMOUS'];
/** Refused wherever they stand in a name. */
const SLURS = ['NIGGER', 'NIGGA', 'FAGGOT', 'TRANNY', 'WETBACK', 'TOWELHEAD', 'SANDNIG', 'RETARD', 'HITLER', 'SIEGHEIL', 'RAPIST', 'PEDOPHIL', 'FUCK'];
/** Refused as a word of their own only: each is a part of ordinary names or words. */
const SLUR_WORDS = ['FAG', 'FAGS', 'KIKE', 'KIKES', 'SPIC', 'SPICS', 'CHINK', 'CHINKS', 'GOOK', 'GOOKS', 'COON', 'COONS', 'PAKI', 'PAKIS', 'DYKE', 'DYKES', 'CUNT', 'CUNTS', 'NAZI', 'NAZIS', 'RAPE', 'KKK'];
const LETTER_OF: Record<string, string> = { '0': 'O', '1': 'I', '3': 'E', '4': 'A', '5': 'S', '7': 'T', '8': 'B', '9': 'G' };

/** Digits as the letters they stand for, and a letter written three times or more as two. */
const folded = (s: string): string => s.replace(/[0-9]/g, (d) => LETTER_OF[d] ?? '').replace(/(.)\1{2,}/g, '$1$1');

/** Whether a name, given as its words and as one, holds a slur. */
function slurIn(words: string[], joined: string): boolean {
  // (Each word with and without the number at its end.)
  const all = [...words, joined].flatMap((w) => [w, folded(w), folded(w.replace(/[0-9]+$/, ''))]);
  return SLURS.some((s) => folded(joined).includes(s)) || SLUR_WORDS.some((s) => all.includes(s));
}
const reserved = (word: string): boolean => RESERVED.includes(word) || RESERVED.includes(folded(word));

export type CallsignVerdict = { ok: true; callsign: string } | { ok: false; reason: string };

/** The callsign as it is kept (upper case), or why it cannot be had. That it is free is the account table's to say (unique without regard to case). */
export function checkCallsign(given: string): CallsignVerdict {
  const callsign = given.trim().toUpperCase();
  if (!CALLSIGN.test(callsign)) return { ok: false, reason: 'A callsign has 3 to 14 characters of A-Z, 0-9 and -, the first a letter' };
  const joined = callsign.replace(/-/g, '');
  if (reserved(joined)) return { ok: false, reason: 'That callsign is reserved' };
  if (slurIn(callsign.split('-'), joined)) return { ok: false, reason: 'That callsign is not allowed here' };
  return { ok: true, callsign };
}

const SHIP_NAME = /^[A-Za-z][A-Za-z0-9-]*(?: [A-Za-z0-9-]+)*$/;
const SHIP_NAME_MAX = 32;

/** Why a ship may not have this name, in the player's words; null: it may. */
export function shipNameRefusal(name: string): string | null {
  if (name.length > SHIP_NAME_MAX || !SHIP_NAME.test(name)) return `A ship's name has up to ${SHIP_NAME_MAX} characters: letters from A to Z, digits, hyphens and single spaces, a letter first`;
  const words = name.toUpperCase().split(/[ -]/);
  const joined = words.join('');
  // (A sentence is the game's when it begins as the game would.)
  if (reserved(joined) || reserved(words[0]!)) return 'That ship name reads as the game speaking: choose another';
  return slurIn(words, joined) ? 'That ship name is not allowed here' : null;
}
