/**
 * Which boot pack the local stack serves (deploy/local/bootPackChoice.ts): the default rule as it always was,
 * and the measuring switch STACK_BOOT_PACK - a candidate of data/packs/boot, said in words, that reads nothing
 * of deploy/*.json and that no role, image or production path knows of.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BOOT_PACK_SWITCH, candidateWords, chooseBootPack, roleBaseEnv } from '../../../deploy/local/bootPackChoice';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
let repo: string;

/** A boot pack of `bytes` bytes with its manifest in the rig's data/packs/boot; `mtime` orders the local ones. */
function localPack(id: string, bytes: number, mtime: number, manifestHash = id): void {
  const dir = path.join(repo, 'data', 'packs', 'boot');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.pack`), new Uint8Array(bytes));
  const mf = path.join(dir, `${id}.manifest.json`);
  fs.writeFileSync(mf, JSON.stringify({ v: 1, hash: manifestHash, bytes, budgetBytes: 25_000_000 }));
  fs.utimesSync(mf, mtime, mtime);
}

function deployManifest(id: string, bytes: number): string {
  const f = path.join(repo, 'deploy', 'boot-manifest.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ v: 1, hash: id, bytes, budgetBytes: 25_000_000 }));
  return f;
}

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-bootchoice-'));
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('the default (the switch unset): as it always was', () => {
  it("the deploy manifest's pack when it is local, with the deploy manifest as the role's file and no word of a candidate", () => {
    const tracked = deployManifest(A, 100);
    localPack(A, 100, 1000);
    localPack(B, 50, 2000);
    for (const unset of [undefined, '']) {
      const c = chooseBootPack(repo, unset)!;
      expect(c).toEqual({ v: 1, hash: A, bytes: 100, budgetBytes: 25_000_000, manifest: tracked });
      expect('candidate' in c).toBe(false);
    }
  });

  it("the newest local pack when the deploy manifest's is not on this machine; none when there is none", () => {
    deployManifest(A, 100);
    expect(chooseBootPack(repo, undefined)).toBeNull();
    localPack(B, 50, 2000);
    localPack('c'.repeat(32), 60, 1000);
    const c = chooseBootPack(repo, undefined)!;
    expect([c.hash, c.manifest, c.candidate]).toEqual([B, path.join(repo, 'data', 'packs', 'boot', `${B}.manifest.json`), undefined]);
  });
});

describe(`${BOOT_PACK_SWITCH}=<pack id>: a candidate, for measuring`, () => {
  it("serves the named pack of data/packs/boot instead of the deploy manifest's, and says so in words", () => {
    deployManifest(A, 100);
    localPack(A, 100, 1000);
    localPack(B, 50, 500);
    const c = chooseBootPack(repo, B)!;
    expect([c.hash, c.bytes, c.manifest]).toEqual([B, 50, path.join(repo, 'data', 'packs', 'boot', `${B}.manifest.json`)]);
    expect(c.candidate).toBe(`CANDIDATE BOOT PACK ${B}, NOT THE DEPLOY MANIFEST'S`);
    expect(candidateWords(B)).toBe(c.candidate);
  });

  it('reads nothing of deploy/*.json and writes nothing anywhere', () => {
    localPack(B, 50, 500);
    // No deploy directory at all, and one that cannot be parsed: the candidate is chosen all the same.
    expect(chooseBootPack(repo, B)!.hash).toBe(B);
    fs.mkdirSync(path.join(repo, 'deploy'));
    fs.writeFileSync(path.join(repo, 'deploy', 'boot-manifest.json'), 'not json');
    fs.writeFileSync(path.join(repo, 'deploy', 'pack-sets.json'), 'not json');
    const before = fs.readdirSync(repo, { recursive: true }).sort();
    expect(chooseBootPack(repo, B)!.hash).toBe(B);
    expect(fs.readdirSync(repo, { recursive: true }).sort()).toEqual(before);
    expect(fs.readFileSync(path.join(repo, 'deploy', 'boot-manifest.json'), 'utf8')).toBe('not json');
  });

  it('refuses, in words, an id that is no pack id, a pack that is not there, a manifest of another pack and a pack of another size', () => {
    localPack(A, 100, 1000);
    expect(() => chooseBootPack(repo, 'newest')).toThrow(/STACK_BOOT_PACK="newest" is not a pack id/);
    expect(() => chooseBootPack(repo, B)).toThrow(/must both exist/);
    localPack(B, 50, 500, A);
    expect(() => chooseBootPack(repo, B)).toThrow(/is the manifest of pack a{32}/);
    localPack(B, 50, 500);
    fs.writeFileSync(path.join(repo, 'data', 'packs', 'boot', `${B}.pack`), new Uint8Array(49));
    expect(() => chooseBootPack(repo, B)).toThrow(/the pack is 49 bytes, its manifest says 50/);
  });
});

describe('no role, image or production path knows the switch', () => {
  it('the environment the launcher starts a role from holds no STACK_ variable', () => {
    const env = roleBaseEnv({ [BOOT_PACK_SWITCH]: B, STACK_NAME: 'x', STACK_GAME_IDLE: '1', PACKS_BUCKET: 'b', DATABASE_URL: 'u', ROLES: 'shell', PORT: '1', PATH: '/bin', NODE_ENV: 'production' });
    expect(env).toEqual({ PATH: '/bin', NODE_ENV: 'production' });
  });

  it('the variable is named in deploy/local alone: not in a role, the server, the client, the bots, a deploy file or an image', () => {
    const named: string[] = [];
    const skip = new Set(['node_modules', '.git', 'data', 'out', 'dist', 'docs', 'tests', 'public']);
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(e.name) && dir === repoRoot) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== 'node_modules') walk(p);
        } else if (e.isFile() && fs.statSync(p).size < 4_000_000 && !/\.(png|webp|jpg|ogg|wasm|f32|rgb9e5|pack|idx)$/.test(e.name) && fs.readFileSync(p, 'utf8').includes(BOOT_PACK_SWITCH)) {
          named.push(path.relative(repoRoot, p).replaceAll('\\', '/'));
        }
      }
    };
    for (const top of ['deploy', 'server', 'src', 'bots', 'tools', 'labs']) if (fs.existsSync(path.join(repoRoot, top))) walk(path.join(repoRoot, top));
    for (const f of fs.readdirSync(repoRoot)) if (/^(Dockerfile|docker-compose|railway|nixpacks|package\.json$)/i.test(f) && fs.readFileSync(path.join(repoRoot, f), 'utf8').includes(BOOT_PACK_SWITCH)) named.push(f);
    expect(named.sort()).toEqual(['deploy/local/bootPackChoice.ts', 'deploy/local/launcher.ts']);
  });
});
