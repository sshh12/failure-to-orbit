/**
 * WHAT A PLAN IS MADE OF. A leg says whether it can be flown from a state, what it will cost and where it ends, and flies. A new kind
 * is one file here and one line below; its sentences stand in its file.
 */
import type { LegModel } from '@/core/contracts/plan';
import { approachAxis } from './approach-axis';
import { ascend } from './ascend';
import { berth } from './berth';
import { brake } from './brake';
import { burn } from './burn';
import { castOff } from './cast-off';
import { catapult } from './catapult';
import { chutes } from './chutes';
import { clearOff } from './clear-off';
import { closeIn } from './close-in';
import { coast } from './coast';
import { configure } from './configure';
import { cruise } from './cruise';
import { dock } from './dock';
import { drive } from './drive';
import { entry } from './entry';
import { final } from './final';
import { home } from './home';
import { liftLoad } from './lift-load';
import { park } from './park';
import { pump } from './pump';
import { setDown } from './set-down';
import { steam } from './steam';
import { takeoff } from './takeoff';
import { touch } from './touch';
import { touchdown } from './touchdown';
import { unload } from './unload';
import { waitFor } from './wait-for';

export type LegTable = ReadonlyMap<string, LegModel>;

export const LEGS: LegTable = new Map(
  [
    waitFor,
    configure,
    ascend,
    coast,
    burn,
    closeIn,
    clearOff,
    approachAxis,
    dock,
    brake,
    touchdown,
    entry,
    chutes,
    takeoff,
    catapult,
    cruise,
    final,
    touch,
    drive,
    park,
    castOff,
    steam,
    berth,
    unload,
    liftLoad,
    setDown,
    pump,
    home,
  ].map((leg) => [leg.kind, leg]),
);
