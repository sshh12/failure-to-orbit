/**
 * The role manifest (ARCHITECTURE 16.1): role name -> the module that implements it. The program entry
 * (deploy/main.ts) starts the roles ROLES names from here. One implementation and one owner per role:
 * `shell`, `packs` and `dump` live under deploy/roles (platform-delivery; the dump's schema is
 * server-persistence's), the server is `game` (server/).
 */
import type { RoleModule } from './types';
// A shard's worker isolate runs this same bundle: the module below does something only in such a thread (server/shard/entry.ts).
import '../../server/shard/entry';

export interface RoleEntry {
  load: () => Promise<{ default: RoleModule }>;
  owner: string;
}

export const ROLE_MANIFEST: Record<string, RoleEntry> = {
  shell: { load: () => import('./shell'), owner: 'platform-delivery' },
  packs: { load: () => import('./packs'), owner: 'platform-delivery' },
  dump: { load: () => import('./dump'), owner: 'platform-delivery (schema: server-persistence)' },
  wipe: { load: () => import('./lobby').then((m) => ({ default: m.wipe })), owner: 'operator job' },
  restore: { load: () => import('./lobby').then((m) => ({ default: m.restore })), owner: 'operator job' },
  pgsettings: { load: () => import('./pgsettings'), owner: 'platform-delivery (operator job)' },
  derating: { load: () => import('../bench/derating'), owner: 'platform-delivery (measurement job, D7)' },
  standin: { load: () => import('./standin'), owner: 'platform-delivery (the compose form of the local stack only)' },
  game: { load: () => import('../../server/roles/game'), owner: 'server-persistence' },
};

/** Role names of a ROLES value (`shell,game`). */
export function parseRoles(v: string | undefined): { name: string; role: string }[] {
  const names = (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) throw new Error('ROLES is empty: name the roles this process runs (for example ROLES=shell or ROLES=game)');
  return names.map((name) => {
    if (!ROLE_MANIFEST[name]) throw new Error(`ROLES: unknown role "${name}" (known: ${Object.keys(ROLE_MANIFEST).join(', ')})`);
    return { name, role: name };
  });
}
