import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { stackEndpointsPlugin } from './tools/dev/stackEndpointsPlugin';
import { gameDataPlugin, ISOLATION_HEADERS } from './tools/server/dataPlugin';
import { gatePlugin } from './tools/server/gatePlugin';
import { menuPlugin } from './tools/server/menuPlugin';
import { startChunks } from './tools/server/startChunks';
import { swPlugin } from './tools/server/swPlugin';

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

/**
 * Dev server notes:
 *  - Any `labs/<name>/index.html` is reachable at /labs/<name>/ (Vite serves every HTML file under the root).
 *  - Never hard-code the port in tests: tests/browser/globalSetup.ts starts its own server on a free port.
 *  - /endpoints.json is the endpoint document of the local stack: served from the file
 *    named by STACK_ENDPOINTS, 404 without it (the app then offers Practice only).
 *  - The stack's page is built by `npm run stack:client` (data/stack/client/<source hash>/), that of `npm run check`
 *    and CI by `npm run build` (out/ci/client/). Both use this configuration unchanged (tools/dev/build-client.mjs).
 */
export default defineConfig({
  root: repoRoot,
  resolve: { alias: { '@': path.join(repoRoot, 'src') } },
  // gatePlugin: in a build the capability gate is compiled into index.html and the program becomes an entry
  // chunk that only the gate asks for (tools/server/gatePlugin.ts). swPlugin: the page's service worker, after it.
  plugins: [gameDataPlugin(repoRoot), menuPlugin(repoRoot), stackEndpointsPlugin(ISOLATION_HEADERS), gatePlugin(repoRoot), swPlugin(repoRoot)],
  // The project has no runtime npm dependencies, so there is nothing to pre-bundle. Without this, a cold
  // server globbed every *.html under the root to find entries, which walked data/ (hundreds of thousands
  // of tile files) and held the first page load for minutes. A package that adds a browser dependency
  // lists it in `include`.
  optimizeDeps: { noDiscovery: true, include: [], entries: ['index.html', 'labs/*/index.html'] },
  server: {
    host: '127.0.0.1',
    headers: ISOLATION_HEADERS,
    strictPort: false,
    watch: {
      ignored: ['**/data/**', '**/out/**', '**/dist/**', '**/test-results/**', '**/spikes/**', '**/tools/bake/**'],
    },
  },
  preview: { host: '127.0.0.1', headers: ISOLATION_HEADERS, strictPort: false },
  worker: { format: 'es' },
  build: {
    target: 'es2023',
    sourcemap: true,
    chunkSizeWarningLimit: 4096,
    rollupOptions: { input: { main: path.join(repoRoot, 'index.html') }, output: { codeSplitting: { groups: startChunks(repoRoot) } } },
  },
  // WGSL is imported as text: `import code from './foo.wgsl?raw'`.
  assetsInclude: ['**/*.ktx2', '**/*.ogg', '**/*.opus'],
});
