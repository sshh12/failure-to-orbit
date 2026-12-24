/**
 * Reads a single key from the main checkout's .env (all worktrees share it) for the audio build tools. The
 * value is returned to the caller only; it is never printed, logged or written anywhere. Build-time use only
 * (never import this from src/ or public/).
 */
import fs from 'node:fs';
import path from 'node:path';
import { mainCheckout, repoRoot } from '../dev/mainCheckout.mjs';

export { repoRoot };

export function readEnvKey(name) {
  const envPath = path.join(mainCheckout(), '.env');
  if (!fs.existsSync(envPath)) throw new Error(`.env not found at the main checkout's root (needed for ${name})`);
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, '').trim();
    if (key !== name) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (value === '') break;
    return value;
  }
  throw new Error(`${name} is not set in .env`);
}
