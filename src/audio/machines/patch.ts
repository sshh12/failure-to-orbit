/**
 * What a machine's sound is made of: a handful of loops, oscillators, filters and gains, each with one value that moves
 * (a loop's rate, an oscillator's or a filter's frequency, a gain). A patch says it without a line of Web Audio, so the
 * same machine plays in the page (voice.ts) and is rendered as plain numbers where there is no page (render.ts).
 */

/** Every value that moves follows the machine with this lag, s: a frame is a step, and steps are heard. */
export const GLIDE = 0.015;

/** Index of a node in its patch. */
export type Node = number;

export type NoiseName = 'white' | 'pink' | 'brown' | 'grains';

/** The samples a loop plays: shared noise, a loop made on the device for this machine alone, or a sound file. */
export type Samples =
  | { from: 'noise'; name: NoiseName }
  | { from: 'made'; key: string; make: (sampleRate: number) => Float32Array }
  | { from: 'asset'; id: string; start: number; seconds: number };

export type FilterShape = 'low' | 'high' | 'band' | 'peak';

export type PatchNode = {
  /** Nodes it hears; always earlier ones. */
  inputs: readonly Node[];
  /** Nodes whose sound is added to the value that moves. */
  movedBy: readonly Node[];
  /** That value until the machine is driven. */
  at: number;
} & (
  | { kind: 'loop'; samples: Samples; /** Where in the loop it begins, 0..1. */ start: number }
  | { kind: 'wave'; /** Strength of each multiple of the frequency; [0] is not used. */ amps: readonly number[]; seed: number }
  | { kind: 'filter'; shape: FilterShape; q: number; peakDb: number }
  | { kind: 'gain' }
);

export interface Patch {
  readonly nodes: readonly PatchNode[];
  /** The node that is the machine's voice. */
  readonly out: Node;
}

/** Where in its turn each multiple of an oscillator begins, rad: all in step they would make one spike. */
export function phasesOf(amps: readonly number[], seed: number): number[] {
  let s = seed;
  return amps.map(() => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (2 * Math.PI * s) / 4294967296;
  });
}

export class PatchBuilder {
  private readonly nodes: PatchNode[] = [];
  private add(node: PatchNode): Node {
    return this.nodes.push(node) - 1;
  }
  /** Moves: the rate, 1 = as recorded. */
  loop(samples: Samples, start = 0, movedBy: Node[] = []): Node {
    return this.add({ kind: 'loop', samples, start, inputs: [], movedBy, at: 1 });
  }
  noise(name: NoiseName, start: number): Node {
    return this.loop({ from: 'noise', name }, start);
  }
  /** Moves: the frequency, Hz. */
  wave(amps: readonly number[], seed = 7, movedBy: Node[] = []): Node {
    return this.add({ kind: 'wave', amps, seed, inputs: [], movedBy, at: 0 });
  }
  /** Moves: the frequency, Hz. `q` is the plain quality factor for every shape. */
  filter(shape: FilterShape, hz: number, input: Node, q = Math.SQRT1_2, peakDb = 0): Node {
    return this.add({ kind: 'filter', shape, q, peakDb, inputs: [input], movedBy: [], at: hz });
  }
  /** Two low-passes one after the other. */
  steepLow(hz: number, input: Node): [Node, Node] {
    const first = this.filter('low', hz, input);
    return [first, this.filter('low', hz, first)];
  }
  /** Moves: the gain. Adds up what it hears. */
  gain(value: number, inputs: Node[], movedBy: Node[] = []): Node {
    return this.add({ kind: 'gain', inputs, movedBy, at: value });
  }
  /** The patch; its voice is the node that was added last. */
  finish(): Patch {
    return { nodes: this.nodes, out: this.nodes.length - 1 };
  }
}
