# Operations

Running the game, hosting it, and the data it is made of. The design is in [ARCHITECTURE.md](ARCHITECTURE.md).

## 1. Run it locally

Node 24 and an installed Chrome or Edge with WebGPU.

```sh
npm install
npx tsx tools/pack/cli.ts pull                   # terrain, sky and boot pack from the hosted game into data/packs: about 17 GB
npm run stack -- --page=build                    # page, server, Postgres and a stand-in for the bucket; http://127.0.0.1:47202
npm run stack -- --page=build -- <command>       # the same around a command; then everything stops
npm run stack -- status | down
```

- `pull` needs no credential, checks every object against its hash, resumes, and refuses to replace a set packed here
  from other tiles. `--sets=earth,moon,sky,assets` is the least that flies; `--from=https://<shell>` names another deployment.
- `npm run dev` is offline practice on **plain** tiles (`data/tiles`, `data/sky`), which only a machine that baked them has.
- The server reads its ground from the same packs its clients do. `TILES_DIR=<dir>` stands it on a directory instead; it
  refuses one of another bake than the packs it hands out.

## 2. What is hosted

One image (`deploy/Dockerfile`), its role chosen by `ROLES`. Railway, Hobby plan, region us-east4, one replica each:

| Service | Does | Health check |
|---|---|---|
| `game` | Gateway, simulation, API, public documents, pack list | `/healthz` |
| `shell` | The page, `/endpoints.json`, boot pack, mirror of the packs | `/healthz` (200 once the boot pack is loaded) |
| `postgres` | Accounts, ships, checkpoints; a 5 GB volume | |
| `dump` | Every hour at :07, `pg_dump` into the bucket `dumps` | |

Buckets: `packs` (terrain, sky, assets) and `dumps`. The project is addressed by id in `deploy/railway/provision.mjs`, so its
display name may change; **service and bucket names may not**. Modal, environment `fsp`, app `fsp-offsite`: a nightly copy of the
newest dump, and a copy of the packs on request. Never touch the other project in the Railway workspace, and set no
workspace spending limit: it would stop that project too.

**Why the platform checks `/healthz` and not `/readyz`.** Only one game process may hold the universe. In a deploy the new one
loads its ground, reports healthy and waits; Railway then stops the old one, and the new one takes over. It is *ready* only
after that, so a check of `/readyz` would wait for ever. A process that cannot read its definitions, its ground or the stored
universe (written by another version of the tables or codecs) never becomes healthy, so a bad deploy leaves the old one running.
People and `smoke.ts` look at `/readyz`.

## 3. First deploy

Done: the page is https://failure-to-orbit.up.railway.app, the game https://failure-to-orbit-game.up.railway.app. To do it again
from nothing, with the `railway` CLI logged in and linked (`railway link`), follow the steps below. Keep the page's domain: pilots'
keys live in the browser under it, so a change costs every pilot their account unless they kept their recovery code.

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
tunes: limits, `ADMISSION_CAP`, `LOBBY_NAME`, `LOBBY_REGION`, `OPS_TOKEN`, credentials. The operator's token is made on the first
run and never printed: read it in Railway's dashboard. After adding a custom domain to `shell`, run `services` again: it is
preferred for the mirror's address, and bucket CORS follows (`provision.mjs cors` does that alone).

## 4. Tiles: one set for everybody

`deploy/pack-sets.json` is the one statement of the tiles in force. The image carries it, the game stands on it and hands it to
clients as `/packs.json`, and `/status.json` states each set's content hash. To change tiles: bake, pack, `check`, upload,
`verify`, commit the two files, then update (section 5).

- `upload` skips what is there, sends indexes last and retries; it refuses a set that is unchecked or was packed from other
  tiles than `data/tiles` holds now. `verify` fails when an object is missing or a set or the boot pack is of other tiles.
- A boot pack of other tiles is not used by any client (the first view then waits for the network); `shell` logs
  `boot-pack-of-other-tiles`.

## 5. Day to day

| Task | How |
|---|---|
| Update | Commit, then `provision.mjs deploy shell`, `deploy game`, `deploy dump`, one after the other; then `smoke.ts <page>`, which fails unless page and game are the checked-out commit. See below |
| Roll back | The same with an older commit: `deploy <service> <commit>`, `smoke.ts <page> --commit=<commit>`. Across a change of stored format, wipe too |
| Logs | `railway logs --service game`: JSON lines. Look for `active`, `tiles-retry`, `writer-stalled`, `recover-retry`, `drain-done`, `row-set-aside`, `fault-exit`, `fatal` |
| State | `/readyz`: the commit that runs, and 200 when it serves; `curl -H "x-ops-token: <token>" https://<game>/ops`: flights held for the database and why, rows set aside, load, budgets, cost. `/metrics` for Prometheus |
| Cost | `node deploy/railway/usage.mjs snapshot`, then `report`: the current billing period, projected to a month |
| Wipe the universe | `deploy shell` if it comes with a release; `railway down --service game`; `provision.mjs ops wipe lobby`; read the log it names for `lobby-wiped`; `ops-delete`; `deploy game`, `deploy dump`; `smoke.ts <page>` |
| Seal credentials | `provision.mjs seal`: irreversible, and then nobody can read them back |
| New key for `dumps` | `node deploy/railway/rotate-dumps.mjs` (also renews the Modal secret) |

**An update, step by step.** `deploy` waits, and exits 1 with the log's address when the new process does not run; stop there: the
old one still does. The page goes first: a page asks the game which version it runs and reloads once into whatever `shell`
serves, so the new page has to be there when the new game answers. In between, open pages play on, and a new visitor reads
"another version" and joins by itself within a minute of the game's change. If `game` then fails, put the page back:
`deploy shell <older commit>`. A `game` that fails with `is of schema version ... wipe it` in its log needs the row *Wipe*.

**The database is away or full.** The game holds every flight where it is, keeps what is not written yet and tries until it can;
`/readyz` answers 503 and `/ops` says what the database says. Do not restart the game: that loses what it keeps. Give the volume
room or bring `postgres` back, and it goes on by itself.

**Back up.** The hourly dump is skipped when nothing changed. Kept: 24 hourly, 14 daily, 8 weekly. A dump is the whole
universe: after a restore the flights that were in progress go on from the moment of the copy.

**Restore.** `railway down --service game`; `ops wipe lobby`; `ops restore` for the newest copy, or `ops restore <key>`; read the
log; `ops-delete`; `deploy game`. Both jobs refuse while a game process holds the universe. A copy of another stored version
needs the commit that wrote it. Try it once before it is needed.

**`row-set-aside` in the log.** The starting game could not read a stored row, moved it with all that was stored of its ships to
the table `set_aside`, and opened without them; My Ships tells the owner. The line and `/ops` (`setAside`) name the row, the error
and the ships. No tool puts a row back, nor does an older program alone. After a bad deploy, restore the last dump from before it
(`ops restore <key>`) and deploy the older commit: everybody loses what they flew since. For a ship or two, fix the cause and
tell the player instead.

## 6. Variables

`provision.mjs` sets all that production needs; defaults are in `server/config.ts` and `deploy/roles/egress.ts`.

| Variable | Service | Meaning |
|---|---|---|
| `LOBBY_EPOCH_TICK` | game | The tick a new universe starts at. A living one keeps its own |
| `ADMISSION_CAP` | game | Players at once (20); further ones queue |
| `ACCOUNTS_PER_ADDRESS_HOUR`, `ACCOUNTS_PER_ADDRESS_BURST` | game | New accounts from one address: 30 an hour, 20 at once (two thirds of the first, if unset) |
| `TRUSTED_PROXIES=edge` | game, shell | The client's address is Railway's `X-Real-IP`; per-address limits count on it |
| `OPS_TOKEN` | game | The operator's door, at least 16 characters |
| `MIRROR_BASE`, `MIRROR_MODE`, `MIRROR_SLICE_BYTES` | game | The shell's mirror as the pack list names it |
| `TILE_CACHE_MB`, `TILE_STORE_MB` | game | Pack bytes on disk (1024) and decoded tiles in memory (256) |
| `ENDPOINT_GATE`, `ENDPOINT_API`, `ENDPOINT_PUB` | shell | Where the page finds the game; the gate is `wss://` |
| `EGRESS_CLIENT_BYTES_PER_DAY`, `EGRESS_BOOT_BYTES_PER_DAY`, `EGRESS_MIRROR_BYTES_PER_DAY` | shell | Daily limits: 10, 1 and 8 GB, then refusal |

## 7. Capacity and cost

Measured on a development PC with real clients at full throttle; Railway's processors may be slower.

| In flight | vCPU | Memory | Socket traffic |
|---|---|---|---|
| 0 | | 0.4 GB | |
| 1 | 0.13 | 0.4 GB | 2.4 kB/s |
| 5 | 0.18 | 0.5 GB | 28 kB/s |
| 14 | 0.28 | 0.7 GB | 101 kB/s |

- A cold server reads about 107 MB of ground, is healthy after 2 to 5 s and serves after 3 to 8 s (the longer times: over a home
  connection from the deployed mirror; from beside the bucket it is not measured).
- Prices: $10 per GB-month of memory, $20 per vCPU-month, $0.05 per GB sent, volume $0.15 and bucket $0.015 per GB-month.
  Bucket reads are free, which is why tiles come from the bucket and why its CORS rule must name the page's origin.
- Estimates, a month: idle $7 to $13; five players round the clock $14 to $18; fourteen $28 to $32. Hobby includes $5.
- Visitors cost more than players: a build is 175 MB (`assets/vehicle` alone 100 MB) and `shell` sends it, so the limit of
  10 GB a day is at least 57 first visits. Past it a new visitor gets no game until 00:00 UTC.
- What $50 a month allows: five players take $18, the other $32 buy 640 GB, 21 GB a day. `shell`'s limits add up to that:
  client 10, mirror 8, other answers 2, boot pack 1. Spent in full every day they cost $31.50. Raising
  `EGRESS_CLIENT_BYTES_PER_DAY` by 10 GB (57 more first visits a day) can cost $15 a month more.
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
| Decals | `bake-decals.ts`, always then `decal-coverage.ts`, then `coarse.ts` |
| Sound | `tools/audio/generate.mjs`, then `process.mjs` (ffmpeg) |
| Packs | `npx tsx tools/pack/cli.ts tiles`, `files`, `check`, then `boot --build=data/stack/client/<hash>` |
