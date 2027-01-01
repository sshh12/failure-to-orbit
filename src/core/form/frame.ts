import type { FrameRef } from '../contracts/frames';

/** Whether two are the same place to stand in: one part (and one piece of it that a joint moves), or one body. */
export function sameFrame(a: FrameRef, b: FrameRef): boolean {
  if (a.kind === 'part') return b.kind === 'part' && a.craft === b.craft && a.part === b.part && (a.joint ?? '') === (b.joint ?? '');
  return a.kind === b.kind && a.body === (b as { body: string }).body;
}
