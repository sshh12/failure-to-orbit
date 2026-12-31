/**
 * THE PLANNING WORKER'S ENTRY: a dedicated worker that answers `PlanRequest`s with
 * `computePlan`. The page starts it (`startWorker`, src/core/pageWorker.ts) and hands it to
 * `workerProvider`. Everything it does is `servePlanning` (providers.ts), which the Node suites run in process.
 */
import { workerArrived } from '@/core/pageWorker';
import { servePlanning, type PlanWorkerScope } from './providers';

workerArrived();
servePlanning(self as unknown as PlanWorkerScope, () => performance.now());
