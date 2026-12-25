/** Microtask hops after which the promise jobs that were due are taken for run: a chain of continuations that deep is waited for whole. */
const HOPS = 24;

/** Calls `then` when the promise jobs that are due now have run, in this same task: where a piece of work has ended that goes on in promises. */
export function afterJobs(then: () => void): void {
  let hops = HOPS;
  const hop = (): void => {
    if (--hops > 0) queueMicrotask(hop);
    else then();
  };
  queueMicrotask(hop);
}
