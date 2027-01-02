/**
 * How the files of the start are cut. Left to itself the bundler gives every set of modules that two entries share a chunk of its own,
 * which for the menu and the program makes some twenty small files that are always wanted together, each a request in the way of the
 * first screen. Here what the menu's two entries run on is one chunk, and what the program runs on beside it another.
 */
import path from 'node:path';

interface Graph {
  getModuleInfo(id: string): { importedIds: readonly string[] } | null;
}

/** In the order they are needed: with a module its bundler takes what that runs on, unless a chunk before has it. */
const CHUNKS: readonly (readonly [name: string, entries: readonly string[]])[] = [
  ['first', ['src/app/main.ts']],
  ['menu', ['src/app/start/menuEntry.ts', 'src/app/start/linkEntry.ts']],
  // (A link to the performance test reports the page before it without the program.)
  ['test', ['src/perf/link.ts']],
  ['game', ['src/app/boot.ts']],
  // (The renderer every start with a menu draws its first picture with.)
  ['picture', ['src/app/litePicture.ts']],
];

/** For the build's `codeSplitting.groups`. */
export function startChunks(repoRoot: string): { name: (id: string, graph: Graph) => string | null; priority: number }[] {
  let chunkOf: Map<string, string | null> | null = null;
  const cut = (graph: Graph): Map<string, string | null> => {
    const out = new Map<string, string | null>();
    for (const [name, entries] of CHUNKS) {
      const open = entries.map((source) => path.join(repoRoot, source).replace(/\\/g, '/'));
      for (const id of open) {
        if (!graph.getModuleInfo(id)) throw new Error(`startChunks: the build has no module ${id}`);
        // (The entries stay chunks of their own, which can be asked for.)
        out.set(id, null);
      }
      while (open.length > 0) {
        for (const id of graph.getModuleInfo(open.pop()!)?.importedIds ?? []) {
          if (out.has(id)) continue;
          out.set(id, name);
          open.push(id);
        }
      }
    }
    return out;
  };
  return CHUNKS.map(([name], i) => ({ name: (id, graph) => ((chunkOf ??= cut(graph)).get(id) === name ? name : null), priority: CHUNKS.length - i }));
}
