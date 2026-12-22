/**
 * Which boot pack the LOCAL stack's shell serves, and the one switch that changes it.
 *
 * BY DEFAULT (the switch unset or empty), as always: the pack deploy/boot-manifest.json names when that pack
 * lies in data/packs/boot, else the newest boot pack built locally. That file states what is in the bucket and
 * is the user's; the launcher only reads it.
 *
 * `STACK_BOOT_PACK=<pack id>` (the lead's word, 2026-12-03, for measuring a candidate list of the boot pack):
 * the LOCAL stack serves the pack `data/packs/boot/<pack id>.pack` with its manifest beside it
 * (`<pack id>.manifest.json`, as `tools/pack/cli.ts boot` writes both) instead of the deploy manifest's. It is a
 * way to MEASURE a candidate, not a way to make it "the" boot pack:
 *   - nothing of deploy/*.json is read or written for it;
 *   - every report of such a stack says so in words (`candidateWords`): the launcher's first log line, the
 *     stack's endpoint document (`bootPackIs`), its state file and `npm run stack -- status`. A measurement
 *     made on it is a measurement of the candidate, never of the deployed state;
 *   - no role, image or production path reads the variable: the launcher hands the roles an environment
 *     without any `STACK_` variable (`roleBaseEnv`), and the shell role is given a manifest path as before.
 */
import fs from 'node:fs';
import path from 'node:path';

export const BOOT_PACK_SWITCH = 'STACK_BOOT_PACK';

export interface BootPackChoice {
  hash: string;
  bytes: number;
  /** The manifest file the shell role is pointed at. */
  manifest: string;
  /** Present only for a candidate named by the switch: the words every report of the stack carries. */
  candidate?: string;
}

/** What a stack that serves a candidate says of itself, wherever it reports its boot pack. */
export const candidateWords = (id: string): string => `CANDIDATE BOOT PACK ${id}, NOT THE DEPLOY MANIFEST'S`;

/**
 * The boot pack of a local stack: `candidateId` is the switch's value (undefined or empty: the default rule).
 * Throws, in words, when the switch names a pack that is not in data/packs/boot with its manifest.
 */
export function chooseBootPack(repo: string, candidateId: string | undefined): BootPackChoice | null {
  const bootDir = path.join(repo, 'data', 'packs', 'boot');
  if (candidateId !== undefined && candidateId !== '') {
    if (!/^[0-9a-f]{32}$/.test(candidateId)) throw new Error(`${BOOT_PACK_SWITCH}="${candidateId}" is not a pack id (32 hex digits: the name of a file in data/packs/boot without ".pack")`);
    const pack = path.join(bootDir, `${candidateId}.pack`);
    const manifest = path.join(bootDir, `${candidateId}.manifest.json`);
    if (!fs.existsSync(pack) || !fs.existsSync(manifest)) throw new Error(`${BOOT_PACK_SWITCH}=${candidateId}: ${path.relative(repo, pack)} and its ${candidateId}.manifest.json must both exist (build the pack: npx tsx tools/pack/cli.ts boot --build=<client build>)`);
    const m = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { hash: string; bytes: number };
    if (m.hash !== candidateId) throw new Error(`${BOOT_PACK_SWITCH}=${candidateId}: ${path.relative(repo, manifest)} is the manifest of pack ${m.hash}`);
    if (fs.statSync(pack).size !== m.bytes) throw new Error(`${BOOT_PACK_SWITCH}=${candidateId}: the pack is ${fs.statSync(pack).size} bytes, its manifest says ${m.bytes}`);
    return { ...m, manifest, candidate: candidateWords(candidateId) };
  }
  // The default, unchanged: deploy/boot-manifest.json when its pack is local, else the newest local one.
  const tracked = path.join(repo, 'deploy', 'boot-manifest.json');
  if (fs.existsSync(tracked)) {
    const m = JSON.parse(fs.readFileSync(tracked, 'utf8')) as { hash: string; bytes: number };
    if (fs.existsSync(path.join(bootDir, `${m.hash}.pack`))) return { ...m, manifest: tracked };
  }
  if (!fs.existsSync(bootDir)) return null;
  const local = fs
    .readdirSync(bootDir)
    .filter((f) => f.endsWith('.manifest.json'))
    .map((f) => path.join(bootDir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  if (!local) return null;
  const m = JSON.parse(fs.readFileSync(local, 'utf8')) as { hash: string; bytes: number };
  return { ...m, manifest: local };
}

/**
 * The environment the launcher starts every role from: its own, without what is the launcher's alone. No
 * `STACK_` variable reaches a role, the boot pack switch included.
 */
export function roleBaseEnv(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^(PACKS_|DUMPS_|DATABASE_URL|STACK_|ROLES$|PORT$)/.test(k)));
}
