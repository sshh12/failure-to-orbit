/**
 * WHAT WAS DONE, COUNTED: the deeds the shard says (shard/deeds.ts), by kind and UTC day, and the last lines of every goal. It is the
 * process's, so it outlives the isolate that sleeps; a restart begins anew, and the log has every line for good.
 */

export interface Line {
  at: string;
  event: string;
  fields: Record<string, unknown>;
}

const LINES_OF_A_GOAL = 50;
const GOALS_KEPT = 500;
/** Goals that failed, kept for whoever asks which and why. */
const FAILED_KEPT = 10;
const DAYS_KEPT = 2;
const DAY_MS = 86_400_000;

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export class Ledger {
  private readonly days = new Map<string, Record<string, number>>();
  /** The one that was written to last stands last. */
  private readonly goals = new Map<string, Line[]>();
  readonly failed: Line[] = [];

  constructor(private readonly now: () => number) {}

  add(event: string, fields: Record<string, unknown>): void {
    const at = this.now();
    const line: Line = { at: new Date(at).toISOString(), event, fields };
    if (typeof fields.goal === 'string') this.ofGoal(fields.goal, line);
    if (event === 'goal') return;
    if (event === 'goal-over' && fields.state === 'failed') {
      this.failed.unshift(line);
      this.failed.length = Math.min(this.failed.length, FAILED_KEPT);
    }
    const day = dayOf(at);
    let counts = this.days.get(day);
    if (counts === undefined) {
      this.days.set(day, (counts = {}));
      for (const old of [...this.days.keys()].sort().slice(0, -DAYS_KEPT)) this.days.delete(old);
    }
    const kind = event === 'goal-over' ? String(fields.state) : event === 'home-refused' ? String(fields.why ?? 'other') : null;
    const name = kind === null ? event : `${event}: ${kind}`;
    counts[name] = (counts[name] ?? 0) + 1;
  }

  private ofGoal(id: string, line: Line): void {
    const lines = this.goals.get(id) ?? [];
    this.goals.delete(id);
    this.goals.set(id, lines);
    lines.push(line);
    if (lines.length > LINES_OF_A_GOAL) lines.shift();
    if (this.goals.size > GOALS_KEPT) this.goals.delete(this.goals.keys().next().value!);
  }

  goal(id: string): readonly Line[] {
    return this.goals.get(id) ?? [];
  }

  /** What was done on a day, by kind: today, or so many days ago. */
  day(ago = 0): Readonly<Record<string, number>> {
    return this.days.get(dayOf(this.now() - ago * DAY_MS)) ?? {};
  }
}
