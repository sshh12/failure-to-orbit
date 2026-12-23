/**
 * The tile sets of `sets` that this reader has in another bake than the server stands on (`StatusDocument.tiles`), or
 * that the server does not have: over those a ship would meet ground its pilot does not see. Empty: the ground is one.
 */
export async function otherGround(stated: Readonly<Record<string, string>>, sets: readonly string[], bakeOf: (set: string) => Promise<string | null>): Promise<string[]> {
  const own = await Promise.all(sets.map(bakeOf));
  return sets.filter((set, i) => stated[set] !== own[i]);
}
