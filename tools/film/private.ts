/**
 * What must never be read in a film: e-mail addresses, paths of this computer, codes and tokens, and the names of whoever
 * sits at it. The recorder looks for them in the pages while they are filmed, the editor and the check in the film's words.
 */
import { spawnSync } from 'node:child_process';
import os from 'node:os';

export const PRIVATE_PATTERNS: Record<string, string> = {
  'an e-mail address': String.raw`[\w.+-]+@[\w-]+\.\w{2,}`,
  'a path of a computer': String.raw`(?:\b[A-Za-z]:[\\/]\w|(?:^|\s)/(?:home|Users|root)/\w)`,
  'a recovery code': String.raw`\b[0-9A-Z]{5}(?:-[0-9A-Z]{5}){3}\b`,
  'a token': String.raw`\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{32,}\b`,
};

/** The names of the person at this computer and of the computer. Never print them. */
export function namesHere(): string[] {
  const git = (key: string): string => spawnSync('git', ['config', key], { encoding: 'utf8', windowsHide: true }).stdout?.trim() ?? '';
  const name = git('user.name');
  const all = [os.userInfo().username, os.hostname(), name, ...name.split(/\s+/), git('user.email').split('@')[0] ?? ''];
  return [...new Set(all.map((n) => n.toLowerCase()).filter((n) => n.length >= 4))];
}

/** What kind of private thing stands in `text`; null: none. It never says the thing itself. */
export function privateIn(text: string, names: readonly string[]): string | null {
  for (const [kind, pattern] of Object.entries(PRIVATE_PATTERNS)) if (new RegExp(pattern).test(text)) return kind;
  const words = text.toLowerCase();
  return names.some((n) => words.includes(n)) ? 'a name of this computer or its owner' : null;
}
