import { it } from 'vitest';

/**
 * A test of nothing but how long something takes. Its limit holds on the machine it was set on. A shared CI machine is several times slower
 * from one run to the next, so a time says nothing there: the test is listed there among those that did not run.
 */
export const timed = it.skipIf(process.env.CI);
