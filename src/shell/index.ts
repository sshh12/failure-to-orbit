/**
 * Public API of src/shell (shell-menu, wave 4.1): the app shell's state machine, the menu over the live scene,
 * the deploy flow with the visible launch queue, and the models behind its screens. docs/handoff/shell-menu.md.
 */
export { createShell, type Shell } from './shell';
export { arrivalShare, ArrivalLine, heroDrawn, type ArrivalState, type AskedHero } from './heroArrival';
export type { BootProgress, BootStep, CalibrationProgressView, ComesIn, FlightEnd, GraphicsChange, GraphicsHost, GraphicsView, HeroArrival, HeroShown, HeroSubject, IdentityHost, SettingsHost, SoundHost, ShellDeps, ShellIntent, ShellKey, ShellKeys, ShellSession, WatchedFrom } from './types';
export { MENU_PREFS_KEY, readPrefs, writePrefs, type MenuPrefs } from './prefs';
export { mapPath, mapWeight, miniMap, siteMapOf, SITE_MAPS_SECTION, type SiteMap, type SiteMapsFile } from './siteMap';
export { SETTINGS_SECTIONS, type SettingsSection } from './settingsView';
export { createShellMachine, DEPLOY_STEPS, HUB_TABS, INITIAL_SHELL_STATE, MAIN_STATES, SIDE_STATES, stateName, transition, type DeployStep, type HubTab, type MainState, type ShellEvent, type ShellMachine, type ShellState, type SideState } from './machine';
export { createSpawnFlow, formatEstimate, ordinal, sameRequest, type RefusalCause, type SpawnFlow, type SpawnPhase } from './spawnFlow';
export { classOutlook, classOutlooks, grantedRequest, launchesPerHour, padHosts, padRows, PAD_CLASSES, recommendedPad, usableClasses, type ClassOutlook, type PadRow, type VehicleFit } from './pads';
export { formatSpan, isNever, retentionSentence, rulesView, type PadsByClass, type RuleHeadline, type RuleLine, type RuleSection, type RulesView } from './rulesView';
export { leaveOutcome, shouldGuardUnload, standsOnItsPad, type LeaveOutcome } from './leaveOutcome';
export { LINK_DOT_CLASS, linkReachable, linkTone, linkWords, type LinkTone } from './link';
export { formatSolarClock, solarViewAt, type SolarView } from './solar';
export { creditEntries } from './screensMore';
export { sitesIn } from './friend';
export { menuLibraryOf, type MenuLibrary, type MenuVehicle } from './library';
export { offeredVehicles, type ModalSpec } from './screens';
export { recoverCard } from './settingsScreen';
export { pageStorage } from './prefs';
export { identityLocked, needsIdentity, newIdentityFlow, type IdentityFlow } from './identity';
export { loadShellFonts, scrimRectsOf, SCRIM_SLOTS, SHELL_COLORS, SHELL_FONTS, type ScrimRect } from './dom/kit';
export type { NumberFormat } from './format';
