/**
 * The way into this program's worker threads: a shard's isolate ("one isolate per
 * worker thread", each with its own definition library), the thread that makes its goals' plans, and the planning endpoint's thread
 * (6.3). The program is one bundle, so a worker thread runs the same file as the process: the role manifest loads this module in
 * every thread, and it does something only in a thread that was started as one of them (`workerData.kind`). The
 * thread's own code is loaded there and nowhere else.
 */
import { isMainThread, workerData } from 'node:worker_threads';

export const ISOLATE_KIND = 'fto-shard-isolate';
/** The planning endpoint's thread (`../api/planThread.ts`, which runs itself in a thread of this kind once it is loaded). */
export const PLAN_THREAD_KIND = 'fto-plan-thread';
/** The thread of the goals' plans (`./planner.ts`). */
export const PLANNER_KIND = 'fto-planner';

const kind = isMainThread ? null : ((workerData as { kind?: string } | null)?.kind ?? null);
if (kind === ISOLATE_KIND) void import('./isolate').then((m) => m.runIsolate());
else if (kind === PLAN_THREAD_KIND) void import('../api/planThread');
else if (kind === PLANNER_KIND) void import('./plannerThread').then((m) => m.runPlanner());
