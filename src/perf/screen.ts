/**
 * The performance test's page over the game: a question, a line that says what runs with a way out, and the report word for word
 * with its button. It stands beside the menu, not in it: the test draws in place of what the menu shows, and a page whose menu
 * never came can still say how far it got.
 *
 * WHAT A SCRIPT READS stands on the document's root: `data-perf` (`running`, `finished`: the report waits for a press, `sending`,
 * `sent`, `unsent`) and `data-perf-id`, the report's id.
 */
export type Mark = 'running' | 'finished' | 'sending' | 'sent' | 'unsent';

export function mark(state: Mark | null, id?: string): void {
  const { dataset } = document.documentElement;
  if (state === null) {
    delete dataset['perf'];
    delete dataset['perfId'];
    return;
  }
  dataset['perf'] = state;
  if (id !== undefined) dataset['perfId'] = id;
}

const CSS = `
.pt { position: fixed; inset: 0; z-index: 60; box-sizing: border-box; display: flex; align-items: center; justify-content: center; padding: max(12px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left)); background: rgba(4, 6, 10, 0.6); color: #eef4fb; font: 16px/1.45 Bahnschrift, 'DIN Alternate', 'Segoe UI', system-ui, sans-serif; }
.pt[data-while="running"] { align-items: flex-start; justify-content: flex-start; background: none; }
.pt-box { box-sizing: border-box; display: flex; flex-direction: column; gap: 12px; width: 640px; max-width: 100%; max-height: 100%; overflow: auto; padding: 16px; background: #0c1119; border: 1px solid #2f3b4c; border-radius: 4px; }
.pt[data-while="running"] .pt-box { width: auto; }
.pt h1 { margin: 0; font-size: 22px; font-weight: 600; }
.pt p { margin: 0; white-space: pre-line; }
.pt .pt-dim { color: #aebccf; }
.pt .pt-btns { display: flex; flex-wrap: wrap; gap: 12px; }
.pt button { min-height: 44px; padding: 0 18px; font: inherit; color: #04060a; background: #55d4ff; border: 0; border-radius: 4px; cursor: pointer; }
.pt button.pt-plain { background: #aebccf; }
.pt button:disabled { opacity: 0.5; cursor: default; }
.pt label { display: flex; gap: 10px; align-items: center; min-height: 44px; }
.pt input { width: 20px; height: 20px; }
.pt textarea { box-sizing: border-box; flex: none; width: 100%; height: 160px; padding: 8px; font: 12px/1.4 ui-monospace, Consolas, monospace; color: #eef4fb; background: #04060a; border: 1px solid #2f3b4c; border-radius: 4px; }
`;

export interface Button {
  text: string;
  plain?: boolean;
  press(): void;
}

export interface View {
  title: string;
  /** Paragraphs; the later ones quieter. */
  words: string[];
  quiet?: string[];
  /** A choice with its words; what it stands at is the last of `chosen`. */
  choice?: { text: string; on: boolean; change(on: boolean): void };
  /** A text that is shown whole and can be copied. */
  text?: string;
  buttons: Button[];
  /** The picture behind is what matters. */
  running?: boolean;
  /** What Escape does. */
  leave?(): void;
}

export interface PerfScreen {
  show(view: View): void;
  /** Another first paragraph, everything else as it stands. */
  say(words: string): void;
  close(): void;
  readonly open: boolean;
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', words = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (words) e.textContent = words;
  return e;
}

/** `behind`: what is not to be reached while this stands over it. */
export function createPerfScreen(behind: () => HTMLElement | null): PerfScreen {
  const style = make('style');
  style.textContent = CSS;
  const root = make('div', 'pt');
  root.dataset['testid'] = 'perf-test';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  let first: HTMLElement | null = null;
  let leave: (() => void) | null = null;
  let open = false;
  let held: { e: HTMLElement; before: boolean } | null = null;
  // (The menu hears keys on the window: while this is open none of them is for it.)
  const keys = (e: KeyboardEvent): void => {
    e.stopPropagation();
    if (e.type !== 'keydown' || e.code !== 'Escape' || !leave) return;
    e.preventDefault();
    leave();
  };
  const show = (v: View): void => {
    const box = make('div', 'pt-box');
    first = make('p', '', v.words[0] ?? '');
    first.setAttribute('role', 'status');
    first.dataset['testid'] = 'perf-words';
    box.append(make('h1', '', v.title), first, ...v.words.slice(1).map((w) => make('p', '', w)), ...(v.quiet ?? []).map((w) => make('p', 'pt-dim', w)));
    if (v.choice) {
      const { choice } = v;
      const label = make('label');
      const input = make('input');
      input.type = 'checkbox';
      input.checked = choice.on;
      input.addEventListener('change', () => choice.change(input.checked));
      label.append(input, make('span', '', choice.text));
      box.append(label);
    }
    if (v.text !== undefined) {
      const area = make('textarea');
      area.readOnly = true;
      area.value = v.text;
      area.dataset['testid'] = 'perf-report';
      area.setAttribute('aria-label', 'The report, as it is sent');
      box.append(area);
    }
    const buttons = v.buttons.map((b) => {
      const button = make('button', b.plain ? 'pt-plain' : '', b.text);
      button.type = 'button';
      button.addEventListener('click', b.press);
      return button;
    });
    const row = make('div', 'pt-btns');
    row.append(...buttons);
    box.append(row);
    root.replaceChildren(style, box);
    root.dataset['while'] = v.running ? 'running' : 'asking';
    leave = v.leave ?? null;
    if (!open) {
      open = true;
      document.body.append(root);
      const e = behind();
      if (e) {
        held = { e, before: e.inert };
        e.inert = true;
      }
      for (const type of ['keydown', 'keyup'] as const) window.addEventListener(type, keys, { capture: true });
    }
    // (What was found is read first: the button may stand below it, out of sight.)
    buttons[0]?.focus({ preventScroll: true });
  };
  return {
    show,
    say: (words) => void (first && (first.textContent = words)),
    close() {
      if (!open) return;
      open = false;
      root.remove();
      if (held) held.e.inert = held.before;
      held = null;
      for (const type of ['keydown', 'keyup'] as const) window.removeEventListener(type, keys, { capture: true });
    },
    get open() {
      return open;
    },
  };
}
