/**
 * What a run did, on disk while it does it: every step with what the server said at its end (`log.jsonl`), and which steps
 * are behind it (`progress.json`), so that a run that was stopped, or whose machine or server went away, goes on where it was.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface Journal {
  /** The step unless an earlier run finished it; its result is what that run got. A step that failed is taken again from the state the players are in. */
  step<T>(name: string, work: () => Promise<T>): Promise<T>;
  /** What a step that is behind the run got; undefined: it is not. */
  result<T>(name: string): T | undefined;
  note(what: string, facts?: unknown): void;
}

export interface RunJournal extends Journal {
  readonly dir: string;
  /** What the run was started with: the same again is what it can go on with. */
  readonly facts: Readonly<Record<string, unknown>>;
  /** The step is behind the run. */
  did(name: string): boolean;
  /** Some step is. */
  readonly begun: boolean;
  /** Nothing that was done is there any more: from the beginning. */
  restart(why: string): void;
  /** Nothing is left to go on with. */
  finish(): void;
  close(): void;
}

interface Progress {
  facts: Record<string, unknown>;
  done: Record<string, { at: string; result: unknown }>;
  finished: string | null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `server`: what the server states now, for the record of a step's end. */
export function openJournal(dir: string, facts: Record<string, unknown>, server: () => unknown, say: (line: string) => void): RunJournal {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'pid');
  const holder = fs.existsSync(lock) ? Number(fs.readFileSync(lock, 'utf8')) : 0;
  // (Two processes with one set of keys would take the players from each other without end.)
  if (holder > 0 && alive(holder)) throw new Error(`the run in ${dir} is under way (pid ${holder})`);
  fs.writeFileSync(lock, String(process.pid));
  const file = path.join(dir, 'progress.json');
  let progress: Progress = { facts, done: {}, finished: null };
  if (fs.existsSync(file)) {
    const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as Progress;
    const differs = Object.keys(facts).filter((k) => JSON.stringify(kept.facts[k]) !== JSON.stringify(facts[k]));
    if (kept.finished === null && differs.length > 0) throw new Error(`the run in ${dir} was started with other ${differs.join(', ')} (${differs.map((k) => JSON.stringify(kept.facts[k])).join(', ')}): start it the same way, or give this one another name`);
    if (kept.finished === null) progress = kept;
  }
  const save = (): void => {
    fs.writeFileSync(`${file}.next`, `${JSON.stringify(progress, null, 1)}\n`);
    fs.renameSync(`${file}.next`, file);
  };
  save();
  const note = (what: string, more?: unknown): void => {
    fs.appendFileSync(path.join(dir, 'log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), what, ...(more === undefined ? {} : { facts: more }) })}\n`);
    say(`${what}${more === undefined ? '' : ` ${JSON.stringify(more).slice(0, 400)}`}`);
  };
  return {
    dir,
    facts: progress.facts,
    did: (name) => name in progress.done,
    result: <T>(name: string) => progress.done[name]?.result as T | undefined,
    get begun() {
      return Object.keys(progress.done).length > 0;
    },
    async step<T>(name: string, work: () => Promise<T>): Promise<T> {
      const before = progress.done[name];
      if (before) {
        note(`${name}: done before (${before.at})`);
        return before.result as T;
      }
      note(`${name}: begins`);
      try {
        const result = (await work()) ?? null;
        progress.done[name] = { at: new Date().toISOString(), result };
        save();
        note(`${name}: done`, { result, server: server() });
        return result as T;
      } catch (e) {
        note(`${name}: failed`, { why: (e as Error).message, server: server() });
        throw e;
      }
    },
    note,
    restart(why) {
      progress.done = {};
      save();
      note(`from the beginning: ${why}`);
    },
    finish() {
      progress.finished = new Date().toISOString();
      save();
    },
    close: () => fs.rmSync(lock, { force: true }),
  };
}
