# Architecture

Failure to Orbit is one shared, persistent, true-scale solar system that people live in from a browser: they fly in it today, and
will walk, drive, sail and build in it. This file is the design as it stands. Keep it short: change it in the same commit as the
code it describes, and delete what stops being true. Where it goes from here is in [ROADMAP.md](ROADMAP.md); running and
deploying is in [OPERATIONS.md](OPERATIONS.md); the owner's own words are in [BRIEF.md](BRIEF.md).

A mark such as **(W3)** means: decided, its types and its place are in the code, the game does not do it yet; the work comes in
that wave of the present pass. Whoever lands it removes the mark. What carries no mark works.

## 1. What must always work

1. Two browsers on different machines see each other's named ships launch, stage and orbit.
2. A first-time player reaches orbit by following on-screen guidance, or by *Auto*, which flies the goal they pick.
3. A reload, a lost connection and a server redeploy all give people back their ship, and later their place and their town (W2).
4. A destroyed ship is one click away from another launch.
5. A device that cannot draw the world says why; it still opens the menu.
6. With nobody online and nothing due the server sleeps. It costs what an empty process costs.

## 2. Decisions that hold everything together

- **One authority.** The server owns every craft, clock, collision and dock, and every person. A client predicts its own
  surroundings and is corrected. Nothing cosmetic is shown as if it had happened.
- **One simulation, shared.** `src/sim` and `src/plan` are headless TypeScript with no DOM, GPU, timers, `Date` or
  `Math.random`. The server and the browser run the same code. `tools/dev/boundaries.test.ts` enforces the import rules.
  What picture, sound and simulation all compute (poses of joints, the sea, rights) lives in `src/core`.
- **The app sees one interface.** `src/app`, `src/ui`, `src/map` and `src/render` depend on `FlightSession` and the
  `SimSnapshot` it returns (`src/core/contracts`), never on which session is behind it. Only two files make sessions, and so
  name them: `src/app/universeLink.ts` the `NetSession`, `src/app/game.ts` the local ones (practice and the scene behind the
  menu, the rehearsed launch, the graphics calibration's shots).
- **Content is data.** Bodies, things, parts, sites, plans, controls, rules and visuals live in `data/defs`. Engine code
  never names a specific one, no list in code can be extended only by editing a switch: module kinds, assist laws, actions,
  uses and legs are registries, one file a kind and one line in an index.
- **Three lifetimes.** What moves is bytes in an island. What rests, belongs to somebody or was built is a document that
  explains itself. What the world always has is a formula (W3). Bytes may be dropped at a deploy, documents never.
- **Nothing released, nothing compatible.** Until the first town stands for good on the live site a deploy may wipe, and
  each stored or wire format has exactly one version. After that a document that changes brings the step from its old form.

## 3. Layout

| Path | What it is |
|---|---|
| `src/core` | Contracts, maths, geodesy, definition loading, forms and joints, `rights.ts` |
| `src/sim` | Vessels, modules, orbits, contact, damage, `island`, `control`. `hull`: ships on the swell. Beside them, not stepped yet: `assembly`, `settlement`, `person` |
| `src/plan` | The autopilot: from a goal and the state of a craft to a plan, its cost and its odds, and the legs that fly it. Pure; practice flies by it |
| `src/universe` | The shared-universe rules: clocks, rights, pads, claims, documents, keeping. Pure and headless. `host/` runs the islands |
| `src/terrain` | Height authority, earthworks and tile streaming, shared by physics and rendering |
| `src/net` | Wire protocol: codec, framing, transports, time sync, both ends of a session |
| `src/client` | The browser's network side. `link`: the socket, the account's stores and the requests, without simulation; `net`: `NetSession`, the flight that comes aboard the link; tracks, documents, identity |
| `src/session` | `LocalSession` (practice) and what both sessions share |
| `src/app`, `src/shell` | The program, the menu and the start. `app/start` holds what the menu needs before the program is there |
| `src/render` (`lite`, `shared`, the rest is full), `src/ui`, `src/map`, `src/audio`, `src/camera`, `src/input` | Presentation |
| `src/pilot` | What flies or advises on the public controls and the snapshot alone: the ascent autopilot, the launch guide, why a ship was lost, until `src/plan` has replaced them (W7) |
| `src/sw` | The service worker: which files of a build a browser keeps, and when it answers with them |
| `src/gate`, `src/bench`, `src/probe`, `src/perf` | Device check, automatic graphics settings, the page that measures any device, the performance test a player can send in |
| `server` | Gateway, shard, Postgres store, public documents, sleep; the house of goals (W2) |
| `bots` | Players without a page: missions that send only what a page can send |
| `deploy` | One image and its roles, the local stack, Railway scripts |
| `tools` | Bakes, packs, the check of things, development tools |
| `tests` | `unit`, `universe` (rules and fuzz), `net` (real processes), `mission` (full flight), `browser` |

## 4. Numbers and conventions

- SI units, radians, `f64` in the simulation. The renderer is camera-relative: positions go to the GPU as offsets.
- Time is an integer **tick**, 1/120 s since J2000. Controls apply every 4 ticks, contact every quarter of one. State at a tick
  depends on the tick, never on the route there. Ephemerides use `JD(TDB) = 2451545 + (ut + 69.184) / 86400`; leaving out the
  offset puts Phobos more than a degree off. **Up-time** is the server's own running time, the same for all clocks.
- Never subtract two heliocentric positions of nearby craft: work from the island's reference orbit.
- Fixed orders: vessels by id, parts by index, inputs by (tick, principal, sequence), persons by account.
- Replay is bit-identical only on one Node build. Browsers and Node differ in the last bit of most transcendental
  functions, so **client and server compare with tolerances, never with hashes**.
- Ids: `/` joins craft and part, `.` marks a broken-off piece, `#` an instance of a world thing. Nothing parses an id. A craft
  keeps its id for good; the id of the vessel that carries it changes at a dock and a split.
- No result may depend on what the terrain cache happens to hold.
- Vessel axes: +Y nose, +X starboard, +Z up when it stands on its wheels.

## 5. Things

What people will stand on, open, sit in or drive is a **thing** (`data/defs/things`), a folder of three files: **form** (solids,
zones, doors, joints, ladders, stations, sockets: the shape everybody agrees on), **physics** (masses and modules), **look**
(picture and voice). Kits are pieces of form and look with parameters. Physics reads the form and never the mesh; the look reads
the form and never the physics. A thing without a look is drawn from its solids in grey, so it can be used the day its form
exists. A joint moves by one smooth law in time, computed alike by simulation, picture and sound. The things are made and held to
their forms by `npm run things`; the game steps none of them yet (W3). Rockets are vehicles of parts (`data/defs/vehicles`, `parts`).

A **part** does what its **modules** do. A module kind declares its fields, its channels and its phases in one file of
`src/sim/modules`; codec, wire, documents and snapshot read that table. No switch knows the kinds.

Crafts that are joined are one **assembly**: parts, crafts and the links between them. A link is a dock or a latch; a weld (W1);
a load stowed in a bay by its port, which its carrier takes along where it would leave a ship that docked there. What
walks, flows, conducts or breathes through an assembly is one question, `reach`, with another word for what passes. A cargo is a
craft with its own id from the pad on, in a rocket's bay, on a truck, in a town (W1). An assembly has one of two carriers:

- a **vessel**, when it can move;
- a **settlement**, when it stands: a document that is solid on every clock and is not stepped (W2). A module that is anchored
  leaves its vessel and joins the document in one batch, and leaves it the same way. Anchoring and lifting are done in the
  present, and look at who stands there on any clock.

People ask a town for something (`SettlementAsk`); what has happened is a `SettlementChange`, which server and client apply with
the same function. Orders to a door or a crane come only from the server's own code, after it has judged who stands where.
A page is told once which towns are near, takes their documents, and from then on hears only what changes: its own island stands
against the same walls, and its doors move by the same law of time.
A town follows a **plan**, which is data: slots, and sites that were measured on the real ground. It belongs to no world: what a
module meets (pressure, air, heat, weight, ground) comes from the body at that point. A station is a vessel; its project is a
settlement without a site, whose slots are filled by docking, the first one by reaching the plan's orbit.

## 6. Simulation

Everything with rigid-body physics is a **vessel**: a tree of parts belonging to one or more craft. Vessels near each other share an
**island**, the unit that is stepped at 120 Hz and the unit of replication. Islands form, merge and split as vessels approach and
part. A vessel that coasts alone is a conic **on rails** and costs almost nothing; only while its pilot or its attitude hold turns it in
real time is it stepped, since rails freeze the attitude. What is parked is a row and a document, is built again when somebody comes
near, and is put away when nobody has looked at it for a while.

Every position is in a **frame**: orbit, body, a part or joint of a craft, a settlement. Wheels, legs, hulls, hooks and feet ask
one question of the world, `support.cast`, and get a surface with its velocity, whether it is ground, a town's floor (W1) or a deck
in a turn (W2). There is no rider mode. What rests on something is **held** by it: it sends nothing and costs nothing until it is
disturbed (on the ground; on what moves: W2).

A **ship** floats by the formulas of `src/sim/hull`, which her modules (hull, screw, rudder) put to work. Lying still along a pier's fenders or
told to anchor she is held: where she lies then follows from the swell by formula (`src/sim/support/moored.ts`), so she moves and
costs nothing to say. The law `sail` keeps her heading and speed and lays her along a berth with the harbour's tugs; it needs the
`handling` of her vehicle, which `npm run trials` measures.

A powered joint takes along whoever is held on it and, as a branch of its vessel, whatever its latches hold. Where all of that is follows
from what the joint was last sent to do and from the tick, so nothing is told while it moves. Only the server judges whether a load
is too heavy or somebody is in the way, and says so with an input; so it does when one that had to wait or was stopped goes on. Until
then it stands, what is on it lies on something at rest, and its island need not be stepped.

A **person** is not a rigid body, but a small state in a frame, stepped at 30 Hz against forms, and one entity whether they walk, sit,
float or sleep. A dock, a split or an anchoring changes their frame and not their place. While nobody steps them they are a
document of the directory (`src/universe/persons.ts`), and whoever comes back is where it says, in a seat or on their feet
(`src/universe/enter.ts`).

Whoever is on their feet is in an **island** like a ship, with the ships near them or with people alone, and the island steps only while
somebody in it moves: who stands costs nothing. They follow what they stand on, else whoever is near, and go over from one island to
another where they are (`src/universe/host/walkers.ts`); the directory says in which island somebody is (`src/universe/walkers.ts`).
Without weight they float in the frame of the craft near them, on a line to it when they are outside; in the water they swim. Whoever swims
or drifts outside is fetched: aboard the nearest ship with a place for it, one of the world on her round too, else ashore.
Sitting down at a helm takes the craft as a launch does, getting up gives it back. On foot nobody goes faster than physics is stepped,
and a clock that nobody flies on any more is left for the live one. An island ends when the last has gone.

Gravity is patched conics with spheres of influence; drag, heating, contact, breakage, docking and undocking are integrated.
Bodies follow ephemerides fitted to JPL Horizons. A blow is judged by the speed along the normal.

**Something restless cannot run up a bill.** With nobody there, what still moves long after everything ought to have settled is put to
rest where it is, and the log says what it was (`src/universe/host/forcedRest.ts`).

## 7. Hands

One sits down at a **station**, a seat of a part; the station names a **profile**: channels, acts, assists, all data
(`data/defs/controls`). Keys, pad and thumbs are mapped to it by a **scheme**, data too. Which of them counts the page reads
out of the snapshot (`src/app/handPlace.ts`): keys, views, instruments and the words of every text are those of where the player is. A
rocket is flown with the page's commands, everything else with `SimSession.setHands` and `act`. A sample carries the number of the seating it belongs to, so a held key never moves the next vehicle, and what
names another station than its sender's steers nothing and is answered. A channel is moved by the hand, by an **assist law** (hold a
heading, or fly by speed: beside a port, or over the ground) or by a plan; what a hand takes, the other gives up, group by group, and a plan gets it back only when asked. The state of the
controls stands in the vessel, so it is saved, carried and followed like the rest of it. Practice and the shared universe rest levers on
the same steps (a stick 1/127, a throttle 1/65535).

Several people can sit at several stations of one ship. Two docked ships are one vessel with one **helm**: the heavier ship's pilot
keeps it, and when that pilot leaves it passes to the other pilot aboard. The helm alone steers; each pilot still fires, lights and
undocks their own craft, so nobody can be held. Capture needs both ports open, and each is its owner's to open.

On foot there is a station too, number 0, with a profile of its own, and one verb, **Use**. Things offer what can be done with them; the server judges it at the tick of the press and answers then. Kinds of
input whose work is still to come have their bytes and answer "Not yet".

**The autopilot** takes a **goal** ("land there", "dock to that", "put this in slot 4") and makes a plan from the state the craft
is in now: `plan()` is pure and keeps nothing. So engaging again after any interruption is just another call. The server makes plans on a
thread beside the shard, there only while somebody asks, which asks the shard for what it has to know (`src/plan/world.ts`); in practice a worker of the page does the same (`src/app/planner`). That world, with the ways there, is made in one place for both (`src/plan/universe.ts`). A way on wheels holds its turns too, keeps to the right of a road and leads round whatever stands there; for people and for what moves, whoever drives looks out on the way. To look for one takes the time of many passes, so the thread does that itself and asks the shard only for the ground, a few ms at a time (`src/plan/routes.ts`). A plan is a list of
**legs**; one file a leg predicts, flies and shows it. In practice the page flies it; in the shared universe a goal is a row on the server
and flies with the page closed (W2). The page asks both in the same words (`src/app/goalPorts.ts`) and shows only what it was told. What a page has asked for is a command it can take back until it has heard
the answer, and the ship is then at what it was at before. It acts through the same stations, rights and messages as a person. A fleet is goals that wait for goals, and a
mission is a script of `bots/`; the engine knows neither. A launch that is given to Auto in the menu is still flown to orbit by the page's own ascent autopilot (`src/pilot`).

## 8. Whose it is

Whoever acts is a **principal** (`src/universe/principal.ts`): an account's session, or one of its goals. Rights, quotas and
notices go by its account. A thing has an owner (an account, the world, nobody) and says for three acts whether they are its owner's
alone or anyone's: to **use** it, **take** it, **edit** it. What it does not say is usual for its kind: anybody may dock with a craft, come
aboard and ride along; only its owner flies, drives, tows or lifts it, until they let anyone. `mayUse` in `src/core/rights.ts` is the only
place where owners are compared, on the server and on the page, and one table in `src/universe/access.ts` says which deed asks for which.
Of two docked ships whoever is aboard may have the helm. What one makes is one's own: no message names an owner.

A craft has one such word, wherever it stands: the order for a pad writes it, My Ships changes it, and the pad shows it. It goes with its
owner: whoever owns the craft next begins with what is usual. One that was ordered for anyone is the boarder's from the moment they sit
down, and its owner's again, word and all, if they step out without having flown it. Leave to fly a ship is not leave to take it through
time: it stays in the present, whoever flies it, unless its owner agrees. Who sits in somebody else's ship is told of it beside their own
(`ShipsMessage.borrowed`), so that a page loaded anew finds the way back.

**World things** (carriers, jets, jeeps at their stands) are formulas until somebody touches them, are vessels while they are
used, and go home when nobody can see either end of it (W3). They are never anybody's.

How long a thing is kept is worked out from when its owner was last seen, never written down: one visit keeps everything an account
owns. A structure nobody came back to for a year, a vehicle for 180 days, is **anybody's**: the first to take it owns it, and
until then it is its owner's again as soon as they are seen. Age removes only wrecks and debris. A universe that runs full takes what was
left behind, the longest left first. Over a quota a launch is refused with a list of what stands unused; nothing is removed for it.
Whoever gives a ship up scraps it for good;
one that is docked, or that somebody else sits in, stays and is nobody's.

## 9. Time in a shared universe

Four rules, which are all a player needs:

1. **There is one live clock.** Everyone starts on it.
2. **Warping takes you into the future, alone.** Your ship leaves the live clock and nobody else is dragged along.
3. **You can jump forward to someone.** A friend ahead of you is a JOIN away; a friend behind you can be INVITED.
4. **You come home from rest.** Who stands on the ground or coasts on a closed orbit that touches nothing can bring their vessel back
   to the live clock.

Coming home is the only way in which a moment stored with a craft ever goes back, and it is refused when something stands in that place
now. Never under thrust, in the air or between two bodies. What a pilot leaves behind ahead of the live clock comes home by itself. It
takes the whole **company**, all or none: what is docked, latched or riding, whoever is aboard, and friends on foot beside it.

Ships touch only when they are at the same moment. A ship left coasting is solid to anyone who arrives after its last commit. **What rests
is touched in the present**: ahead of live, parked things of others are echoes, seen and not solid, and nobody goes
ahead from on top of one. Towns are solid at every moment (W1). Nothing tunnels through warp: every fast-forward is screened and drops to 1x before an encounter. The rules live
in `src/universe/{timeRules,clockPlan,homecoming}.ts`. The engine also has meetings, ask-to-advance, hold and follow; the interface does
not offer them. Two accounts that agreed to be one party on one clock are **linked** (`src/universe/access.ts`): only these rules of time
ask for it, never a right, and nothing on the page makes a link today.

Pilots find each other in the list of who is online. An invitation is a prompt on the other pilot's screen; accepting it is their own
jump, screened as any other. Nobody jumps ahead from a pad: whoever wants to be with a friend who is ahead launches first and joins them then.

Two pilots in one vessel are at one time. Neither jumps while the other is there and online: a Join is refused with who is docked, and
they undock first. A warp needs the word of both, from the moment they dock to the moment they undock and not a second longer; until both
have said yes neither leaves the clock they are on, and who asked takes the question back by slowing down. Either slows both, and a faster
rate that one of them gave up does not come back when the two part. Who only flies beside them was not asked and stays behind. A ship that
another is about to hit cannot leave by a warp; one that merely stands beside it, comes in as to dock, or drifts away after the undock, can.

A pad is booked in ticks, in the time of the rocket that stands on it, and the booking goes with the rocket to whatever clock it is put on.
The range takes a rocket off its pad when its stay is over, and never one that has lifted off: the pad waits until that one is clear.
Everything else (ports, landing spots, berths, a shared truck) is booked in up-time (W2), because ships from two clocks come home to the
same spot. Near a pad people and things are towed or warned, never destroyed.

## 10. Network

One WebSocket per player, one protocol (`WIRE_PROTOCOL_VERSION` in `src/core/contracts/wire.ts`): two ends of different versions refuse
each other at the first message, in a form every version can read. The client stamps inputs with ticks and runs its own island ahead of
the server by about one round trip. Corrections restore and replay from a one-second ring and fade in place and in attitude. Outcomes that
cross a threshold (breakage, touchdown, docking, a seat) are never predicted. A late input of one's own craft is applied at its stamp where
that disturbs nobody (W3). When a client is in any doubt it asks for the island again: a full launch stack is about 7 kB. Do not add
reconciliation special cases to avoid a resync.

What travels falls in four classes: my island (exact, 30 Hz), what is near (rounded, up to 20 Hz, less often further off, what rests only once), what is said once (who
is near and how it is built, names, clocks), and documents, asked for by id and revision (W1). An operation of an island carries a member's
whole state or only what differs from what the replica holds: a whole one gives way to a later one while it waits, a difference must arrive.
A thing at rest is said once and then costs nothing (W1). A **watcher** has a view and no person, no seat and no island, and changes nothing:
nothing is stepped for it, it takes no pilot's place, and it is let go while its page is hidden. Its picture stands a moment behind the
server's clock, so that all of it lies between two samples. When the craft it follows is no more the view goes on from where that was, for
the wreck and whoever flew beside it are still there. So does the view of a pilot whose own ship ended, for some minutes or until they
leave. A session is a watcher's when its link asks for `WATCH_RATES`; `SimSnapshot.viewer` says from where it looks, and of a player where they
stand or sit and what their hands do. The page's link turns to watching and back (`UniverseLink.watch`, `takeBack`), also after another
device took the account over; the menu asks for it, and `src/app/lookingOn.ts` flies the camera. No island holds the ground for a watcher, so the
session does: of any body they come near. Each session has a budget of bytes; when it is short, what is far
waits. A device says what it wants to be sent (`src/client/link/rates.ts`) and the server keeps to it within the rules: one that asks for
less than they allow gets no more in any ten seconds, except the islands it is sent whole and the records of a wreck that cannot wait. Each
part of what a session is told is a file of `server/shard/out`.

**Who is about** on foot or in a seat is said once, with every seat they take and leave; where they are is said in the frame of what
carries them, often near by, less often further off, once a second while they rest. Their places count their own steps, thirty a second of
real time at any rate of the clock (`src/sim/person/presence.ts`): nobody walks a thousand times as fast because the ship's time does. They
are drawn a moment in the past, on the deck as it is drawn now, so their feet do not slide. Of whoever is in a room that no open door leads
out of, only those aboard are told. One's own body on foot is said whole, once a second, against what the page foresaw.

**A lost link.** The page draws on for a moment, then holds the picture where things were last seen and says so; no lever is sent and no
autopilot of the page steers by it. It tries again after half a second, one and two while the seat is held, and then ever less often. When
the link is back the picture goes to the island the server sends, backwards too if the server's clock stood. The server meanwhile releases
an absent pilot's stick; a ship whose attitude hold is off is held where it points. Its engines are shut as soon as it stays out of the air
without them for as long as the seat is held, so a climb goes on until its pilot can find it still up there, and a burn in orbit does not
run on. A clock of their own above 1x stands while they are alone on it. Nobody else's time stops with theirs. All of it goes by whose hands
are on the levers, not by the link: a second page takes the session over and opens in its menu, and the ship is an absent pilot's until that
page goes back to it.

**A hidden page** (a locked phone, another tab) makes no frame. It lets go of the stick in that moment, its throttle stays where it is, and
it says so: the server sends it what happens and nothing of what there is to see. After a minute it closes its line itself, so that a page
that was forgotten costs nothing and keeps no server awake; only a place in a queue or a planned burn keeps the line longer. From there its
ship is an absent pilot's. Shown again it connects at once and is sent its island whole. While the seat is held it has its session back;
later it is a new one and asks to be where its person was (`enter` with `last`), and is told when that is somewhere else. An engine that the
server shut meanwhile stays shut, whatever the lever on the page says.

A pilot whose ship ended keeps being sent its island until they leave it or it closes: the page draws the others where the server has them.

What pilots know of each other is the roster and the feed of what happened in the world. They send each other no words: only invitations
to a time. Public, slow-moving facts (who is online, the ship census, pad boards) are cacheable HTTP documents from the `pub`
module, not socket traffic.

## 11. Persistence

Postgres holds accounts, documents, vessel rows and island checkpoints with their journals. **Write, then tell**: no client hears of
a decision before its batch is durable. A server that is away stops the clock of everything: a restarted one restores the islands where
they were; it waits a few seconds for pilots whose ship is under power or in the air (`time.resumeWindow`; longer after a new build, when
the pages load anew). Then all fly on together, and who is still away is away as after a lost link. A stored row that cannot be read is
set aside and logged; it must never keep the universe from opening.

| Version | When it changes |
|---|---|
| protocol | pages load anew |
| tables | wiped (from the day the live town stands: migrated step by step) |
| island and vessel bytes | the server before waits up to ten minutes for ships under way; then islands that cannot be read are dropped, and each vessel goes back to its document |
| each kind of document | read by the definitions of the day |

What rests or coasts is a **document** (`src/universe/documents.ts`): JSON that names a ship's vehicle and says only what differs from it,
so any later build makes the ship by its own definitions: a heavier part is heavier everywhere, and what no longer exists stands as a solid
box with its owner. Bytes of a codec are stored only of flights under way, and every flying ship has a document too, of where it last could
be put away. A document is written whenever a craft comes to rest **and in the same batch as every deed that moves a craft from one carrier
to another**: no craft is ever in two places and none in none. A walk is not in the journal; what came of it is, and where they
stand is written once a second and when they stop.

**Asleep.** With nobody online and nothing in flight the game process ends the worker that holds the universe and gives its memory back
(`server/roles/idle.ts`). The universe is not away then: its clock runs on in the process, and at the next wake it is restored from the
store at the time it is by now, with whatever fell due done at its own instant. A page asks for the wake the moment it knows the address,
so it runs while the page loads. A timer that somebody has to be there for says so where its kind is declared (`wakes`,
`src/universe/timers.ts`). A ship that has been in the air for hours with nobody there is a row that no clock paces: its flight goes on
when somebody connects (`src/universe/fates.ts`).

Identity is an anonymous device credential. An account record is separate from the credential, and may have several. An account lives in the
browser it was made in: whoever clears that browser's data, or comes with another device, begins as a new pilot, and the page says so where a
callsign is chosen and shown. The one way on is into a page installed from that browser.
Safari gives a page on the home screen a storage of its own, so its first start knows no key. While the game is in view in the browser, a
**ticket** lies in a cookie that no script reads (`deploy/roles/deviceTicket.ts`); the phone copies it when the page is installed, and
the page joins the account with it and a key of its own (`src/client/identity/handover.ts`). A ticket works once and lapses in thirty days unless
the browser it came from vouches for it, which it does each time the game comes into view there and every few minutes after. So a page
first opened months later has its pilot once the game was looked at in the browser again.

## 12. Pictures

Two renderers draw the same snapshot through one interface (`src/app/picture.ts`). **Lite** (`src/render/lite`) is small, needs no optional
feature of the GPU, and is what a phone or a small graphics chip gets, or whoever chooses it in the settings. **Full** (raw WebGPU,
deferred, camera-relative, one continuous scene from pad to deep space) is what a machine gets that can carry it. A page that opens in the
menu draws lite first on every device; full is made behind it on a canvas of its own and takes over by a cross-fade, in a calm moment, and
goes back the same way when it is too much or the player says so (`src/app/device/pictures.ts`). Whoever asks the picture for a renderer or a
feature asks each time. Full learns the new things in W6. What both must decide alike (exposure, looks,
people, where things stand) is plain TypeScript in `src/render/shared`; they differ in shaders only. See [RENDER_API.md](RENDER_API.md).
Rendering never feeds back into the simulation. The ground that is drawn is the ground that is hit, because both read `src/terrain`.

**Rooms** come out of the forms: zones are rooms, and sockets that lie on each other, doors, panes and tunnels are the openings between them
(`src/render/shared/rooms.ts`). Drawn is what the eye sees through open openings. A room is lit by its own lamps (`lamps.ts`, kinds in
`data/defs/render/lamps.json`), by what falls in through its openings and by the Sun where the shadow map reaches; a lamp never lights another
room's walls, so it needs no shadow. Each room has its own exposure, held near the eye's: by day one reads inside and sees out. Which face of a
thing belongs to a room is found when its look is baked (`tools/pack/rooms.ts`): none that is seen from outside with the doors shut. Glass a form
names as a pane is drawn while nobody sees into the room behind it; a zone under glass that no pane names says `canopy` and is lit as the open. So
far only lite draws rooms so.

The gate (`src/gate`) says what a device can draw: `none`, `lite` or `full`. A **device class** (`src/app/device/tier.ts`, one table) then sets
megapixels, frames a second, triangles, shadows and workers of lite, and the page's memory. A phone starts in the lowest class and climbs one
after a visit that held its pace; within a visit a governor takes pixels, lamps and frames away and gives them back.
Frames are drawn on an even share of the display's own beats (`src/app/device/pacer.ts`): 45 a second at most on one of 90 Hz. What was too
much for a device is forgotten after a week.

A lost graphics device is got over on the page: the game goes on, and lite draws it on another device. Lost again within a minute, or when a
frame threw, the page is loaded anew, back into its flight (`src/app/comeBack.ts`). One owner of memory that takes it back is W2.

## 13. Start, assets and ground

Baked tiles are packed into content-addressed packs in a bucket. Browsers and the server's height authority read the same packs by
range request, so there is no volume to fill and both always stand on the same ground; what is built on it (runways, roads, berths) is data
with it. The pack list (`/packs.json`) names the set in force.

A page reads through one worker (`packReaderWorker`), which every other thread asks. A bucket takes some 0.3 s to answer a range whatever
its size, and a browser opens six connections to it. So six requests are out at a time, what waits is merged with its neighbours in the
pack, and ranges are read past the browser's HTTP cache, which would answer those of one pack one after another. What a pilot waits for
leaves first: the ground the craft is simulated on, and on the way down to it the tiles by the craft. A long file goes in pieces, so nothing
waits for the whole of it. What it has read it keeps in the origin-private file system (`opfsCache.ts`), so a return visit downloads only
what is new. A read the network failed is asked again for as long as it takes, and so is the file of a worker, which a browser asks for
only once (`src/core/pageWorker.ts`). A worker's file that the server does not have, or that does not run, is an error its asker hears of
within seconds. An island waits for ground late, and alone: nobody else stands still for it.

The page is small and holds the endpoint document, so its first script wakes the server before any other file is there. What it asks
for ahead is listed in `src/app/start/early.json`; the build turns the list into the page's preloads. Names of files are hashes, so
everything but the page may be kept for good. The **service worker** (`src/sw`) keeps the page of a build together with all its menu needs, or
none of it, and packs by their hash up to a limit. The network's page always comes first. The kept one answers when there is no network,
opens the menu, and asks for the game as soon as the server answers; a page that is too old for the server gives way to the newest kept one.
A page of a build the browser had before may be an old one from the edge or a release taken back, so the worker then asks the server itself.

The page asks for the **menu** (`src/app/start/menuEntry.ts`), the **link** (`src/app/start/linkEntry.ts`) and a file of ships and places the
build makes of the definitions (`src/shell/facts.ts`) together, and for the program and the definitions behind them. The first three need no GPU,
no simulation and no definitions: one signs in, sees ships, places and how many are online, and a launch holds its pad, while the rest is on its way.
Modules always wanted together are one file (`tools/server/startChunks.ts`: menu, program, first picture), and a build in which they outgrow
their limit fails (`tools/dev/build-client.mjs`). What only the full renderer or a body's far ground needs is asked for when it is used. The
scene takes the menu over with its first frame, and a flight comes aboard the link that is there. Under the menu comes a baked picture (W1);
behind it one renderer and one **place pack** (the ground, things and maps of where one will stand), in one strict order; a later place of a
journey is loaded in the same way before one gets there (W5).

**Nobody waits for the planet to move.** Round every pad and every place people come in at, the heights of the ground are a small pack of
their own (`ground:<place>`, 35 to 65 kB) from the page's own server. `src/terrain/region.ts` lays them over the height authority of a page
that a server tells where it stands: a seat, or somebody on foot, waits for that pack alone, and the tiles take over when they are in. It is
believed as far from the middle as the bake found it to be the ground itself, to 5 cm (120 to 400 m round a pad, 16 to 50 m on open ground), and
over the deep sea; further out one waits for tiles, and somebody on foot is where the server has them. Practice, where the page decides itself, has the
tiles alone. Nor does anybody wait for the picture: who has pressed is in after a moment, and the planet is drawn when its files come.

`/?at=<place>` opens the game for a place: the first press on the title leads there. `UniverseCommands.enter` carries somebody in on foot, and
a page whose session ended asks to be let in where they were (`{kind: 'last'}`).

## 14. Tests

| Suite | Command | When |
|---|---|---|
| Types, boundaries, fast units | `npm run check`, or `node tools/dev/remote.mjs` for a commit | every commit, and CI |
| All units, including slow ones | `npm run test:slow` | before a deploy |
| Real server processes and Postgres | `npm run test:net` | changes to server, net or client |
| Two browsers against the stack | `npm run e2e:multiplayer` | changes to the player's path |
| Full Earth-Moon-Earth flight | `npm run test:mission` | changes to the simulation |
| Players without a page | `npm run stack -- --page=dev -- npx tsx bots/run.ts <mission>` | before a deploy, and changes to a whole journey |
| Things held to their forms | `npm run things` | changes to a thing or a kit |

Tests assert what a player or operator would notice. Do not add tests of tooling, of documents or of source text. A recorded flight is
written anew only when a rule changed on purpose, and the commit says which.
