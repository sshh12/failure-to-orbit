/**
 * Public API of src/ui (flight-ui package): HUD, navball renderer, MFD painter, shared display models and
 * formatters.  */
export { createHud, HUD_OBSTACLE_SELECTOR, HUD_TEXT_HZ, type HudFailureAction, type HudImpl, type HudKeyHelpEntry, type HudLoss, type HudOptions, towerArmed } from './hud/hud';
export type { PlaceView } from './hud/place';
export { createGuideCard, type GuideAutopilotView, type GuideCard, type GuideCardOptions, type GuideCardView, type GuideGoal, type GuideGoalStep } from './hud/guide';
export { createDockingCard, type DockingCard, type DockingCardView, type DockingRow } from './hud/docking';
export { createFriendsHud, type EdgeArrowView, type FeedLineView, type FriendsHud, type FriendsHudOptions, type FriendsView, type PhrasesView, type PilotRowView, type PlatesView, type PlateView, type PromptView, type TargetView, type TimeChipView } from './hud/friends';
export { INTERACTIVE_ATTR } from './hud/dom';
export { type SheetAct } from './hud/layouts/phone';
export { INSTRUMENTS, readInstruments, type Instrument, type InstrumentContext, type Reading } from './hud/registry';
export { createGlass, type Glass, type GlassView, type GripView, type RingView } from './touch/layer';
export { springReach } from './touch/controls';
export { formOf, placeGlass, type GlassItem, type PlacedItem } from './touch/place';
export type { LeverView } from './touch/controls';
export { createHolding, type Holding } from './touch/holding';
export { noSecondTap } from './touch/second';
export { createNavballRenderer, markerInstances, NAVBALL_FORMAT, NAVBALL_TEXTURE_SIZE, type MarkerInstance, type NavballRendererImpl, type NavballRendererOptions } from './navball/navballRenderer';
export {
  BALL_RADIUS_FRACTION,
  ballDirectionHorizon,
  ballDirectionVes,
  ballTextureUv,
  limbFade,
  MARKER_HALF_SIZE,
  pitchHeadingOf,
  projectMarker,
  type ProjectedMarker,
} from './navball/navballMath';
export { buildMfdPage, createMfdPainter, MFD_PAGES, type MfdPageModel, type BodyAlbedoMap, type MfdPainterOptions, type MfdRow } from './mfd/mfdPainter';
export * from './format';
export * from './model';
export { drawIcon, MARKER_COLORS, MARKER_ICONS, STAGE_ICONS, stageIconFor, svgIcon, type IconDef } from './icons';
