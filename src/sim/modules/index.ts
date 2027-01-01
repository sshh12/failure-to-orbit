/**
 * Every kind of part module, IN THE ORDER A STEP CALLS THEM. A new kind is a file beside this one and its line here, at the end
 * unless it must act before another (./registry.ts). The compiler holds the list against the contract's (`ModuleKinds`).
 */
import type { ModuleType } from '@/core/contracts/modules';
import { air } from './air';
import { airEngine } from './airEngine';
import { antenna } from './antenna';
import { battery } from './battery';
import { catapult } from './catapult';
import { command } from './command';
import { decoupler } from './decoupler';
import { disc } from './disc';
import { dockingPort } from './dockingPort';
import { drive } from './drive';
import { engine } from './engine';
import { fairing } from './fairing';
import { fender } from './fender';
import { generator } from './generator';
import { heatShield } from './heatShield';
import { hook } from './hook';
import { hull } from './hull';
import { latch } from './latch';
import { launchBar } from './launchBar';
import { launchClamp } from './launchClamp';
import { legs } from './legs';
import { les } from './les';
import { light } from './light';
import { line } from './line';
import { load } from './load';
import { pad } from './pad';
import { parachute } from './parachute';
import { rcs } from './rcs';
import { reactionWheel } from './reactionWheel';
import { rudder } from './rudder';
import { screw } from './screw';
import { stand } from './stand';
import { surface } from './surface';
import { valve } from './valve';
import { wheels } from './wheels';
import { wire } from './wire';
import type { KindOf } from './kind';
import { registerKinds } from './registry';

// (What `fit` returns is between a kind and the registry.)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const MODULE_KINDS: { readonly [K in ModuleType]: KindOf<K, any> } = {
  command,
  engine,
  reactionWheel,
  rcs,
  decoupler,
  fairing,
  launchClamp,
  les,
  legs,
  parachute,
  heatShield,
  light,
  antenna,
  dockingPort,
  wheels,
  surface,
  airEngine,
  disc,
  hull,
  screw,
  rudder,
  fender,
  line,
  hook,
  wire,
  catapult,
  launchBar,
  drive,
  latch,
  pad,
  stand,
  battery,
  generator,
  load,
  air,
  valve,
};
registerKinds(Object.values(MODULE_KINDS));

export * from './registry';
