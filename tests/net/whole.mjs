/**
 * The whole net suite, from one command: `npm run test:net` with no stack around it.
 *
 * Its suites want servers of different settings, and some of them stop, kill or fill theirs, so they are flown in parts
 * with a stack each. The parts run side by side, as many as the gates allow (tools/dev/heavy.mjs); `npm run test:net --
 * part=<name>` runs some of them. Each part's log is out/net/<part>.log.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
/** Stacks at a time, unless HEAVY_CAP_STACK says otherwise. */
const STACKS = '3';

/** `rules`: the stack's rule set, and with it that the part has a stack; `game`: settings of its game process; `env`: what the suites read. */
const PARTS = {
  mix: { rules: 'default', game: { ACCOUNTS_PER_ADDRESS_HOUR: 1000 }, env: { MIX_MINUTES: 10 }, files: ['server/mix'] },
  flights: { rules: 'default', game: { ACCOUNTS_PER_ADDRESS_HOUR: 1000 }, files: ['server/five', 'server/kill', 'server/tail'] },
  database: { rules: 'default', game: { ACCOUNTS_PER_ADDRESS_HOUR: 1000 }, files: ['server/store', 'server/tickets', 'server/databaseTrouble', 'server/lobbyJobs', 'server/rollout', 'server/start', 'server/stall', 'server/pgrestart', 'server/slice', 'server/perfReports'] },
  deploy: { rules: 'default', game: { ACCOUNTS_PER_ADDRESS_HOUR: 1000, DRAIN_MAX_S: 40 }, files: ['server/deploy.slow'] },
  pilots: { rules: 'default', game: { ACCOUNTS_PER_ADDRESS_HOUR: 1000 }, files: ['server/plan', 'server/timeWindow', 'server/near', 'server/dock', 'server/footageBots'] },
  asleep: { rules: 'default', game: { IDLE_RELEASE_S: 20 }, files: ['server/asleep', 'server/walkers'] },
  idle: { rules: 'default', game: { IDLE_LEVEL: 'warm', IDLE_RELEASE_S: 20 }, files: ['server/idle'] },
  expiry: { rules: 'staging', game: { IDLE_LEVEL: 'warm', IDLE_RELEASE_S: 20 }, env: { IDLE_EXPIRY: 1 }, files: ['server/idle'] },
  wreck: { rules: 'default', game: { ACCOUNTS_PER_ADDRESS_HOUR: 1000 }, files: ['server/wreck'] },
  documents: { rules: 'default', game: { ACCOUNTS_PER_ADDRESS_HOUR: 1000, PUB_BYTES_PER_DAY: 8_000_000, PUB_PER_ADDRESS_BYTES_PER_DAY: 300_000, TRUSTED_PROXIES: 'edge' }, files: ['server/pub'] },
  production: { rules: 'default', game: { OPERATOR_SWITCH: 'off', ADMISSION_CAP: 2 }, files: ['server/switch'] },
  busy: { rules: 'default', game: { ADMISSION_PASS_MS: 0.01 }, files: ['server/busy'] },
  observed: { files: ['client/observed'] },
  watched: { files: ['client/watch'] },
  people: { files: ['client/people'] },
  decks: { files: ['client/deck', 'client/deckLanding', 'client/deckLaunch'] },
  riders: { files: ['client/riders'] },
  ten: { files: ['server/ten.slow'] },
  ...Object.fromEntries(['ascent', 'entry', 'touchdown'].map((flight) => [flight, { env: { FLIGHTS: flight }, files: ['client/flights'] }])),
  ...Object.fromEntries([0, 250, 500, 750].map((seed) => [`reversals${seed}`, { env: { REVERSAL_FROM: seed, REVERSAL_COUNT: 250 }, files: ['client/reversals'] }])),
  client: { files: ['client/landings', 'client/cost', 'client/shardRig', 'client/walkers', 'client/join', 'client/town', 'client/towns', 'client/walker', 'client/stagePress', 'client/firmGround', 'client/away'] },
};

const fileOf = (name) => `tests/net/${name}.test.ts`;
const asked = process.argv.slice(2).map((a) => {
  const name = /^part=(.*)$/.exec(a)?.[1];
  if (name === undefined || !Object.hasOwn(PARTS, name)) {
    console.error(`test:net: without a stack around it, it takes part=<name> alone: ${Object.keys(PARTS).join(', ')}`);
    process.exit(2);
  }
  return name;
});
const named = new Set(Object.values(PARTS).flatMap((p) => p.files));
const missing = ['client', 'server'].flatMap((d) => fs.readdirSync(path.join(here, d)).filter((f) => f.endsWith('.test.ts')).map((f) => `${d}/${f.slice(0, -'.test.ts'.length)}`)).filter((f) => !named.has(f));
if (missing.length > 0) {
  console.error(`test:net: no part of tests/net/whole.mjs runs ${missing.map(fileOf).join(', ')}`);
  process.exit(2);
}

const logs = path.join(repoRoot, 'out', 'net');
fs.mkdirSync(logs, { recursive: true });

function run(name) {
  const part = PARTS[name];
  const suites = ['node', 'tools/dev/run-net.mjs', ...part.files.map(fileOf)];
  const command = part.rules ? ['tools/dev/stack.mjs', '--fresh', `--rules=${part.rules}`, '--', ...suites] : ['tools/dev/heavy.mjs', '--class=cpu', '--', ...suites];
  const env = {
    HEAVY_CAP_STACK: STACKS,
    ...process.env,
    ...(part.rules ? { STACK_NAME: `net-${name}` } : { NET_WITHOUT_STACK: '1' }),
    ...Object.fromEntries(Object.entries(part.game ?? {}).map(([k, v]) => [`STACK_GAME_${k}`, String(v)])),
    ...Object.fromEntries(Object.entries(part.env ?? {}).map(([k, v]) => [k, String(v)])),
  };
  const log = path.join(logs, `${name}.log`);
  const out = fs.openSync(log, 'w');
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, command, { cwd: repoRoot, env, stdio: ['ignore', out, out], windowsHide: true });
    child.on('exit', (code) => {
      fs.closeSync(out);
      const said = fs.readFileSync(log, 'utf8').split(/\r?\n/);
      console.log(`${code === 0 ? 'passed' : 'FAILED'}  ${name.padEnd(12)} ${((Date.now() - t0) / 60_000).toFixed(1).padStart(5)} min  ${said.find((l) => /^\s+Tests\s/.test(l))?.trim() ?? 'no tests ran'}`);
      if (code !== 0) console.log(`        ${path.relative(repoRoot, log)}\n${said.filter((l) => /^\s*(FAIL|\w*Error:)/.test(l)).slice(0, 12).map((l) => `        ${l.trim().slice(0, 300)}`).join('\n')}`);
      resolve(code === 0);
    });
  });
}

const parts = asked.length > 0 ? asked : Object.keys(PARTS);
console.log(`test:net: ${parts.join(', ')}; logs in out/net`);
const passed = await Promise.all(parts.map(run));
process.exit(passed.every(Boolean) ? 0 : 1);
