/**
 * THE PLANNING WORKER'S ENTRY: a dedicated worker that answers `PlanRequest`s with
 * `computePlan`. The page makes it with
 * `new Worker(new URL('@/client/planning/worker.ts', import.meta.url), { type: 'module' })` and hands it to
 * `workerProvider`. Everything it does is `servePlanning` (providers.ts), which the Node suites run in process.
 */
import { servePlanning, type PlanWorkerScope } from './providers';

servePlanning(self as unknown as PlanWorkerScope, () => performance.now());
