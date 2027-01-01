/** Public API of src/input: the page's input and its hands, the words for what is pressed, the controller of a flown craft, the unload guard. */
export { ACTIONS, AXES, HOLDS, keyCodesOf, keyHelpEntries, keyNames, type ControlNames, type KeyHelpEntry, type PageAction, type PushAxis, type UiAction } from './bindings';
export {
  BROWSER_RESERVED_CODES,
  INPUT_CONTEXTS,
  MENU_ACTIONS,
  MENU_BINDINGS,
  TRANSIT_ACTIONS,
  TRANSIT_BINDINGS,
  contextActionOf,
  keysOfAction,
  validateContextTable,
  type ContextAction,
  type ContextBinding,
  type InputContextName,
  type MenuAction,
  type TransitAction,
} from './contexts';
export { createInputCore, isFlown, LEVER_STEPS, NO_AXES, type FlightInputFrame, type HandSeat, type InputCore } from './inputCore';
export { createInputSystem, type InputSystem, type InputSystemOptions } from './inputSystem';
export { createFlightController, whyNoHold, type FlightController, type FlightControllerOptions } from './flightController';
export { installUnloadGuard } from './unloadGuard';
