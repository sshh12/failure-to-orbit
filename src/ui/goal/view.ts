/** What the goals' panel and card are given to draw. Every word is made by whoever knows the flight; nothing here is worked out by the page. */

/** A thing to do. */
export interface RowView {
  id: string;
  label: string;
  /** Heights that can be set before it is chosen, as numbers of km: none, one, or the lowest and the highest. */
  heights: readonly number[];
  /** Why it cannot be; null: it can be asked for. */
  blocked: string | null;
}

/** What one points at, and what can be done with it. */
export interface GroupView {
  id: string;
  title: string;
  detail: string;
  rows: readonly RowView[];
}

/** A goal that has been given, whatever ship it is of. */
export interface GoalView {
  id: string;
  title: string;
  /** Where to, and what it is at. */
  detail: string;
  /** What a press does: asks whether that is meant, calls it off, or clears away what is over. */
  act: 'callOff' | 'sure' | 'clear';
}

export interface SheetView {
  kind: 'sheet';
  groups: readonly GroupView[];
  goals: readonly GoalView[];
  /** What a tap elsewhere would do. */
  hint: string | null;
}

export interface LegView {
  say: string;
  /** What it costs. */
  detail: string;
  state: 'past' | 'now' | 'next';
}

export interface PlanView {
  kind: 'plan';
  /** working: no answer yet. refused: it cannot be done, and `lines` say what is missing. */
  state: 'working' | 'ready' | 'refused';
  title: string;
  /** How likely it is to go well, or why it cannot be. */
  lead: string;
  legs: readonly LegView[];
  /** What it uses and when it is there; what is missing; what to mind. */
  lines: readonly string[];
  /** The next best thing, by its name. */
  instead: string | null;
  /** Auto was pressed for something that will hardly succeed, and waits for a second press. */
  sure: boolean;
  /** Auto is to fly it, and works out the way from where the ship is by now: there is nothing more to press. */
  asked: boolean;
  /** The player can be shown how to fly it. */
  guide: boolean;
}

export type AskView = SheetView | PlanView;

export type StepAct = 'takeOver' | 'auto' | 'skip' | 'alone' | 'other' | 'drop' | 'never' | 'callOff';

export interface StepView {
  tone: 'flies' | 'led' | 'yours' | 'done' | 'failed';
  /** Who has the ship: one word. */
  mode: string;
  title: string;
  now: string;
  /** Time to the end of the step. */
  left: string | null;
  next: string | null;
  note: string | null;
  legs: readonly LegView[];
  acts: readonly StepAct[];
}

/** What a player who is shown the way is to bring where. */
export interface MarksView {
  /** Where the nose belongs, in the axes of the ship (+y: the nose, +x: right, +z: up). */
  nose: { x: number; y: number; z: number } | null;
  /** 0..1. */
  lever: number | null;
}
