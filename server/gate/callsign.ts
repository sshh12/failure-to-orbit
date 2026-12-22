/**
 * WHAT A CALLSIGN MAY BE: 3 to 14 characters of A-Z, 0-9 and '-', the first a letter; no word that reads as the game
 * or its operators speaking; none of a short list of slurs. The list is a door mat, not a filter of language: it holds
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

export type CallsignVerdict = { ok: true; callsign: string } | { ok: false; reason: string };

/** The callsign as it is kept (upper case), or why it cannot be had. That it is free is the account table's to say (unique without regard to case). */
export function checkCallsign(given: string): CallsignVerdict {
  const callsign = given.trim().toUpperCase();
  if (!CALLSIGN.test(callsign)) return { ok: false, reason: 'A callsign has 3 to 14 characters of A-Z, 0-9 and -, the first a letter' };
  const joined = callsign.replace(/-/g, '');
  // (The words: between the hyphens and the name as a whole, each with and without the number at its end.)
  const words = [...callsign.split('-'), joined].flatMap((w) => [w, folded(w), folded(w.replace(/[0-9]+$/, ''))]);
  if (RESERVED.includes(joined) || RESERVED.includes(folded(joined))) return { ok: false, reason: 'That callsign is reserved' };
  if (SLURS.some((s) => folded(joined).includes(s)) || SLUR_WORDS.some((s) => words.includes(s))) return { ok: false, reason: 'That callsign is not allowed here' };
  return { ok: true, callsign };
}
