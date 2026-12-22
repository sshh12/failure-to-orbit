/**
 * Planning for a network session: the three providers, the chooser and the service. THE REQUEST
 * AS DATA AND THE ONE COMPUTATION ARE THE SIMULATION'S (src/sim/nav/planRequest.ts, planCompute.ts: the client's
 * providers and the API's endpoint of server/ call the same pure functions; the lead's decision on request
 * lead-17) and are imported from there, not through this module.
 */
export { choosePlanning, isWeak, PlanEstimator, type ChooserInput, type PlanningChoice } from './chooser';
export {
  endpointProvider,
  httpPlanningEndpoint,
  inProcessEndpoint,
  inProcessProvider,
  planBodiesOf,
  PLANNING_PATH,
  PlanningHandler,
  PlanningUnavailable,
  servePlanning,
  systemOfBodies,
  workerProvider,
  type PlanAnswer,
  type PlanBodies,
  type PlanningEndpoint,
  type PlanningHandlerStats,
  type PlanningProvider,
  type PlanWorkerIn,
  type PlanWorkerOut,
  type PlanWorkerScope,
} from './providers';
export { createClientPlanning, superseded, type ClientPlanning, type ClientPlanningOptions, type PlanningSource, type PlanningStats } from './service';
