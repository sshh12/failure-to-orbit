/**
 * The build of the probe's page (probe.html, src/probe), into the directory the game's page was built to. A build of its own: as a
 * second page of the game's build it would cut the game's program into the pieces both use, and a player would fetch thirty files
 * where there are ten.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UserConfig } from 'vite';
import game from '../../vite.config';
import { gameDataPlugin } from './dataPlugin';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { build, ...shared } = game as UserConfig;

export default {
  ...shared,
  plugins: [gameDataPlugin(repoRoot)],
  build: { ...build, emptyOutDir: false, copyPublicDir: false, rollupOptions: { input: { probe: path.join(repoRoot, 'probe.html') } } },
} satisfies UserConfig;
