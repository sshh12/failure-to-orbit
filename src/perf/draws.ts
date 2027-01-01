/** Counting what a renderer that keeps no count of its own asks of the graphics card: for a few frames after a scene was measured, never while. */

export interface Counted {
  draws: number;
  /** Of lists of triangles whose length the page knows; what the card decides for itself is not in it. */
  triangles: number;
}

const DIRECT = ['draw', 'drawIndexed'] as const;
const INDIRECT = ['drawIndirect', 'drawIndexedIndirect'] as const;

/** Counts from now until the answer is called; null where the browser has nothing to count with. */
export function countDraws(): (() => Counted) | null {
  if (typeof GPURenderPassEncoder === 'undefined') return null;
  const pass = GPURenderPassEncoder.prototype as unknown as Record<string, (...args: number[]) => void>;
  const sum: Counted = { draws: 0, triangles: 0 };
  const before = [...DIRECT, ...INDIRECT].map((name) => [name, pass[name]!] as const);
  for (const [name, call] of before) {
    const known = (DIRECT as readonly string[]).includes(name);
    pass[name] = function (this: unknown, ...args: number[]): void {
      sum.draws++;
      if (known) sum.triangles += (args[0]! / 3) * (args[1] ?? 1);
      call.apply(this, args);
    };
  }
  return () => {
    for (const [name, call] of before) pass[name] = call;
    return sum;
  };
}

/** Programs built on a device from now on: how many since `reset`, how long until the last of them stood, and the longest, ms. */
export function watchPipelines(device: GPUDevice): { reset(): void; read(): [count: number, ms: number, longest: number]; stop(): void } {
  let count = 0;
  let from = 0;
  let to = 0;
  let longest = 0;
  let turn = 0;
  const built = (began: number, mine: number): void => {
    if (mine !== turn) return;
    to = performance.now();
    longest = Math.max(longest, to - began);
  };
  const begin = (): [number, number] => {
    const t = performance.now();
    if (count++ === 0) from = to = t;
    return [t, turn];
  };
  const own = device as unknown as Record<string, unknown>;
  const names = ['createRenderPipeline', 'createComputePipeline', 'createRenderPipelineAsync', 'createComputePipelineAsync'] as const;
  for (const name of names) {
    const call = (device[name] as (d: unknown) => unknown).bind(device);
    own[name] = (descriptor: unknown): unknown => {
      const [t, mine] = begin();
      const made = call(descriptor);
      if (made instanceof Promise) made.then(() => built(t, mine), () => built(t, mine));
      else built(t, mine);
      return made;
    };
  }
  return {
    reset() {
      turn++;
      count = longest = from = to = 0;
    },
    read: () => [count, Math.round(to - from), Math.round(longest)],
    stop() {
      for (const name of names) delete own[name];
    },
  };
}
