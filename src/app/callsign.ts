/** A callsign as the account service takes it (server/gate/identity.ts has the last word; whether it is free only the service knows), and a random one to start from. */
export const CALLSIGN_WORDS = '3 to 14 letters, digits and dashes, a letter first';

/** What is wrong with `name` as a callsign, to follow "A callsign is"; null when nothing is. */
export const callsignProblem = (name: string): string | null => (/^[A-Z][A-Z0-9-]{2,13}$/.test(name.trim().toUpperCase()) ? null : CALLSIGN_WORDS);

const BIRDS = ['AVOCET', 'BITTERN', 'CURLEW', 'DUNLIN', 'FULMAR', 'GANNET', 'HERON', 'JACANA', 'KESTREL', 'LAPWING', 'MERLIN', 'OSPREY', 'PETREL', 'PLOVER', 'SISKIN', 'TERN', 'WHIMBREL', 'WREN'];

export const suggestCallsign = (random: () => number): string => `${BIRDS[Math.floor(random() * BIRDS.length)]!}-${100 + Math.floor(random() * 900)}`;
