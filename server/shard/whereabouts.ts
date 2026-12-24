/**
 * WHERE AN ISOLATE STANDS THAT SAYS NOTHING: its stack and what its shard was at, asked by the process's thread of one whose own
 * thread is held, before the process is ended for it (`watchIsolate`, ../roles/game.ts). It costs nothing until it is asked.
 *
 * It goes through the inspector, which has the running code evaluate one expression between two of its instructions, in a loop
 * as in a blocking wait. The thread is never PAUSED: a paused one keeps `process.exit` from ending the process.
 */
import { Session } from 'node:inspector';

/** What the isolate leaves for the expression to call. */
const TOLD_BY = '__ftoWhereabouts';
const FRAMES = 40;

export interface Whereabouts {
  /** What the isolate itself says of it (`tellWhereabouts`); null: it left nothing to ask. */
  at: Record<string, unknown> | null;
  /** The innermost call first. */
  stack: string[];
}

/** The isolate's side: `of` is called while it stands wherever it stands, so it reads and changes nothing. */
export function tellWhereabouts(of: () => Record<string, unknown>): void {
  (globalThis as Record<string, unknown>)[TOLD_BY] = of;
}

const EXPRESSION = `(() => {
  const most = Error.stackTraceLimit;
  Error.stackTraceLimit = ${FRAMES};
  const stack = String(new Error().stack);
  Error.stackTraceLimit = most;
  let at = null;
  try { at = globalThis.${TOLD_BY}?.() ?? null; } catch (e) { at = { error: String(e) }; }
  return JSON.stringify({ at, stack });
})()`;

/** `at f (file:///app/server/main.mjs:12:3)` as `f main.mjs:12:3`. */
const frame = (line: string): string => line.trim().replace(/^at /, '').replace(/\((?:.*[\\/])?([^\\/]*)\)$/, '$1');

/** The answer of the worker thread `threadId`; null when it gave none within `withinMs` (it is held outside JavaScript, or gone). Never rejects. */
export function whereIs(threadId: number, withinMs: number): Promise<Whereabouts | null> {
  return new Promise((resolve) => {
    const session = new Session();
    const timer = setTimeout(() => done(null), withinMs);
    function done(answer: Whereabouts | null): void {
      clearTimeout(timer);
      try {
        session.disconnect();
      } catch {
        // (It was never connected.)
      }
      resolve(answer);
    }
    try {
      session.connect();
      session.on('NodeWorker.attachedToWorker', ({ params }) => {
        if (!params.workerInfo.title.startsWith(`[worker ${threadId}]`)) return;
        session.post('NodeWorker.sendMessageToWorker', { sessionId: params.sessionId, message: JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: EXPRESSION, returnByValue: true } }) });
      });
      session.on('NodeWorker.receivedMessageFromWorker', ({ params }) => {
        try {
          const { at, stack } = JSON.parse((JSON.parse(params.message) as { result: { result: { value: string } } }).result.result.value) as { at: Whereabouts['at']; stack: string };
          // (Without the expression's own frames.)
          done({ at, stack: stack.split('\n').slice(1).filter((l) => !l.includes('<anonymous>:')).map(frame) });
        } catch {
          done(null);
        }
      });
      session.post('NodeWorker.enable', { waitForDebuggerOnStart: false }, (e) => {
        if (e) done(null);
      });
    } catch {
      done(null);
    }
  });
}
