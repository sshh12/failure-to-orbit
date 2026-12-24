# Architecture

Failure to Orbit is one shared, persistent, true-scale solar system that people fly in from a browser. This file is
the design as it stands. Keep it short: change it in the same commit as the code it describes, and delete what stops
being true. Direction beyond the MVP is in [ROADMAP.md](ROADMAP.md); running and deploying is in
[OPERATIONS.md](OPERATIONS.md); the owner's own words are in [BRIEF.md](BRIEF.md).

## 1. The MVP

A stranger opens a URL in desktop Chrome or Edge, picks a callsign, launches from Earth, and sees other people doing
the same. They can find a friend, rendezvous, dock, crash, leave, come back, and find their ship where it was.

Done means all of these hold on the hosted deployment:

1. Two browsers on different machines see each other's named ships launch, stage and orbit.
2. A first-time player reaches orbit by following on-screen guidance, or by pressing "Autopilot to orbit".
3. A reload, a lost connection and a server redeploy all give the pilot their ship back.
4. A destroyed ship is one click away from another launch.
5. Unsupported devices get a clear explanation, not a broken page.

## 2. Decisions that hold everything together

- **One authority.** The server owns every ship, clock, collision and dock. A client predicts its own surroundings and
  is corrected. Nothing cosmetic is shown as if it had happened.
- **One simulation, shared.** `src/sim` is headless TypeScript with no DOM, GPU, timers, `Date` or `Math.random`. The
  server and the browser run the same code. `tools/dev/boundaries.test.ts` enforces the import rules.
- **The app sees one interface.** `src/app`, `src/ui`, `src/map` and `src/render` depend on `FlightSession` and the
  `SimSnapshot` it returns (`src/core/contracts`), never on which session is behind it. `NetSession` is the shared
  universe; `LocalSession` is offline practice. A future viewer that does not simulate is a third implementation.
  Only two files make sessions, and so name them: `src/app/universeLink.ts` the `NetSession`, `src/app/game.ts` the local
  ones (practice and the scene behind the menu, the rehearsed launch, the graphics calibration's shots).
- **Content is data.** Bodies, vehicles, parts, sites, rules and visuals live in `data/defs`. Engine code never names
  a specific one.
- **Nothing released, nothing compatible.** Until the first public launch a universe may be wiped, and each stored or
  wire format has exactly one version. Bump the version, wipe, move on. After launch, add migrations.

## 3. Layout

| Path | What it is |
|---|---|
| `src/core` | Contracts, maths, geodesy, definition loading, joints, `rights.ts` |
| `src/sim` | Vessels, modules, orbits, contact, docking, damage; islands (section 5) |
| `src/universe` | The shared-universe rules: clocks, rights, pads, claims, documents, keeping (`keep.ts`). Pure and headless. `host/` runs the islands |
| `src/plan` | From a goal and the state of a craft to a plan, its cost and its odds. Pure; nothing in the game asks it yet |
| `src/terrain` | Height authority and tile streaming, shared by physics and rendering |
| `src/net` | Wire protocol: codec, framing, transports, time sync |
| `src/client` | The browser's network side: `NetSession`, identity, endpoints, polling, planning |
| `src/session` | `LocalSession` (practice) and what both sessions share |
| `src/app`, `src/shell` | The program, the menu and the spawn flow |
| `src/render`, `src/ui`, `src/map`, `src/audio`, `src/camera`, `src/input` | Presentation |
| `src/pilot` | What flies or advises on the public controls and the snapshot alone: the ascent autopilot, the launch guide, why a ship was lost, test pilots, bots |
| `src/gate`, `src/bench` | Device check and automatic graphics settings |
| `server` | Gateway, shard, directory host, Postgres store, public documents |
| `bots` | Players without a page: missions that send only what a page can send |
| `deploy` | One image and its roles, the local stack, Railway scripts |
| `tools` | Bakes, packs, asset recipes, development tools |
| `tests` | `unit`, `universe` (rules and fuzz), `net` (real processes), `mission` (full flight), `browser` |

## 4. Numbers and conventions

- SI units, radians, `f64` in the simulation. The renderer is camera-relative: positions go to the GPU as offsets.
- Time is an integer **tick**, 1/120 s since J2000. Controls apply every 4 ticks. State at a tick depends on the tick,
  never on the route there. Ephemerides use `JD(TDB) = 2451545 + (ut + 69.184) / 86400`; leaving out the offset puts
  Phobos more than a degree off.
- Never subtract two heliocentric positions of nearby craft: work from the island's reference orbit.
- Fixed orders: vessels by id, parts by index, inputs by (tick, principal, sequence).
- Replay is bit-identical only on one Node build. Browsers and Node differ in the last bit of most transcendental
  functions, so **client and server compare with tolerances, never with hashes**.
- Ids: `/` joins craft and part, `.` marks a broken-off piece. Nothing parses an id. A craft keeps its id for good; the id of the
  vessel that carries it changes at a dock and a split.
- No result may depend on what the terrain cache happens to hold.

## 5. Simulation

Everything with rigid-body physics is a **vessel**: a tree of parts belonging to one or more **craft** joined by dock
links. Ships, docked assemblies, debris and, later, stations and rovers are all vessels. A craft has an owner (section 6).

A part does what its **modules** do. A kind of module is one file in `src/sim/modules` and one line in its index: its forces,
and a table of its fields that codec, documents and snapshot all read. No switch knows the kinds.

What people will stand on, open, sit in or drive is a **thing** (`data/defs/things`): its form, its physics and its look, a file
each, made of kits (`data/defs/kits`). Physics reads the form and never the look. The game steps and draws none of them yet.

Vessels near each other share an **island**, the unit that is stepped at 120 Hz and the unit of replication. Islands
form, merge and split as vessels approach and part. A vessel that is coasting alone is a conic **on rails** and costs
almost nothing; only while its pilot or its SAS turns it in real time is it stepped, since rails freeze the attitude.
A landed or parked vessel is a **row** in the directory and its stored document, and no object: it is built when
somebody comes near it, and put away again when nobody has looked at it for a while. What stands still costs a server its
row and its text, however much of it there is.

How long a thing is kept is worked out from when its owners were last seen, never written down: one visit keeps everything an
account and its crews own. A vehicle nobody came back to for 180 days, a station for a year, is **anybody's**: the first to
take it owns it, and until then it is its owner's again as soon as they are seen. Age removes only wrecks and debris. A
universe that runs full takes what was left behind, the longest left first, and never what an owner seen in the last month has.
Over a quota a launch is refused with a list of what stands unused; nothing is removed for it.

Gravity is patched conics with spheres of influence; drag, heating, contact, breakage, docking and undocking are
integrated. Bodies follow ephemerides fitted to JPL Horizons.

Two docked ships are one vessel with one **helm**. The heavier ship's pilot keeps it; when that pilot leaves, it passes
to the other pilot aboard. The helm alone steers; each pilot still fires, lights and undocks their own craft, so nobody
can be held. Undocking gives each pilot their own ship back. Capture needs both ports open, and each is its owner's to
open.

## 6. Whose it is

Whoever acts is a **principal** (`src/universe/principal.ts`): an account's session or one of its goals, each with a seat, a clock
and inputs of its own. Rights, quotas, friends and notices go by its account. A craft has an owner (an account, a crew, the
world, nobody) and says who may **use** it, **take** it and **edit** it; what it does not say is usual for its kind. `mayUse` in
`src/core/rights.ts` is the one answer to who may, and one table in `src/universe/access.ts` says which deed asks for
which. A craft counts on the quota of whoever launched, placed or took it.

## 7. Time in a shared universe

Three rules, which are all a player needs:

1. **There is one live clock.** Everyone starts on it.
2. **Warping takes you into the future, alone.** Your ship leaves the live clock and nobody else is dragged along.
3. **You can always jump forward to someone, never back.** A friend ahead of you is a JOIN away; a friend behind you
   can be INVITED.

Ships touch only when they are at the same moment. A ship's position in time never goes back. A ship left coasting is
solid to anyone who arrives after its last commit. Nothing tunnels through warp: every fast-forward is screened, and
drops to 1x before an encounter. The rules live in `src/universe/timeRules.ts` and `clockPlan.ts`. The engine also has
meetings, ask-to-advance, hold and follow; the interface does not offer them.

An invitation (`commands.invite`) is a prompt on the other pilot's screen; accepting it is their own jump, screened as
any other. A launch may start on the live clock or on the clock of a pilot who is flying (`SpawnSlot` kind `clock`): that
is how a friend's link (`?join=<callsign>`) brings somebody to a friend who is ahead.

Two pilots in docked ships are in one ship and at one time. Neither jumps while the other is there and online: a Join is
refused with who is docked, and they undock first. A warp needs the word of both, from the moment they dock to the moment
they undock and not a second longer (`companyChanged`); until both have said yes neither leaves the clock they are on, and
who asked takes the question back by slowing down. Either slows both, and a faster rate that one of them gave up does not
come back when the two part. Who only flies beside them was not asked and stays behind. A ship that another is about to
hit cannot leave by a warp; one that merely stands beside it, comes in as to dock, or drifts away after the undock, can.

A pad is booked in the time of the rocket that stands on it, and the booking goes with the rocket to whatever clock it is
put on. The range takes a rocket off its pad when its stay is over, and never one that has lifted off: the pad waits
until that one is clear.

## 8. Network

One WebSocket per player. The client stamps inputs with ticks and runs its own island ahead of the server by about one
round trip. Corrections restore and replay from a one-second ring. Outcomes that cross a threshold (breakage,
touchdown, docking) are never predicted; they are shown when the server says so. Ships in other islands arrive as
interpolated samples. When a client is in any doubt it asks for the island again: a full launch stack is about 7 kB.
Do not add reconciliation special cases to avoid a resync.

**A lost link.** The page draws on for a moment, then holds the picture where the ship was last seen and says so; no
lever is sent and no autopilot steers by it. It tries again every two seconds while the seat is held. When the link is
back the picture goes to the island the server sends, backwards too if the server's clock stood, and flies on from
there. The server meanwhile releases an absent pilot's stick; a ship whose SAS is off is held where it points. Her
engines are shut as soon as the ship stays out of the air without them for as long as her seat is held, so a climb goes
on until she can find it still up there and a burn in orbit does not run on. A clock of her own above 1x stands while she
is alone on it. Nobody else's time stops with hers: for a pilot who flies on it, joins it or launches at it, it goes on at
1x. All of it goes by whose hands are on the levers, not by the link: a second page of hers takes the session over and
opens in its menu, and her ship is an absent pilot's until that page goes back to it.

What pilots know of each other is in two stores of the link: the roster (who is online, their ship, place and time
against mine) and the feed (news of pilots, and quick phrases, both limited by the server). There is no free text between
players: phrases are chosen from `QUICK_PHRASES`.

A pilot whose ship ended keeps being sent its island until they leave it or it closes: the page draws the others where
the server has them instead of flying them on by itself.

Public, slow-moving facts (who is online, the ship census, pad boards) are cacheable HTTP documents from the `pub`
module, not socket traffic.

## 9. Persistence

Postgres holds accounts, vessels, claims and island checkpoints. **Write, then tell**: no client hears of a decision
before its batch is durable. A server that is away stops the clock of everything: a restarted one restores the islands
where they were. A flight under power or in the air waits for its pilots, and everything on its clock waits with it, for
a few seconds at most (`time.resumeWindow`; longer after a new build, when the pages load anew). Then all of them fly on
together, and who is still away is away as after a lost link. A seat is held for `disconnect.reconnectGrace`. A stored
row that cannot be read is set aside and logged; it must never keep the universe from opening.

With nobody online and nothing in flight the game process ends the worker that holds the universe (`server/roles/idle.ts`). The
universe is not away then: its clock runs on in the process, and at the next wake it is restored from the store at the time it is
by now, with whatever fell due done at its own instant. A timer that somebody has to be there for says so where its kind is
declared (`wakes`, `src/universe/timers.ts`); all others wait for the next wake. A ship that has been in the air for hours with
nobody there is a row that no clock paces: its flight goes on when somebody connects (`fatesGoOn`, `src/universe/fates.ts`).

What rests or coasts is stored as a **document** (`src/universe/documents.ts`): JSON that names a ship's vehicle and says only
what differs from it, so any later build makes the ship by its own definitions. Bytes of a codec are stored only of flights
under way, and every flying ship has a document too, of where it last could be put away. A build that cannot read the flights
of the one before puts those ships back there. A ship whose vehicle no build knows is a solid box until one does.

Identity is an anonymous device credential with a recovery code. An account record is separate from the credential, so
other sign-in methods can be attached later.

## 10. Rendering

Raw WebGPU, deferred, camera-relative, one continuous scene from pad to deep space. Features (`RenderFeature`) are
registered with the core and draw from the snapshot; see [RENDER_API.md](RENDER_API.md). Rendering never feeds back
into the simulation. The ground that is drawn is the ground that is hit, because both read `src/terrain`.

No page repairs a lost graphics device or a frame that threw: it is loaded anew, back into its flight
(`src/app/comeBack.ts`), by itself for a lost device, else at the press of the last screen's button.

## 11. Assets and terrain delivery

Baked tiles are packed into content-addressed packs in a bucket. Browsers and the server's height authority read the
same packs by range request, so there is no volume to fill and both always stand on the same ground. The pack list
(`/packs.json`) names the set in force.

A page reads through one worker (`packReaderWorker`), which every other thread asks. A bucket takes some 0.3 s to answer a
range whatever its size, and a browser opens six connections to it. So six requests are out at a time, what waits is merged
with its neighbours in the pack, and ranges are read past the browser's HTTP cache, which would answer those of one pack
one after another. What a pilot waits for leaves first (`TileSource.tile`, `first`): the ground his craft is simulated on,
and on the way down to it the tiles by the craft. A long file goes in pieces, so nothing waits for the whole of it. What it
has read it keeps in the origin-private file system (`opfsCache.ts`), so a return visit downloads only what is new.
A read the network failed is asked again for as long as it takes: nobody behind the worker sees it.

## 12. Tests

| Suite | Command | When |
|---|---|---|
| Types, boundaries, fast units | `npm run check` | every commit, and CI |
| All units, including slow ones | `npm run test:slow` | before a deploy |
| Real server processes and Postgres | `npm run test:net` | changes to server, net or client |
| Two browsers against the stack | `npm run e2e:multiplayer` | changes to the player's path |
| Full Earth-Moon-Earth flight | `npm run test:mission` | changes to the simulation |
| Ten players without a page, to orbit | `npm run stack -- --page=dev -- npx tsx bots/run.ts launch` | before a deploy |

Tests assert what a player or operator would notice. Do not add tests of tooling, of documents or of source text.
