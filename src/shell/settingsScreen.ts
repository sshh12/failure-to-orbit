/**
 * Settings (frontend-ux 5.14, 9.6; review A16 and finding 31): a list of what can be set, and one page per part.
 *
 *   Graphics   the profile as chosen for THIS machine (the adapter named, when it was calibrated, what has changed
 *              since, which settings are the player's own), the preset, the resolution and every declared setting
 *              with its levels and the time each level costs (the strip under the scene), the estimated frame
 *              against the budget, and the calibration with what a run does and how long it takes. A change is
 *              applied to the scene behind the menu as the renderer applies it (at the next frame, or under its
 *              one-second fade) and the screen says so. The numbers are capability-settings' model
 *              (`GraphicsHost`); none is computed here.
 *   Display    the size of the menu, less motion, fullscreen and keyboard, the view a flight starts in: the
 *              menu's own, kept in this browser (prefs.ts).
 *   Controls   the keys' reference.
 *   Callsign   who the player is here, and the recovery code's way in.
 *   Sound      the volume and mute.
 *
 * A value is changed with LEFT and RIGHT (with the mouse: its arrows, or a level of the strip); Enter on a value
 * steps up and starts over.
 */
import { byHand, hasKeys } from './dom/hands';
import { el, focusable, playerText, scrollBox, setText } from './dom/kit';
import { button, NAME_MAX, readout, row, titles, type ModalSpec, type PromptEntry, type ScreenCtx, type ScreenView } from './screens';
import { calibrationWords, changeWords, graphicsRows, isCurrent, levelCells, lowestChange, profileWords, restartsView, ROW_PRESET, stepChange, UI_SCALES, type SettingsSection, type ValueRow } from './settingsView';
import type { GraphicsChange, GraphicsHost, IdentityHost, SoundHost } from './types';

export interface SettingsExtras {
  /** The page that is open; null = the list. */
  section: SettingsSection | null;
  /** The page that was open last (the list's focus rests on its row). */
  last: SettingsSection | null;
  open(section: SettingsSection | null): void;
  openControls(): void;
  /** Begin the calibration (the shell holds the menu while it runs and shows its outcome). */
  calibrate(): void;
  /** To the choice of a callsign (the first Play's screen). */
  chooseCallsign(): void;
  /**
   * The account has a NEW recovery code (the typed one was used up by a recovery, or the player asked for a new
   * one): the shell shows it through the recovery screen and holds the menu until it is confirmed as saved. Null:
   * the account was recovered and its new code did not arrive.
   */
  showNewCode(recoveryCode: string | null, why: 'recovered' | 'renewed'): void;
  /** A wall time as a date and time in the player's own zone. */
  formatWallDate(wallMs: number): string;
  /** True when the menu is over a flight (the flight menu's Settings): the flight is the scene behind. */
  inFlight: boolean;
}

/** A row whose value changes with left and right: its arrows are the mouse's way. */
interface ValueParts {
  row: HTMLButtonElement;
  value: HTMLElement;
  caption: HTMLElement;
  lower: HTMLElement;
  raise: HTMLElement;
  mark: HTMLElement;
}

type ValueState = Pick<ValueRow, 'value' | 'caption' | 'canLower' | 'canRaise' | 'own'>;

function valueRow(id: string, label: string, onStep: (dir: -1 | 1) => void, onEnter: () => void): ValueParts {
  const r = focusable(el('button', 'sh-row sh-valuerow'), id, onEnter);
  const mark = el('span', 'sh-mark sh-none');
  const caption = el('span', 'sh-row-sub', '');
  const value = el('span', 'sh-value', '');
  const arrow = (dir: -1 | 1): HTMLElement => {
    const a = el('span', 'sh-arrow', dir < 0 ? '◂' : '▸');
    a.setAttribute('role', 'button');
    a.setAttribute('aria-label', dir < 0 ? `${label}: lower` : `${label}: higher`);
    a.addEventListener('click', (ev) => {
      // The arrow's own step: the row under it does not also take the click.
      ev.preventDefault();
      ev.stopPropagation();
      if (a.dataset['off'] !== 'true') onStep(dir);
    });
    return a;
  };
  const lower = arrow(-1);
  const raise = arrow(1);
  r.append(mark, el('span', 'sh-row-main', el('span', 'sh-clip', label), caption), el('span', 'sh-row-right sh-stepper', lower, value, raise));
  return { row: r, value, caption, lower, raise, mark };
}

function paint(p: ValueParts, v: ValueState): void {
  setText(p.value, v.value);
  setText(p.caption, v.caption);
  p.caption.hidden = v.caption === '';
  p.lower.dataset['off'] = String(!v.canLower);
  p.raise.dataset['off'] = String(!v.canRaise);
  p.mark.className = `sh-mark ${v.own ? 'sh-own' : 'sh-none'}`;
}

/** The id of the row that has the focus, without its prefix; null when the focus is elsewhere. */
function focusedValue(known: (id: string) => boolean): string | null {
  const id = document.activeElement instanceof HTMLElement ? (document.activeElement.dataset['focus'] ?? '') : '';
  return id.startsWith('set-') && known(id.slice(4)) ? id.slice(4) : null;
}

const back = (ctx: ScreenCtx, x: SettingsExtras): HTMLButtonElement => button('set-back', 'Settings', () => x.open(null), ctx.deps.keys.label('Escape'));
const heroOf = (x: SettingsExtras, hub: 'earth' | 'turntable'): ScreenView['hero'] => () => ({ subject: x.inFlight ? 'flight' : hub });
const barOf = (ctx: ScreenCtx): ScreenView['bar'] => (ctx.state.main === 'hub' ? 'tabs' : 'none');

// ---------------------------------------------------------------------------------------------- the list

function listScreen(ctx: ScreenCtx, x: SettingsExtras): ScreenView {
  const { deps } = ctx;
  const g = deps.settings?.graphics ?? null;
  const list = el('div', 'sh-list');
  const graphics = row('sec-graphics', 'sh-none', 'Graphics', g ? '' : 'Not available here', '', '', () => x.open('graphics'), g === null);
  const display = row('sec-display', 'sh-none', 'Display', byHand() ? 'The size of the menu, motion, where a flight starts' : 'The size of the menu, motion, fullscreen, where a flight starts', '', 'menu', () => x.open('display'));
  const controls = row('sec-controls', 'sh-none', 'Controls', 'Every key of the flight and of the menu', null, null, () => x.openControls());
  const callsign = row('sec-callsign', 'sh-none', 'Callsign', 'Who you are here, and the recovery code', '', null, () => x.open('callsign'));
  const test = row('sec-performance', 'sh-none', 'Performance test', '', '', null, () => deps.settings?.performance?.open(), true);
  const sound = row('sec-sound', 'sh-none', 'Sound', 'How loud the game is', '', null, () => x.open('sound'));
  // (Fingers have no keys to look up, and no room for a tab of credits.)
  const credits = byHand() && ctx.state.main === 'hub' ? row('sec-credits', 'sh-none', 'Credits', 'The data, sound and type this game is made with', null, null, () => ctx.send({ type: 'tab', tab: 'credits' })).row : null;
  list.append(graphics.row, test.row, display.row, sound.row, ...(hasKeys() ? [controls.row] : []), callsign.row, ...(credits ? [credits] : []));
  const main = el('div', 'sh-rail-body', titles('Settings', 'Kept in this browser'), scrollBox('settings', list));
  const live = (): void => {
    if (g) {
      const w = profileWords(g.view(), g, x.formatWallDate);
      setText(graphics.sub, w.kicker);
      setText(graphics.value, w.headline);
      setText(graphics.caption, g.overrides().length > 0 ? 'your own' : g.origin() === 'calibration' ? 'calibrated' : g.calibration.shots.length > 0 ? 'not calibrated' : '');
    }
    const p = deps.settings?.performance;
    const no = p ? p.unavailable() : 'When the game has loaded';
    setText(test.sub, no ?? 'How this device draws the game, and what to change');
    test.row.setAttribute('aria-disabled', String(no !== null));
    setText(display.value, `${Math.round(ctx.scale * 100)} %`);
    setText(sound.value, deps.settings ? soundWords(deps.settings.sound) : '');
    const name = deps.identity?.callsign() ?? null;
    if (callsign.value.dataset['name'] !== (name ?? '')) {
      callsign.value.dataset['name'] = name ?? '';
      callsign.value.replaceChildren(name !== null ? playerText(name, NAME_MAX) : 'None yet');
    }
  };
  live();
  const remembered = x.last !== null && (x.last !== 'graphics' || g !== null) && x.last !== 'controls' ? `sec-${x.last}` : null;
  return { main, chrome: 'frame', bar: barOf(ctx), prompts: () => [{ action: 'menu:activate', text: 'Open' }, { action: 'menu:back', text: 'Back' }], focus: remembered ?? (g ? 'sec-graphics' : 'sec-display'), hero: heroOf(x, 'earth'), live };
}

// ---------------------------------------------------------------------------------------------- graphics

function graphicsScreen(ctx: ScreenCtx, x: SettingsExtras, g: GraphicsHost): ScreenView {
  const { deps } = ctx;
  const fmt = deps.format;
  let focusRow: string = ROW_PRESET;
  /** Changes the renderer has not finished applying. */
  let busy = 0;

  const kicker = el('div', 'sh-label sh-accent', '');
  const headline = el('div', 'sh-num sh-profile', '');
  const line = el('p', 'sh-body sh-dim', '');
  const notices = el('div', 'sh-group');
  const profile = el('div', 'sh-group', kicker, headline, line, notices);
  profile.dataset['testid'] = 'graphics-profile';
  const list = el('div', 'sh-list');
  const parts = new Map<string, ValueParts>();
  const estimateText = el('span', 'sh-num', '');
  const estimateFill = el('i', '');
  const estimateBar = el('div', 'sh-bar sh-estimate', estimateFill);
  const working = el('span', 'sh-label sh-accent', '');
  working.dataset['testid'] = 'graphics-working';
  const estimate = el('div', 'sh-stagecell sh-estimate-cell', el('span', 'sh-label', 'Estimated, a frame'), estimateText, estimateBar, working);
  estimate.dataset['testid'] = 'graphics-estimate';
  const cellsBox = el('div', 'sh-cells');
  // (Under fingers the picture has no room for it: it heads the list.)
  const strip = el('div', 'sh-strip', byHand() ? null : estimate, cellsBox);
  strip.dataset['occupy'] = 'bottom';
  strip.dataset['testid'] = 'level-strip';

  const apply = (change: GraphicsChange | null): void => {
    if (!change || isCurrent(g.view(), change)) return;
    const restarts = restartsView(g.view(), g.preview(change));
    // One restart of the view at a time: a held key does not queue a row of one-second fades.
    if (restarts && busy > 0) return;
    busy++;
    setText(working, restarts ? 'Restarting the view' : 'Applying');
    g.apply(change).then(
      () => {
        busy--;
        ctx.note(`${changeWords(g.view(), change, fmt)} · ${restarts ? 'the view was restarted' : 'applied to the view behind'}`);
        repaint();
      },
      (err: unknown) => {
        busy--;
        ctx.note(`That change was not applied: ${err instanceof Error ? err.message : String(err)}`);
        repaint();
      },
    );
    // The model has the new value at once; the picture follows as the renderer applies it.
    repaint();
  };
  const step = (rowId: string, dir: -1 | 1): void => apply(stepChange(g.view(), g.presets, rowId, dir));
  /** Enter on a value: one step up; from the top, back to the lowest. */
  const cycle = (rowId: string): void => apply(stepChange(g.view(), g.presets, rowId, 1) ?? lowestChange(g.view(), g.presets, rowId));

  for (const r of graphicsRows(g.view(), g, fmt)) {
    const p = valueRow(`set-${r.id}`, r.label, (dir) => step(r.id, dir), () => cycle(r.id));
    parts.set(r.id, p);
    list.append(p.row);
  }

  /** The strip: every choice of the row in focus. Built when the row or the number of its choices changes, patched otherwise. */
  let stripKey = '';
  let cellParts: { root: HTMLElement; label: HTMLElement; name: HTMLElement; cost: HTMLElement; frame: HTMLElement }[] = [];
  const paintStrip = (): void => {
    const v = g.view();
    const cells = levelCells(g, v, focusRow, fmt);
    const key = `${focusRow}|${cells.length}`;
    if (key !== stripKey) {
      stripKey = key;
      cellParts = cells.map((_, i) => {
        const label = el('span', 'sh-label', '');
        const name = el('span', 'sh-row-main sh-clip', '');
        const cost = el('span', 'sh-num', '');
        const frame = el('span', 'sh-label', '');
        const root = focusable(el('button', 'sh-stagecell'), `level-${i}`, () => {
          const now = levelCells(g, g.view(), focusRow, fmt)[i];
          if (now && !now.current) apply(now.change);
        });
        root.append(label, name, cost, frame);
        return { root, label, name, cost, frame };
      });
      cellsBox.replaceChildren(...cellParts.map((c) => c.root));
    }
    const rowLabel = graphicsRows(v, g, fmt).find((r) => r.id === focusRow)?.label ?? '';
    cells.forEach((c, i) => {
      const p = cellParts[i]!;
      // The row's name stands over its first level; the other cells keep that line (a no-break space), so every level's name is on one baseline.
      setText(p.label, i === 0 ? rowLabel : ' ');
      setText(p.name, c.name);
      setText(p.cost, c.cost || '—');
      setText(p.frame, c.frame || 'not measured yet');
      p.frame.className = `sh-label${c.over ? ' sh-warn' : ''}`;
      p.root.dataset['on'] = String(c.current);
    });
  };

  const c = g.calibration;
  const confirm: ModalSpec = {
    name: 'calibrate',
    title: 'Run the calibration?',
    body: [calibrationWords(c, fmt), 'The menu steps aside while it flies and comes back with the result.'],
    primary: { text: 'Run it', run: () => () => x.calibrate() },
    secondary: { text: 'Not now' },
  };
  const calibrate = button('set-calibrate', 'Run the calibration again', () => ctx.modal(confirm), deps.keys.label('KeyF'));
  if (c.run === null) calibrate.setAttribute('aria-disabled', 'true');
  const reset = button(
    'set-reset',
    'Back to the calibration’s values',
    () => {
      // Every choice of the player's own goes at once: asked first, and a reset that fails says so (review 2, N15).
      const own = g.overrides().length;
      ctx.modal({
        name: 'resetGraphics',
        title: 'Back to the calibration’s values?',
        body: [own === 1 ? 'The one setting you changed yourself goes back to what the calibration chose.' : `The ${deps.format.number(own)} settings you changed yourself go back to what the calibration chose.`, 'You can change them again at any time.'],
        primary: {
          text: 'Reset them',
          run: async () => {
            busy++;
            setText(working, 'Applying');
            repaint();
            try {
              await g.reset();
            } catch (e) {
              busy--;
              repaint();
              return `The settings could not be reset: ${e instanceof Error ? e.message : String(e)}`;
            }
            busy--;
            ctx.note('Your own choices are gone: the calibration’s values are in force');
            repaint();
            return null;
          },
        },
        secondary: { text: 'Keep my choices' },
      });
    },
    deps.keys.label('KeyR'),
  );
  const calibration = el('div', 'sh-group', el('div', 'sh-btns', calibrate, reset), el('p', 'sh-body sh-dim', c.run === null ? (c.unavailable ?? 'The calibration is not available here.') : calibrationWords(c, fmt)));
  calibration.dataset['testid'] = 'graphics-calibration';

  const repaint = (): void => {
    const v = g.view();
    const w = profileWords(v, g, x.formatWallDate);
    setText(kicker, w.kicker);
    setText(headline, w.headline);
    setText(line, w.line);
    const noticeKey = w.notices.map((n) => `${n.tone}${n.text}`).join('|');
    if (notices.dataset['key'] !== noticeKey) {
      notices.dataset['key'] = noticeKey;
      notices.replaceChildren(...w.notices.map((n) => el('p', `sh-body${n.tone === 'warn' ? ' sh-warn' : ' sh-dim'}`, n.text)));
      notices.hidden = w.notices.length === 0;
    }
    for (const r of graphicsRows(v, g, fmt)) {
      const p = parts.get(r.id);
      if (p) paint(p, r);
    }
    const e = v.estimate;
    setText(estimateText, e.gpuMs !== null ? `${fmt.number(e.gpuMs, 1)} of ${fmt.number(e.budgetMs, 1)} ms` : 'Not measured yet');
    estimateFill.style.transform = `scaleX(${e.gpuMs !== null ? Math.min(1, e.gpuMs / e.budgetMs) : 0})`;
    estimateBar.dataset['over'] = String(e.gpuMs !== null && e.gpuMs > e.budgetMs);
    if (busy === 0) setText(working, '');
    reset.hidden = g.overrides().length === 0;
    paintStrip();
  };
  repaint();

  const main = el('div', 'sh-rail-body', titles('Graphics', 'Settings · the scene behind shows every change'), scrollBox('settings-graphics', profile, byHand() ? estimate : null, list, calibration));
  const stepFocused = (dir: -1 | 1): boolean => {
    const id = focusedValue((k) => parts.has(k));
    if (id === null) return false;
    step(id, dir);
    return true;
  };
  const prompts = (): PromptEntry[] => [
    { action: 'menu:right', text: 'Change' },
    ...(g.overrides().length > 0 ? [{ action: 'menu:edit', text: 'Reset' }] : []),
    ...(c.run !== null ? [{ action: 'menu:secondary', text: 'Calibrate' }] : []),
    { action: 'menu:back', text: 'Back' },
  ];
  return {
    main,
    stage: strip,
    chrome: 'frame',
    bar: barOf(ctx),
    prompts,
    actions: {
      'menu:left': () => stepFocused(-1),
      'menu:right': () => stepFocused(1),
      'menu:edit': () => (g.overrides().length > 0 ? (reset.click(), true) : false),
      'menu:secondary': () => (c.run !== null ? (ctx.modal(confirm), true) : false),
    },
    focus: `set-${ROW_PRESET}`,
    hero: heroOf(x, 'turntable'),
    // The rows are the model's settings and the presets the picture's: another set of either is another screen.
    key: () => [...g.presets, ...g.view().rows.map((r) => r.settingId), g.calibration.unavailable ?? ''].join(','),
    live: repaint,
    onFocus: (id) => {
      if (id.startsWith('set-') && parts.has(id.slice(4)) && focusRow !== id.slice(4)) {
        focusRow = id.slice(4);
        paintStrip();
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------- display

/** One value of a page of values: what it reads now, a step to either side, and Enter. */
interface ValueSpec {
  id: string;
  label: string;
  read(): Omit<ValueState, 'own'>;
  step(dir: -1 | 1): void;
  enter(): void;
}

/** A page that is a list of values, changed with left and right. */
function valuesScreen(ctx: ScreenCtx, x: SettingsExtras, title: string, name: string, specs: readonly ValueSpec[]): ScreenView {
  const list = el('div', 'sh-list');
  const act = (f: () => void) => (): void => {
    f();
    live();
  };
  const rows = specs.map((spec) => {
    const parts = valueRow(`set-${spec.id}`, spec.label, (dir) => act(() => spec.step(dir))(), act(spec.enter));
    list.append(parts.row);
    return { ...spec, parts };
  });
  const main = el('div', 'sh-rail-body', titles(title, 'Settings · kept in this browser'), scrollBox(name, list, el('div', 'sh-btns', back(ctx, x))));
  function live(): void {
    for (const r of rows) paint(r.parts, { ...r.read(), own: false });
  }
  live();
  const stepFocused = (dir: -1 | 1): boolean => {
    const id = focusedValue((k) => rows.some((q) => q.id === k));
    const r = rows.find((q) => q.id === id);
    if (!r) return false;
    r.step(dir);
    live();
    return true;
  };
  return {
    main,
    chrome: 'frame',
    bar: barOf(ctx),
    prompts: () => [{ action: 'menu:right', text: 'Change' }, { action: 'menu:back', text: 'Back' }],
    actions: { 'menu:left': () => stepFocused(-1), 'menu:right': () => stepFocused(1) },
    focus: `set-${specs[0]!.id}`,
    hero: heroOf(x, 'earth'),
    live,
  };
}

function displayScreen(ctx: ScreenCtx, x: SettingsExtras): ScreenView {
  const { deps, sel } = ctx;
  const specs: ValueSpec[] = [];
  const scaleAt = (): number => {
    const i = UI_SCALES.findIndex((s) => Math.abs(s - ctx.scale) < 0.01);
    return i < 0 ? UI_SCALES.indexOf(1) : i;
  };
  const add = (id: string, label: string, read: ValueSpec['read'], step: ValueSpec['step'], enter: ValueSpec['enter']): void => void specs.push({ id, label, read, step, enter });
  add(
    'scale',
    'Size of the menu',
    () => ({ value: `${Math.round(ctx.scale * 100)} %`, caption: 'Type and panels, larger or smaller', canLower: scaleAt() > 0, canRaise: scaleAt() < UI_SCALES.length - 1 }),
    (dir) => {
      const next = UI_SCALES[scaleAt() + dir];
      if (next !== undefined) ctx.setScale(next);
    },
    () => ctx.setScale(UI_SCALES[(scaleAt() + 1) % UI_SCALES.length]!),
  );
  add(
    'motion',
    'Less motion',
    () => ({ value: ctx.reduced ? 'On' : 'Off', caption: 'Fades instead of slides; the camera stops drifting', canLower: ctx.reduced, canRaise: !ctx.reduced }),
    (dir) => ctx.setReduced(dir > 0),
    () => ctx.setReduced(!ctx.reduced),
  );
  // (Many a phone lets no page have its whole screen.)
  const hands = byHand();
  if (!hands || document.fullscreenEnabled) {
    add(
      'capture',
      hands ? 'Fullscreen' : 'Fullscreen and keyboard',
      () => ({ value: deps.captured() ? 'On' : 'Off', caption: hands ? 'Asked each visit' : 'Asked each visit: the game never takes the keyboard by itself', canLower: deps.captured(), canRaise: !deps.captured() }),
      (dir) => {
        if (dir > 0 !== deps.captured()) deps.intent({ kind: 'capture', on: dir > 0 });
      },
      () => deps.intent({ kind: 'capture', on: !deps.captured() }),
    );
  }
  add(
    'startview',
    'A flight starts',
    () => ({ value: sel.startView === 'chase' ? 'Outside' : 'Cabin', caption: 'Where you sit at launch; a craft without a cabin starts outside', canLower: sel.startView !== 'chase', canRaise: sel.startView === 'chase' }),
    (dir) => ctx.setStartView(dir > 0 ? 'cockpit' : 'chase'),
    () => ctx.setStartView(sel.startView === 'chase' ? 'cockpit' : 'chase'),
  );
  return valuesScreen(ctx, x, 'Display', 'settings-display', specs);
}

// ---------------------------------------------------------------------------------------------- sound

/** A step of the volume. */
const VOLUME_STEP = 0.1;
const percent = (v: number): string => `${Math.round(v * 100)} %`;
const soundWords = (s: SoundHost): string => (s.muted() ? 'Muted' : percent(s.volume()));

function soundScreen(ctx: ScreenCtx, x: SettingsExtras, s: SoundHost): ScreenView {
  const turn = (dir: -1 | 1): void => s.setVolume(Math.round((s.volume() + dir * VOLUME_STEP) / VOLUME_STEP) * VOLUME_STEP);
  return valuesScreen(ctx, x, 'Sound', 'settings-sound', [
    {
      id: 'volume',
      label: 'Volume',
      read: () => ({ value: percent(s.volume()), caption: 'Engines, air, radio: everything you hear', canLower: s.volume() > 0, canRaise: s.volume() < 1 }),
      step: turn,
      enter: () => (s.volume() < 1 ? turn(1) : s.setVolume(0)),
    },
    {
      id: 'mute',
      label: 'Mute',
      read: () => ({ value: s.muted() ? 'On' : 'Off', caption: 'Silence, and the volume stays as it was', canLower: s.muted(), canRaise: !s.muted() }),
      step: (dir) => s.setMuted(dir > 0),
      enter: () => s.setMuted(!s.muted()),
    },
  ]);
}

// ---------------------------------------------------------------------------------------------- callsign

/** Longest recovery code the field takes, in characters. */
const CODE_MAX = 40;

/** The card that takes a recovery code, with its own first words. */
export function recoverCard(recover: NonNullable<IdentityHost['recover']>, show: (newCode: string | null) => void, words: Pick<ModalSpec, 'name' | 'title' | 'body'> & { notNow?: string }): ModalSpec {
  return {
    name: words.name,
    title: words.title,
    body: words.body,
    field: { label: 'Recovery code', value: '', maxLength: CODE_MAX },
    primary: {
      text: 'Recover',
      run: async (value) => {
        const code = value.trim();
        if (code === '') return 'Type the code you saved.';
        const r = await recover(code);
        if (!r.ok) return r.reason;
        show(r.recoveryCode);
        return null;
      },
    },
    secondary: { text: words.notNow ?? 'Not now' },
  };
}

/** The card that makes the account's recovery code, with its own first words. (The code goes to the shell and not through the card: it is shown also to a player who stopped waiting for it, since the one before works no more.) */
export function recoveryCodeCard(renew: () => Promise<{ ok: true; recoveryCode: string } | { ok: false; reason: string }>, show: SettingsExtras['showNewCode'], words: Pick<ModalSpec, 'name' | 'title' | 'body'> & { notNow?: () => void }): ModalSpec {
  return {
    name: words.name,
    title: words.title,
    body: [...words.body, 'The code is shown once: have something to write on, or a place to save a file.'],
    primary: {
      text: 'Show my code',
      run: async () => {
        const r = await renew();
        if (!r.ok) return r.reason;
        show(r.recoveryCode, 'renewed');
        return null;
      },
    },
    secondary: { text: 'Not now', ...(words.notNow ? { run: words.notNow } : {}) },
  };
}

function callsignScreen(ctx: ScreenCtx, x: SettingsExtras): ScreenView {
  const { deps } = ctx;
  const identity = deps.identity;
  const name = identity?.callsign() ?? null;
  const up = ctx.linkUp();
  const who = readout('Your callsign', '', null, true);
  who.value.replaceChildren(name !== null ? playerText(name, NAME_MAX) : 'None yet');
  const lines = el(
    'div',
    'sh-group',
    el('p', 'sh-body', name !== null ? 'Everyone sees it above your craft. No sign-up, no email: this browser holds the key that is you.' : 'You choose one before your first launch. No sign-up, no email: this browser holds the key that is you.'),
    el('p', 'sh-body sh-dim', 'A recovery code brings your callsign and your ships to another browser, or back to this one after its data was cleared. Without one, clearing this browser loses them.'),
  );
  const buttons = el('div', 'sh-btns');
  if (identity && name === null && up) buttons.append(button('set-choose-callsign', 'Choose a callsign', () => x.chooseCallsign(), null));
  const recover = identity?.recover;
  const renew = identity?.renewRecoveryCode;
  // A code changes whose session this is, and its new code holds the menu until it is saved: both are offered in
  // the hub only, with no launch request waiting and no pad ready (review 2, N6).
  const requestNow = (): boolean => ctx.spawn.pending() !== null || ctx.spawn.phase().kind === 'seated';
  const closed = x.inFlight ? 'A recovery code is used or renewed from the menu, not during a flight.' : requestNow() ? 'A recovery code can be used or renewed once your launch request is over.' : null;
  if (identity && renew && name !== null && closed === null) {
    const spec = recoveryCodeCard(() => renew.call(identity), x.showNewCode, { name: 'renewCode', title: 'Get your recovery code?', body: ['A code you saved before stops working at once.'] });
    const b = button('set-renew-code', 'Get my recovery code', () => ctx.modal(spec), null);
    if (!up) b.setAttribute('aria-disabled', 'true');
    buttons.append(b);
  }
  if (identity && recover && closed === null) {
    const spec = recoverCard((code) => recover.call(identity, code), (code) => x.showNewCode(code, 'recovered'), {
      name: 'recover',
      title: 'Use a recovery code',
      body: [name !== null ? el('span', '', 'This browser becomes the account the code belongs to. ', playerText(name, NAME_MAX), ' is not lost: its own code brings it back.') : 'This browser becomes the account the code belongs to: its callsign and its ships.'],
    });
    const b = button('set-recover', 'Use a recovery code', () => ctx.modal(spec), null);
    if (!up) b.setAttribute('aria-disabled', 'true');
    buttons.append(b);
  }
  const cannot = !identity || !recover ? 'Recovery codes are not available here.' : closed !== null ? closed : !up ? 'The universe cannot be reached now: a recovery code is checked there.' : null;
  buttons.append(back(ctx, x));
  const main = el('div', 'sh-rail-body', titles('Callsign', 'Settings'), scrollBox('settings-callsign', el('div', 'sh-readouts sh-two', who.root), lines, cannot !== null ? el('p', 'sh-note', cannot) : null, buttons));
  return {
    main,
    chrome: 'frame',
    bar: barOf(ctx),
    prompts: () => [{ action: 'menu:activate', text: 'Select' }, { action: 'menu:back', text: 'Back' }],
    focus: buttons.querySelector<HTMLElement>('[data-focus]')?.dataset['focus'],
    hero: heroOf(x, 'earth'),
    key: () => `${identity?.callsign() ?? ''}|${ctx.linkUp()}|${requestNow()}`,
  };
}

// ---------------------------------------------------------------------------------------------- the screen

export function settingsScreen(ctx: ScreenCtx, x: SettingsExtras): ScreenView {
  const g = ctx.deps.settings?.graphics ?? null;
  if (x.section === 'graphics' && g) return graphicsScreen(ctx, x, g);
  if (x.section === 'display') return displayScreen(ctx, x);
  if (x.section === 'sound' && ctx.deps.settings) return soundScreen(ctx, x, ctx.deps.settings.sound);
  if (x.section === 'callsign') return callsignScreen(ctx, x);
  return listScreen(ctx, x);
}

/** The calibration as it runs: the menu steps aside, one plate says which flight is on (frontend-ux 5.2). */
export function calibrateScreen(ctx: ScreenCtx, progress: () => string, seconds: number | null): ScreenView {
  const status = el('p', 'sh-body', '');
  const box = el('div', 'sh-transit', el('div', 'sh-label', 'Calibrating graphics for this machine'), el('div', 'sh-card-title', seconds !== null ? `About ${ctx.deps.format.number(Math.round(seconds / 5) * 5)} s` : 'A few short flights'), status);
  box.dataset['scrim'] = '';
  box.dataset['testid'] = 'calibrating';
  const live = (): void => {
    setText(status, progress());
  };
  live();
  return { main: el('div', ''), stage: el('div', '', box), chrome: 'transit', bar: 'none', prompts: () => [], hero: () => ({ subject: 'flight' }), live };
}
