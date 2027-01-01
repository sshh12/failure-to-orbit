/** WHAT BUTTONS DO: an action of a profile names one of these (`ActionDef.does`). A new one is a file here and a word below. */
import { aim } from './aim';
import { assist } from './assist';
import { catapult, launch } from './catapult';
import { armPort, controlPoint, undock } from './ports';
import { rescue } from './rescue';
import { setPath, setPoint } from './setPoint';
import { abort, stage } from './stack';
import { step, switchOver } from './switch';
import { type ActionHandler, notYet } from './types';
import { use } from './use';
import { wear } from './wear';

const HANDLERS: ReadonlyMap<string, ActionHandler> = new Map([use, switchOver, step, assist, setPoint, setPath, aim, stage, abort, armPort, undock, controlPoint, wear, rescue, catapult, launch].map((h) => [h.does, h]));

/** The handler of a name. One the game does not have yet answers so when it is pressed. */
export const actionOf = (does: string): ActionHandler => HANDLERS.get(does) ?? notYet(does);

export { type ActionContext, type ActionHandler, NOT_YET, type OwnHands } from './types';
