/**
 * What the menu itself remembers between visits (review finding 31): the hub's last tab, the Settings section,
 * the start view and the craft's name of the last briefing, the size of the menu and "less motion". Stored per
 * BROWSER PROFILE in `localStorage['fto.menu.v1']`; nothing here is the account's or the universe's.
 *
 * Every access is wrapped: a private window that refuses storage, a full quota or a value someone edited by hand
 * gives "nothing stored" for the fields that cannot be read, and the menu runs on its defaults. A stored value is
 * taken field by field and only when it is one the menu could have written.
 */
import { HUB_TABS, type HubTab } from './machine';
import { SETTINGS_SECTIONS, UI_SCALES, type SettingsSection } from './settingsView';

export const MENU_PREFS_KEY = 'fto.menu.v1';
/** Longest craft name kept, in characters (the briefing field's own limit). */
const NAME_MAX = 32;

export type KeyValueStore = Pick<Storage, 'getItem' | 'setItem'>;

export interface MenuPrefs {
  tab: HubTab;
  section: SettingsSection;
  startView: 'chase' | 'cockpit';
  /** The name typed in the last briefing: a PLAYER'S string, shown only through text nodes. */
  craftName: string;
  uiScale: number;
  /** The player's own choice of "less motion"; absent = the system's preference decides. */
  reducedMotion: boolean;
  /** The player of this browser was offered a recovery code, or has one. */
  codeOffered: boolean;
}

/** The page's own storage, or null where the browser refuses it (reading the property can throw). */
export function pageStorage(): KeyValueStore | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** What is stored, as far as it is valid; an empty object when nothing is or the storage refused. */
export function readPrefs(storage: KeyValueStore | null): Partial<MenuPrefs> {
  if (!storage) return {};
  let doc: unknown;
  try {
    const raw = storage.getItem(MENU_PREFS_KEY);
    if (!raw) return {};
    doc = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof doc !== 'object' || doc === null) return {};
  const d = doc as Record<string, unknown>;
  const out: Partial<MenuPrefs> = {};
  if (typeof d['tab'] === 'string' && (HUB_TABS as readonly string[]).includes(d['tab'])) out.tab = d['tab'] as HubTab;
  if (typeof d['section'] === 'string' && (SETTINGS_SECTIONS as readonly string[]).includes(d['section'])) out.section = d['section'] as SettingsSection;
  if (d['startView'] === 'chase' || d['startView'] === 'cockpit') out.startView = d['startView'];
  if (typeof d['craftName'] === 'string') out.craftName = Array.from(d['craftName']).slice(0, NAME_MAX).join('');
  if (typeof d['uiScale'] === 'number' && UI_SCALES.some((s) => Math.abs(s - (d['uiScale'] as number)) < 1e-6)) out.uiScale = d['uiScale'];
  if (typeof d['reducedMotion'] === 'boolean') out.reducedMotion = d['reducedMotion'];
  if (typeof d['codeOffered'] === 'boolean') out.codeOffered = d['codeOffered'];
  return out;
}

/** Store `prefs` (the whole record). False when the storage refused. */
export function writePrefs(storage: KeyValueStore | null, prefs: Partial<MenuPrefs>): boolean {
  if (!storage) return false;
  try {
    storage.setItem(MENU_PREFS_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}
