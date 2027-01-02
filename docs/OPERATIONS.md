# Operations

Running the game, hosting it, and the data it is made of. The design is in [ARCHITECTURE.md](ARCHITECTURE.md).

## 1. Run it locally

Node 24 and an installed Chrome or Edge with WebGPU.

```sh
npm install
npx tsx tools/pack/cli.ts pull                   # terrain, sky and boot pack from the hosted game into data/packs: about 17 GB
npm run stack -- --page=build                    # page, server, Postgres and a stand-in for the bucket; http://127.0.0.1:47202
npm run stack -- --page=build -- <command>       # the same around a command; then everything stops
npm run stack -- status [name] | down [name | --all]
```

- `pull` needs no credential, checks every object against its hash, resumes, and refuses to replace a set packed here
  from other tiles. `--sets=earth,moon,sky,assets` is the least that flies; `--from=https://<shell>` names another deployment.
- `npm run dev` is offline practice on **plain** tiles (`data/tiles`, `data/sky`), which only a machine that baked them has.
- The server reads its ground from the same packs its clients do. `TILES_DIR=<dir>` stands it on a directory instead; it
  refuses one of another bake than the packs it hands out.
- **Several stacks side by side**: `STACK_NAME=<name> HEAVY_CAP_STACK=<n> npm run stack -- --page=dev -- <command>`, up to n on
  the machine at a time, about 1 GB each, in one checkout or in several. State, logs, server bundle and lock are under
  `data/stack/<name>`; the ports are a block of a hundred by the stack's slot (47200, 47300, ...), so read them from `STACK_URL`
  and `STACK_ENDPOINTS`. `--page=dev` builds no page.

**Headless players** (`bots/`) fly on any server by the address of its page, at the pace of the clock everybody shares:

```sh
npm run stack -- --page=dev -- npx tsx bots/run.ts launch         # ten launch at once and reach orbit: about 11 minutes
npm run stack -- --page=dev -- npx tsx bots/run.ts dock           # two launch, meet and dock
npx tsx bots/run.ts dock --base=<page> --run=<name> --leave-standing
npx tsx bots/run.ts station --base=<page> --plan=plain-station --site=madrakah  # five launches make a station, within five hours of the first lift-off
npx tsx bots/observe.ts <page> [--names] [--bodies=all] [--json]  # what is where, from the public documents
```

- `out/bots/<run>` holds the record (`log.jsonl`), what is done (`progress.json`) and the players' keys, which are the only way
  into their accounts: never print or commit them. The same command again goes on where the run was broken off.
- A run ends by scrapping every ship and deleting every account, unless it is told `--leave-standing`. One that failed, or was
  broken off in the middle of that, leaves the rest for its next start.
- `station` is built by goals: the server flies it, and the run only looks in: every five minutes while something flies, else when the next
  piece is due, after six hours at the latest. It waits for a server that is away, and may be stopped at any time; the same command again
  looks in again (within a week: then the server forgets which goals are done). The first piece flies alone; the others go up together
  after it, wait behind it and dock in turn. One that misses them waits up to a day, until the ground has turned under that orbit again.
  Nobody can scrap a piece in orbit: the station stays, and its owner's account with it. So does a tug that was given up before it had
  let go of its piece.
- What they shed on the way up is debris: it goes after 2 hours, on a stack with the local rules never.
- Definitions and ground come from the server; the program is this checkout's. Against a hosted server run them from the
  commit it was deployed from. One address may hold 12 sessions there (`SESSIONS_PER_ADDRESS`; more of them for an hour: section 5)
  and make 30 accounts an hour, 20 of them at once. A run that is not let in whole says why, deletes what it made and stops.

## 2. What is hosted

One image (`deploy/Dockerfile`), its role chosen by `ROLES`. Railway, Hobby plan, region us-east4, one replica each:

| Service | Does | Health check |
|---|---|---|
| `game` | Gateway, simulation, API, public documents, pack list | `/healthz` |
| `shell` | The page, `/endpoints.json`, the packs of the start and of places (`/pack/<hash>.pack`), mirror of the tiles' packs | `/healthz` (200 once the boot pack is loaded) |
| `postgres` | Accounts, ships, checkpoints; a 5 GB volume | |
| `dump` | Every hour at :07, `pg_dump` into the bucket `dumps` | |

Buckets: `packs` (terrain, sky, assets) and `dumps`. The project is addressed by id in `deploy/railway/provision.mjs`, so its
display name may change; **service and bucket names may not**. Modal, environment `fsp`, app `fsp-offsite`: a nightly copy of the
newest dump, and a copy of the packs on request. Never touch the other project in the Railway workspace, and set no
workspace spending limit: it would stop that project too.

**Why the platform checks `/healthz` and not `/readyz`.** Only one game process may hold the universe. In a deploy the new one
loads its ground, reports healthy and waits; Railway then stops the old one, and the new one takes over. It is *ready* only
after that, so a check of `/readyz` would wait for ever. A process that cannot read its definitions, its ground or the stored
universe (whose tables no migration leads on from) never becomes healthy, so a bad deploy leaves the old one running.
People and `smoke.ts` look at `/readyz`.

## 3. First deploy

Done: the page is https://failure-to-orbit.up.railway.app, the game https://failure-to-orbit-game.up.railway.app. To do it again
from nothing, with the `railway` CLI logged in and linked (`railway link`), follow the steps below. Keep the page's domain: pilots'
keys live in the browser under it, so a change costs every pilot their account.

In a new project, first: `railway init`, `railway bucket create packs --region iad` and `railway bucket create dumps --region iad`;
then put the new project's and its environment's ids (`railway status --json`) into `deploy/railway/provision.mjs`.

```sh
railway bucket credentials --bucket packs --json | node deploy/railway/env-from-bucket.mjs PACKS   # once: the key, into .env

# 1. The bucket holds the tiles the image names. An empty one is filled first (section 4).
npx tsx tools/pack/cli.ts verify

# 2. Services, volume, variables, domains, bucket CORS. Prints names, never values.
node deploy/railway/provision.mjs services --dry-run
node deploy/railway/provision.mjs services

# 3. Database settings, once. The first command names the log to read.
node deploy/railway/provision.mjs ops pgsettings
railway restart --service postgres && node deploy/railway/provision.mjs ops-delete

# 4. The program. `deploy` uploads the committed files of HEAD, Railway builds them, and it returns when they run.
node deploy/railway/provision.mjs deploy shell
node deploy/railway/provision.mjs deploy game
node deploy/railway/provision.mjs deploy dump

# 5. From outside: page, documents, packs, CORS, wss, account, pad, launch; it cleans up after itself.
npx tsx tools/dev/smoke.ts https://failure-to-orbit.up.railway.app --wait=300
```

`services` may be run at any time. It sets what follows from the deployment (addresses, ports, roles) and keeps what an operator
tunes: limits, `ADMISSION_CAP`, `LOBBY_NAME`, `LOBBY_REGION`, `OPS_TOKEN`, credentials. `services --retune` puts the game's limits
(8 vCPU, 8 GB) and its `ADMISSION_CAP` back to what the script says. The operator's token is made on the first
run and never printed: read it in Railway's dashboard. After adding a custom domain to `shell`, run `services` again: it is
preferred for the mirror's address, and bucket CORS follows (`provision.mjs cors` does that alone).

## 4. Tiles: one set for everybody

`deploy/pack-sets.json` is the one statement of the tiles in force. The image carries it, the game stands on it and hands it to
clients as `/packs.json`, and `/status.json` states each set's content hash. To change tiles: bake, pack, `check`, upload,
`verify`, commit the two files, then update (section 5).

- `upload` skips what is there, sends indexes last and retries; it refuses a set that is unchecked or was packed from other
  tiles than `data/tiles` holds now. `verify` fails when an object is missing, when a set or the boot pack is of other tiles, and
  when a pack of `deploy/place-packs.json` was made from other definitions, tiles or baking programs than those here (it lists
  them as `stalePlaces`: bake them again and `upload --places`).
- A boot pack of other tiles is not used by any client (the first view then waits for the network); `shell` logs
  `boot-pack-of-other-tiles`.

## 5. Day to day

| Task | How |
|---|---|
| Update | Commit, then `provision.mjs deploy shell`, `deploy game`, `deploy dump`, one after the other; then `smoke.ts <page>`, which fails unless page and game are the checked-out commit. See below |
| Roll back | The same with an older commit: `deploy <service> <commit>`, `smoke.ts <page> --commit=<commit>`. Across a change of the tables or of a document, wipe too. A player has the older page at the next load, whatever the browser kept |
| Logs | `railway logs --service game`: JSON lines. Look for `active`, `tiles-retry`, `writer-stalled`, `recover-retry`, `drain-done`, `row-set-aside`, `document-unread`, `fault-exit` (when the universe's thread was silent, `at` and `stack` in the line say what held it), `pass-slow` (it was held for a second or more and came back), `fatal`, and `terrain-wait`: a ship stands because its ground is not in: one line when it falls behind for it (`over: false`) and one when it flies on, with how long it stood (nobody else waits; many of them mean a slow bucket, and `fto_terrain_standing` in `/metrics` says how many stand now), and `broken-step`: a number of one craft was none, so its step was not taken and the craft was mended and is `held`, `coasting`, `waiting` or `flown on`; nobody else is touched, but it is always a fault of the code: `what` names the numbers, `vesselId` and `tick` the craft and the step to fly again. On `shell`, `egress-refused`: a daily limit turns players away until 00:00 UTC. It names the variable; raising it, or a redeploy of `shell`, opens the day again. `pack-not-read`: the bucket does not hold a pack of `deploy/place-packs.json`, or holds other bytes: `upload --places`. On `game`, `sockets-slowed`: past a daily limit pilots fly on, with less often updated ships around them |
| Reports of devices | `POST /api/field` keeps the newest 500 in the table `field_report`, without a name or an address |
| Performance tests | `OPS_TOKEN=<token> npm run perf:reports -- https://<game>`: what players' tests found, by device, scene, pass and commit, the worst first; `--batch=<name>`, `--compare=<commit>,<commit>`. With `--run=<batch> --reports=20 --hours=24 --page=https://<page>` it prints a link that plays the test and sends its report by itself: the page's root element ends at `data-perf="sent"` with the report's id in `data-perf-id`. `POST /api/perf` keeps the newest 500 of such a round and 500 of players, without a name or an address |
| State | `/readyz`: the commit that runs, and 200 when it serves; `curl -H "x-ops-token: <token>" https://<game>/ops`, below. `/ops.json` has every number of it and more, `/metrics` the same for Prometheus (`fto_*`) |
| A test run from one machine | `curl -H "x-ops-token: <token>" -d '{"sessions":60}' https://<game>/ops/allowance`: for an hour so many pilots may be in from your address (200 at most; `"address"` names another). The cap of the lobby counts them |
| Cost | `node deploy/railway/usage.mjs snapshot`, then `report`: the current billing period, projected to a month |
| Wipe the universe | `deploy shell` if it comes with a release; `railway down --service game`; `provision.mjs ops wipe lobby`; read the log it names for `lobby-wiped`; `ops-delete`; `deploy game`, `deploy dump`; `smoke.ts <page>` |
| Seal credentials | `provision.mjs seal`: irreversible, and then nobody can read them back |
| New key for `dumps` | `node deploy/railway/rotate-dumps.mjs` (also renews the Modal secret) |

**Pages that are open during a deploy.** The image of `shell` takes the hashed files of the builds before it along for 48 hours, at
most 80 MB, so a page opened earlier still loads what it had not asked for yet. The build fetches them from the page that is up
(`/build.json` lists them) and says in its log `keep-previous: <n> of <m> files`. It never stops a deploy: with `no page is named` or
`there is no page to ask` in that log nothing was kept, and an open page that misses a file has to be loaded anew. That goes
for the files of workers too: the page's console then says `the worker's file answered HTTP 404`, and what that worker makes (a cabin, ship
models, ground) is missing until then.
Railway's edge may hand out the page itself for five minutes (`s-maxage`); it forgets it at a deploy.

**The kept page.** A browser that has played keeps the menu of its build (a service worker, `/sw.js`), so a visit without a network
opens the menu and says that there is no connection. A new build's page and files are kept together or not at all. If a worker ever
does harm, set `SW_OFF=1` on `shell`: each browser then drops its worker and all it kept at its next visit. Take it away again with
the build that is right.

**What `/ops` answers.** *Why did the bill rise yesterday:* the table of days has, for each, the hours somebody was connected, the
hours it was awake for nobody and the hours it slept, with what each cost, the means and the bytes sent. Hours awake for nobody are the
fault to look for: the lines above the table say what holds it awake now, and the log has `awake-without-people` for then. (Hours of
a game that did not say whom it ran for stand at the end of the line as "not told apart".) *Why did a
goal not arrive:* `GOALS` lists the last that failed with the reason; `/ops/goal/<id>` has its record, its last fifty lines and the row of
its ship. *Why can nobody get in:* `WHO IS IN` says so when the load keeps the door shut. Every trigger stands beside its threshold,
`MET` where it is past it. What was done is counted from midnight UTC or the start of the process; the log keeps all of it, one line
each: `home`, `home-refused`, `tow`, `range-warning`, `range-destroyed`, `goal`, `goal-over`, `claim`, `roster-out`, `roster-home`,
`allowance`, `admission-shut`, `admission-open`, `deploy-wait`, `deploy-wait-over`.

**The door follows the load.** With one pass in twenty at 16 ms or more, or four fifths of the memory limit held, nobody new is let in:
they queue and are told that the server is busy, the menu says that there is a line, and whoever is in stays in. It opens again a tenth below that.

**The sleeping game.** With nobody online and nothing in flight for ten minutes the game ends the part of itself that holds the
universe (`sleep` in the log) and keeps its sockets, its lease and its clock. It is back (`wake`) for a socket, for a page that asks
`GET /wake` when it is opened, for an operator's seeding, and by itself a minute before anything falls due that needs it: a parked
ship that meets the air. Parked ships coast on meanwhile and no time is lost. `/ops` does not wake it; its first lines say the level, the
memory awake and asleep, and the last wake. Asleep, about 80 to 130 MB are billed from half a minute on. That hangs on the image's
allocator (`LD_PRELOAD` and `MALLOC_CONF` in `deploy/Dockerfile`): set neither for the service. Look into `asleep-memory` (over 200 MB
asleep), `page-cache-kept` (the files of the tiles stay in billed memory), a `wake` with `slow` (over 6 s) and
`awake-without-people` (every hour that nobody is there and something moves, with what it is). With nobody there, a ship that is on the
ground and will not rest for 15 minutes is put to rest where it stands. One that still moves after two hours is put to rest too: in
the last of the air it waits where it is, and flies on when somebody connects. `forced-rest` names the ship: a `module` in the line is
a fault of that part; without one nothing is broken, the ship had only gone on for too long.
Leave Railway's own app sleeping off: it would stop the clock.

**An update, step by step.** `deploy` waits, and exits 1 with the log's address when the new process does not run; stop there: the
old one still does. The page goes first: a page asks the game which version it runs and reloads once into whatever `shell`
serves, so the new page has to be there when the new game answers. In between, open pages play on, and a new visitor reads
"another version" and joins by itself within a minute of the game's change. If `game` then fails, put the page back:
`deploy shell <older commit>`. A `game` that fails with `has tables ... wipe it` in its log needs the row *Wipe*.
Then fly it: `tests/browser/platform/deployed.spec.ts` on a computer, and `deployedPhone.spec.ts` twice, with the server awake and as the first
visitor after it has gone to sleep. What a page is told by a sleeping server differs, and `smoke.ts` wakes it.
A game whose way to store a flight has changed needs no wipe: everything that rests or coasts is there, and what was in flight is
back where it last rested, or on its last closed orbit (`row-set-aside` below, with `back`); one that never had either goes on
from where it last was. **So the old game waits for the ships in the air.** It learns from the new one that it flies another version
(`flight` in `lease-held`), gives nobody a pad any more, tells every pilot how long at most, and goes as soon as no ship is in the air or
under thrust, or after ten minutes. Goals fly on what is in the air or on a coast and leave what stands to the next game; a pilot who
sits on a pad already may still lift off, and is put back there if the flight is not over in time. `/ops` names the ships it waits for, `deploy-wait-over` those that were still under way. Meanwhile
those who are in play on, but Railway sends every new connection to the new game, which is not ready yet: new visitors are told to wait.
So check such a deploy with `smoke.ts <page> --wait=700`. Between games of one version nobody waits: it takes 2 to 3 s, and every flight
goes on. A wipe need not wait either: take the game down.

**The database is away or full.** The game holds every flight where it is, keeps what is not written yet and tries until it can;
`/readyz` answers 503 and `/ops` says what the database says. Do not restart the game: that loses what it keeps. Give the volume
room or bring `postgres` back, and it goes on by itself.

**Back up.** The hourly dump is skipped when nothing changed. Kept: 24 hourly, 14 daily, 8 weekly. A dump is the whole
universe: after a restore the flights that were in progress go on from the moment of the copy.

**Restore.** `railway down --service game`; `ops wipe lobby`; `ops restore` for the newest copy, or `ops restore <key>`; read the
log; `ops-delete`; `deploy game`. Both jobs refuse while a game process holds the universe. A copy of another stored version
needs the commit that wrote it. Tried on the live universe: every ship and callsign was back, 8 minutes after the game was stopped.

**`row-set-aside` in the log.** The starting game could not read a stored row, moved it with all that was stored of its ships to
the table `set_aside`, and opened. The line and `/ops` (`setAside`) name the row, the error and two lists of ships: `back` are those
of a flight nobody can read, which stand where they last rested; `vessels` are gone, and My Ships tells the owner. `document-unread`
names a ship in flight whose document could not be read: it flies on and gets a new one, or its text is kept in the same row when its
flight cannot be read either. No tool puts a row back, nor does an older program alone. After a bad deploy, restore the last dump from before it
(`ops restore <key>`) and deploy the older commit: everybody loses what they flew since. For a ship or two, fix the cause and
tell the player instead.

## 6. Variables

`provision.mjs` sets all that production needs; defaults are in `server/config.ts` and `deploy/roles/egress.ts`.

| Variable | Service | Meaning |
|---|---|---|
| `LOBBY_EPOCH_TICK` | game | The tick a new universe starts at. A living one keeps its own |
| `ADMISSION_CAP` | game | Players at once (60); further ones queue |
| `ADMISSION_PASS_MS`, `ADMISSION_MEMORY_SHARE` | game | The load at which nobody new is let in: the 95th percentile of the passes of the last ten seconds (16 ms), the share of the container's memory limit (0.8) |
| `DRAIN_MAX_S`, `FREEZE_MAX_S` | game | The longest it waits for ships under way when a game of another version takes over (600), and the longest its last write may take (40). The platform's own time is `GAME_DRAIN_S` in `provision.mjs` (620) and has to hold both |
| `ISOLATE_HEAP_MB` | game | The most the universe's thread may hold in objects (3072); past it the thread ends and the process starts anew |
| `SESSIONS_PER_ADDRESS` | game | Players at once from one address (12); a further one is told so and gets in when one leaves |
| `WATCHERS_MAX`, `WATCHERS_PER_ACCOUNT`, `WATCHERS_PER_ADDRESS` | game | Who only watches takes no player's place: 40 at once, 4 of one account, 12 from one address. The server stays awake while a page that watches is shown. How many there are: `fto_watching`, and `admission` in `/ops.json` |
| `ACCOUNTS_PER_ADDRESS_HOUR`, `ACCOUNTS_PER_ADDRESS_BURST` | game | New accounts from one address: 30 an hour, 20 at once (two thirds of the first, if unset) |
| `TRUSTED_PROXIES=edge` | game, shell | The client's address is Railway's `X-Real-IP`; per-address limits count on it |
| `OPS_TOKEN` | game | The operator's door, at least 16 characters |
| `IDLE_LEVEL`, `IDLE_RELEASE_S`, `IDLE_AFTER_TIMER_S` | game | `light` sleeps with nobody there, `warm` only lets the ground go; after 600 s, or 60 s where a due time woke it and nobody came |
| `FORCED_REST_S`, `FORCED_REST_ALL_S` | game | With nobody there, a ship on the ground that will not rest for this long is put to rest (900), then one that still moves at all (7200) |
| `MIRROR_BASE`, `MIRROR_MODE`, `MIRROR_SLICE_BYTES` | game | The shell's mirror as the pack list names it |
| `TILE_CACHE_MB`, `TILE_STORE_MB`, `TILE_STORE_MAX_MB` | game | Pack bytes on disk (1024), decoded tiles kept in memory (256), and how far that may grow while many land at once (768); it is given back when they are done. A landing on a moon nobody else is at takes about 27 MB |
| `ENDPOINT_GATE`, `ENDPOINT_API`, `ENDPOINT_PUB` | shell | Where the page finds the game; the gate is `wss://` |
| `EGRESS_CLIENT_BYTES_PER_DAY`, `EGRESS_MIRROR_…`, `EGRESS_PUBLIC_…`, `EGRESS_BOOT_…` | shell | Daily limits of the build, the packs mirror, the page itself and the packs fetched whole (boot pack, places, things): 10, 4, 2 and 1 GB, then refusal (those packs then come from the bucket) |
| `EGRESS_CLIENT_PER_ADDRESS_BYTES_PER_DAY`, `EGRESS_MIRROR_…`, `EGRESS_PUBLIC_…` | shell | What one address may take of them: 2, 1.5 and 0.05 GB |
| `SW_OFF=1` | shell | Every browser forgets its service worker and what that kept (section 5) |
| `PACK_DIR`, `PLACE_PACKS` | shell | Where it keeps the packs it has read (a temporary directory), and the list of those it may serve (`deploy/place-packs.json`) |
| `PUB_BYTES_PER_DAY`, `API_BYTES_PER_DAY` | game | Daily limits of the public documents and the API: 2 and 0.5 GB. `PUB_SESSION_…`, `API_SESSION_…`: the same for all pilots in the game together, 1 and 0.5 GB. `…_PER_ADDRESS_BYTES_PER_DAY` and `…_PER_ACCOUNT_BYTES_PER_DAY`: one's share. Of the page, the documents and the API an address gets a fifth of its share once half of the day is spent, so it takes more than a hundred addresses to close them |
| `SOCKET_BYTES_PER_DAY`, `SOCKET_PER_ACCOUNT_BYTES_PER_DAY`, `SOCKET_SLOW_BYTES_PER_S` | game | What all pilots together and one account are sent in flight in a day at full rate: 20 and 2 GB. Past either a pilot is slowed to about 8 kB/s, never turned away |

## 7. Capacity and cost

Measured on a development PC with real clients at full throttle; Railway's processors may be slower.

| In flight | vCPU | Memory | Socket traffic |
|---|---|---|---|
| asleep | | 0.1 GB | |
| 0 | | 0.4 GB | |
| 1 | 0.13 | 0.4 GB | 2.4 kB/s |
| 5 | 0.18 | 0.5 GB | 28 kB/s |
| 14 | 0.28 | 0.7 GB | 101 kB/s |

- A cold server reads about 107 MB of ground; on Railway it is healthy after 3 to 4 s and serves after 6. A deploy under two pilots
  at full thrust cost them 2 to 3 s of connection and nothing of their flight.
- The way in, `npm run loading` (the production build on the local stack; device and line emulated, a link to a place and one press):
  seconds until the title can be pressed, the player walks and the picture is whole on a first visit; then walking on a second one.

  | | slow 4G, 1.6 Mbit/s, 150 ms | 4G, 9 Mbit/s, 70 ms | home, 50 Mbit/s, 20 ms | office, 300 Mbit/s, 5 ms |
  |---|---|---|---|---|
  | small phone | 2.4, 14, over 90; 5.8 | 0.9, 6.4, 54; 5.7 | 0.9, 8.2, 37; 6.7 | 0.7, 8.9, 28; 6.1 |
  | good phone | 2.2, 12, over 90; 2.5 | 1.0, 3.7, 53; 2.5 | 0.5, 2.9, 14; 2.4 | 0.7, 3.1, 10; 2.3 |
  | laptop, lite picture | 2.2, 12, over 90; 2.4 | 1.0, 4.1, 52; 2.4 | 0.5, 2.9, 11; 2.2 | 0.2, 3.0, 6; 2.2 |
  | desktop | 2.1, 11, over 90; 1.7 | 0.9, 3.5, 76; 1.5 | 0.4, 2.1, 15; 1.3 | 0.3, 2.1, 6; 1.3 |

  Up to the first step the longest stall is 1.2 to 1.3 s on a small phone and 0.2 to 0.6 s elsewhere; after it 0.2 to 0.45 s on phones
  and under 0.1 s on the others.

  Over slow 4G the title takes 270 kB in 27 requests and the first step 2.0 MB in 45 (2.6 MB on a small phone, where the planet has begun
  to come by then). Most of that is the program (840 kB), the first picture's (240 kB) and the definitions (220 kB); limits hold them in
  `tools/dev/build-client.mjs` and `tests/browser/start/begin.spec.ts`. A desktop then goes on to the full renderer, which takes longer
  than the minute and a half that is watched. Six turns of up to ten minutes; `--lines=`, `--devices=` and `--times=` choose among them,
  `--waterfall="slow 4G, laptop"` shows what was asked for when, and the results lie in `out/loading/<run>`. Other jobs on the processor
  make a small phone's times longer by a half and more: compare builds only when they ran side by side. What a launch waits for is measured by
  `tests/browser/app/start.perf.spec.ts`, and what is asked for when is the table in `src/app/arrivalTable.ts`.
- A desktop page that is closed or loaded again 5 to 12 s after the player's first step leaves the browser compiling its full renderer: the
  next page gets no graphics for 4 to 12 s, and gives up after eight (`ANSWER_MS` in `src/core/gpu/device.ts`). After 25 s it is over.
- A server that slept answers nothing for some ten seconds. The title does not wait for it; who goes on reads "Connecting to the
  universe. One moment." and comes in when it is up.
- Prices: $10 per GB-month of memory, $20 per vCPU-month, $0.05 per GB sent, volume $0.15 and bucket $0.015 per GB-month.
  Bucket reads are free, which is why tiles come from the bucket and why its CORS rule must name the page's origin.
- Estimates, a month: idle $7 to $13; five players round the clock $14 to $18; fourteen $28 to $32. Hobby includes $5.
- Visitors cost more than players: a build is 175 MB (`assets/vehicle` alone 100 MB) and `shell` sends it (135 MB to one who
  launches one ship), so the limit of 10 GB a day is at least 57 first visits. Past it a new visitor gets no game until 00:00 UTC, and is told so. A later visit
  fetches only the files a deploy changed: at least the program, 7.5 MB.
- One address may take 2 GB of it: eight players behind one router, each with a whole build and four returns after deploys, take
  8 x (175 + 4 x 7.5) MB = 1.64 GB. So five addresses that download for its own sake can close the build to new visitors for the
  day; who has it in her browser plays on.
- What $50 a month allows: five players take $18, the other $32 buy 640 GB, 21 GB a day. The daily limits add up to that:
  `shell` 10 + 4 + 2 + 1, `game` 2 + 0.5 for visitors and 1 + 0.5 for pilots, without the sockets. Spent in full every day they cost $31.50. Raising
  `EGRESS_CLIENT_BYTES_PER_DAY` by 10 GB (57 more first visits a day) can cost $15 a month more.
- The sockets are in the $18: five players round the clock are sent 2.4 GB a day. Their limit slows and does not stop, or whoever
  spends it would shut the game. A slowed script that provokes all it can was sent 11 kB/s: bots that hold all sixty places day
  and night cost 20 GB + 60 x 11 kB/s = 77 GB a day, $115 a month; one address (twelve places) 20 GB + 11 GB, $47. `/ops` shows
  the day's bytes beside their limit.
- The owner's ceilings: about $30 a month idle, $50 with five players. Ask before going past them or leaving Hobby.

## 8. Licences and credits

`data/defs/visuals/credits.json` lists every source; the Credits screen shows each one's title, attribution and licence. Add an
entry with every new source. What matters for a public site:

- **Sentinel-2 cloudless**, the ground around Ka Lae and Madrakah: CC BY-NC-SA 4.0. **No commercial use**: replace it before
  the game earns money in any way.
- **The global cloud map** (clouds.matteason.co.uk): the service states **no licence**. Credited, but permission is unproven.
- HYG star catalogue: CC BY-SA 4.0, derived tables included. ESA WorldCover, Solar System Scope, Hubble OPAL maps: CC BY 4.0.
- Copernicus GLO-30 and Terrarium: attribution. NASA and USGS: public domain with credit. Barlow: OFL 1.1; its licence file
  must ship. Sounds: ElevenLabs terms.

## 9. Data and bakes

`data/tiles`, `data/sky` and `data/packs` are not in git and are the only local masters. Bakes read `data/cache` (tens of GB of
downloads), run under `node tools/dev/heavy.mjs --class=bake --`, and each writes a content hash that packs and proofs follow.

| Data | Recipe |
|---|---|
| Earth | `python -I tools/bake/earth/bake.py all`: site, heights, watermask, albedo, night, landcover, globals. `clouds` takes a new live snapshot: the shipped map cannot be made again |
| Moon | `tools/bake/moon/`: `heights_global.py`, `heights_polar.py`, `region.py`, `target.py`, `albedo.py` (LOLA: 8.5 GB) |
| Other bodies, sky | `tools/bake/planet/bake.py <id>`; `tools/bake/sky/bake.py` |
| Height bounds | After any change of heights: `tools/bodies/terrain-bounds-home.ts` (Earth, Moon), `terrain-bounds.ts` (the rest) |
| Pads | `tools/vehicle/pad-layout.ts`, `site-ground.ts survey`, then `verify` |
| Roads, runways and berths of a site | by hand in `data/defs/sites/<site>.earthworks.json`; then `site-ground.ts verify` and `tests/unit/terrain-core/siteWorks.slow.test.ts`, which drives every road |
| Decals | `bake-decals.ts`, always then `decal-coverage.ts`, then `coarse.ts` |
| Sound | Files: `tools/audio/generate.mjs`, `choose.mjs` (best take), then `process.mjs` (ffmpeg with libopus): Opus in WebM. Machines: `npx tsx tools/audio/sources.ts --trim` after a change in `data/defs/audio/sources` |
| Packs | `npx tsx tools/pack/cli.ts tiles`, `files`, `check`, then `boot --build=data/stack/client/<hash>` |
| Packs of things and places | `npx tsx tools/pack/cli.ts places` after any change of parts, structures, materials, sites or tiles, then `upload --places`; `places --check` names the stale ones |
