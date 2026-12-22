<div align="center">

# Failure to Orbit

**A true-scale, photorealistic spaceflight simulator that runs in your browser.**

Launch from a real Earth, fly every burn by hand, land on the real Moon, and splash down back home,<br>
all in one continuous world with no loading screens.

![Status](https://img.shields.io/badge/status-in_development-e8a33d?style=flat-square)
![Progress](https://img.shields.io/badge/progress-~60%25-3d8fe8?style=flat-square)
![WebGPU](https://img.shields.io/badge/WebGPU-raw_WGSL-555?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-deterministic_sim-3178c6?style=flat-square)

<img src="docs/media/reel.webp" width="100%" alt="Gameplay reel: ignition, liftoff, max Q, staging over Earth, orbital sunrise, lunar touchdown, reentry and splashdown">

<sub>Every image on this page was rendered by the game in real time and captured in Chrome at 2560×1440. None are offline renders or paint-overs. The game's scripted test pilots flew these flights through the same controls a player uses.</sub>

[Highlights](#highlights) · [Where it stands](#where-it-stands) · [Gallery](#gallery) · [Under the hood](#under-the-hood) · [Development](#development)

</div>

## Highlights

- **True scale, one seamless world.** A full-size Earth and Moon at their real distance. The camera goes from the launch pad to deep space without loading screens, scene swaps or LOD popping.
- **Photoreal Earth.** Physically based atmospheric scattering, volumetric clouds, an FFT ocean with foam and sun glint, a day/night cycle, and streamed high-resolution terrain built from real elevation data.
- **A Moon you can land on.** Real lunar terrain, streamed in detail, and landings collide with the actual ground.
- **KSP-style flight, no autopilot.** Patched conics with spheres of influence, on-rails coasting, integrated burns, drag, reentry heating and time warp. You get a 3D navball, SAS hold modes, a stage stack you fire by hand, and editable maneuver nodes.
- **Three ways to fly.** A glass cockpit with live multi-function displays, a cinematic chase camera, and a map view that plots true predicted trajectories across SOI changes.
- **The whole mission.** Pad → orbit → trans-lunar injection → lunar landing → liftoff → coast home → reentry plasma → parachutes → splashdown.
- **Beyond the Moon.** 32 bodies on orbits fitted to JPL Horizons, plus a fleet of 8 vehicles and 2 spaceports, all defined as data.
- **Shared universe (in development).** One server-authoritative multiplayer world, with concurrent launches, rendezvous, docking, collisions and persistent ships.

## Where it stands

**≈ 60% complete**, as of December 15, 2026.

The original game is built. You can launch, make orbit, land on the Moon, return and splash down in one session. On December 8 that full flight was flown again from the game's menu in a real browser: all 17 milestones, a lunar touchdown 1.84 m from its target and a splashdown inside the recovery zone. The expansion to a shared multiplayer solar system is about half built.

| Track | Progress | % | Status |
|---|---|--:|---|
| **Earth → Moon → home** | <img src="docs/media/progress/90.svg" width="140" alt="90%"> | 90% | Flies end to end in Chrome. The headless reference flight's state hash has held through the simulation changes since December 6. Visual polish rounds continue. |
| **Menu, settings & app shell** | <img src="docs/media/progress/85.svg" width="140" alt="85%"> | 85% | Menu and automatic graphics settings are done; the whole menu test suite passed on December 8 (68 of 68). App integration is in progress. |
| **Solar system** | <img src="docs/media/progress/70.svg" width="140" alt="70%"> | 70% | Ephemeris, 25 planet bakes and interplanetary navigation are done. The game now draws the four giant planets, with a second round of work on them in progress. The other solid bodies, Mars among them, are not drawn yet. |
| **Fleet & launch sites** | <img src="docs/media/progress/75.svg" width="140" alt="75%"> | 75% | All 8 vehicles have models, and all 25 pads at the 2 spaceports have their launch hardware. Fixes continue. |
| **Multiplayer** | <img src="docs/media/progress/45.svg" width="140" alt="45%"> | 45% | The island simulation is done and the wire protocol is at version 11. The client and the server have flown an ascent, an entry, a touchdown and a two-pilot docking together in one process with no unexplained differences. The server, netcode, docking and persistence are still in build and review. |
| **Launch readiness** | <img src="docs/media/progress/15.svg" width="140" alt="15%"> | 15% | Asset delivery and hosting are built. A faster first-load asset pack is measured locally but not deployed. Deployment, load tests and multi-client acceptance are next. |
| **Overall** | <img src="docs/media/progress/60.svg" width="140" alt="about 60%"> | **~60%** | 31 of 47 work packages closed, 9 in active build, 7 not started. |

<details>
<summary><b>What's left</b></summary>
<br>

1. **Finish the multiplayer core** that is in active build: the server and persistence, the netcode client, the universe directory, and docking and collisions. On December 8 the server's kill-and-restore tests passed 60 of 60, and in 1,000 seeded runs every restored island matched the one that was killed. Docking and collisions have had three independent reviews: the third found them not ready, and all of its findings but one have been built since. A second independent review of the netcode client is under way.
2. **Play together:** the multiplayer map and HUD, then the real-client joint gate (the real client against the real server).
3. **Content:** finish the second round on the giant planets, then draw the other solid bodies: Mars, the other moons, Pluto and the rest.
4. **Polish:** each rendering area is scored against real photography. They currently score 5.5–7.6 out of 10 against a bar of 8. Open items include a new display curve so the brightest highlights (the entry plasma, the pad lamps) stop clipping to flat white, whitecaps on the open sea, and an engine nozzle that shows as a white disc with the engine off. Cold start now meets its target locally: on a quiet machine at 50 Mbit/s, with a candidate asset pack that is not deployed yet, the title screen appeared in 5.57–5.64 s against an 8 s target.
5. **Ship:** deploy, load-test at front-page traffic, run multi-client acceptance tests, then pass the final gate.

</details>

<details>
<summary><b>How it's being built</b></summary>
<br>

The game is being built by a team of Claude Code agents. A lead plans work packages from [`PROMPT.txt`](PROMPT.txt), builders take one package each, and independent reviewers check the work. Every package lands with tests, a hand-off document in [`docs/handoff/`](docs/handoff/) and a pass through a reference-image gate. The live checkpoint is [`docs/STATUS.md`](docs/STATUS.md).

**3,300+ commits since November 9, 2026** · **~247k lines of TypeScript** · **840+ test files** · **22k lines of Python bake tools**

</details>

## Gallery

<sub>Click any image for the full 1920×1080 frame.</sub>

### Launch

Two spaceports, real coastline terrain, and a sky that changes with the time of day.

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/pad-night-floodlights.jpg" width="100%" alt="Meridian M-1 under floodlights on the pad before dawn"><br><sub><b>The night before.</b> Meridian M‑1 on Launch Complex 1, Ka Lae Pacific Spaceport.</sub></td>
<td width="50%" valign="top"><img src="docs/media/launch-dawn-ignition.jpg" width="100%" alt="Ignition at dawn"><br><sub><b>Ignition at dawn.</b> Exhaust spreading across the pad.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/launch-liftoff-clouds.jpg" width="100%" alt="Liftoff under volumetric clouds"><br><sub><b>Liftoff.</b> Volcanic coast terrain under volumetric clouds.</sub></td>
<td width="50%" valign="top"><img src="docs/media/launch-sunrise-over-sea.jpg" width="100%" alt="Rocket climbing into the sunrise over the ocean"><br><sub><b>Into the sunrise.</b> Sun glint on a real, moving ocean.</sub></td>
</tr>
</table>

### Ascent and orbit

<img src="docs/media/hero-stage-over-earth.jpg" width="100%" alt="The M-1 stage burning above the cloud deck with sun glint on the Pacific">
<p align="center"><sub><b>Leaving the atmosphere.</b> The M‑1 stage burning above the cloud deck, with sun glint on the Pacific below.</sub></p>

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/ascent-maxq-contrail.jpg" width="100%" alt="Contrail at max Q"><br><sub><b>Max Q.</b> A contrail over the cloud tops.</sub></td>
<td width="50%" valign="top"><img src="docs/media/ascent-over-cloud-deck.jpg" width="100%" alt="Looking down at the rocket over scattered clouds"><br><sub><b>Looking down the plume.</b> Cloud shadows on the ocean.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/ascent-earth-limb.jpg" width="100%" alt="Rocket against the Earth's limb"><br><sub><b>The thin blue line.</b> Scattering at the limb.</sub></td>
<td width="50%" valign="top"><img src="docs/media/ascent-upper-atmosphere.jpg" width="100%" alt="The full lunar stack over Earth"><br><sub><b>The full stack.</b> Meridian M‑1 carrying the Heron lander and Kestrel capsule.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/orbit-sunrise.jpg" width="100%" alt="Orbital sunrise over Earth's limb"><br><sub><b>Orbital sunrise.</b> One every 90 minutes.</sub></td>
<td width="50%" valign="top"><img src="docs/media/tli-burn.jpg" width="100%" alt="Trans-lunar injection burn"><br><sub><b>Trans-lunar injection.</b> The burn that leaves Earth orbit for the Moon.</sub></td>
</tr>
</table>

### Flying it: HUD, map and cockpit

Every readout is live from the simulation. There's no autopilot: the player flies every burn.

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/hud-ascent.jpg" width="100%" alt="Ascent HUD with navball and stage stack"><br><sub><b>Ascent HUD.</b> Navball, stage stack, orbit and recovery-zone readouts.</sub></td>
<td width="50%" valign="top"><img src="docs/media/hud-orbit-map.jpg" width="100%" alt="Orbit insertion with the map overlay"><br><sub><b>Orbit insertion.</b> Apoapsis and periapsis on the live map.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/map-maneuver-node.jpg" width="100%" alt="Dragging a maneuver node in map view"><br><sub><b>Maneuver nodes.</b> Drag the handles and the predicted path updates live.</sub></td>
<td width="50%" valign="top"><img src="docs/media/map-solar-system.jpg" width="100%" alt="Map view at solar-system scale"><br><sub><b>Solar-system map.</b> Planets on real orbits under heavy time warp.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/hud-lunar-descent.jpg" width="100%" alt="Lunar powered descent with radar altitude"><br><sub><b>Powered descent.</b> Radar altitude 279 m, targeting Mare Tranquillitatis.</sub></td>
<td width="50%" valign="top"><img src="docs/media/hud-reentry.jpg" width="100%" alt="Reentry HUD with heat flux and shield readouts"><br><sub><b>Reentry.</b> Heat flux, shield and skin temperature, all live.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/cockpit-on-pad.jpg" width="100%" alt="Cockpit interior on the pad"><br><sub><b>Glass cockpit.</b> Three working MFDs, on the pad at T‑0.</sub></td>
<td width="50%" valign="top"><img src="docs/media/cockpit-in-orbit.jpg" width="100%" alt="Cockpit in orbit with sunlight through the windows"><br><sub><b>In orbit.</b> Hard sunlight through the windows.</sub></td>
</tr>
</table>

### The Moon

<img src="docs/media/moon-earthrise.jpg" width="100%" alt="Earthrise over the lunar horizon">
<p align="center"><sub><b>Earthrise.</b> The real Moon and the real Earth, both at true scale and true distance.</sub></p>

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/moon-orbit.jpg" width="100%" alt="Lander in lunar orbit"><br><sub><b>Lunar orbit.</b></sub></td>
<td width="50%" valign="top"><img src="docs/media/moon-powered-descent.jpg" width="100%" alt="Lander during powered descent"><br><sub><b>Powered descent</b> toward the landing site.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/moon-touchdown.jpg" width="100%" alt="Lander touching down with a long shadow"><br><sub><b>Touchdown.</b> The legs meet the real terrain.</sub></td>
<td width="50%" valign="top"><img src="docs/media/moon-liftoff.jpg" width="100%" alt="Ascent stage lifting off the descent stage"><br><sub><b>Liftoff.</b> The descent stage stays behind as a physical object.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/moon-earthrise-telephoto.jpg" width="100%" alt="Earth's crescent rising over lunar terrain, telephoto"><br><sub><b>Crescent Earth</b>, through a telephoto lens.</sub></td>
<td width="50%" valign="top"><img src="docs/media/trans-earth-coast.jpg" width="100%" alt="Capsule coasting home with Earth in the distance"><br><sub><b>Heading home.</b> Earth is the small disc below.</sub></td>
</tr>
</table>

### Coming home

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/reentry-plasma.jpg" width="100%" alt="Capsule wrapped in reentry plasma"><br><sub><b>Reentry plasma.</b> Heat builds, and too much of it destroys the ship.</sub></td>
<td width="50%" valign="top"><img src="docs/media/reentry-over-earth.jpg" width="100%" alt="Plasma trail over Earth at dawn"><br><sub><b>Dawn entry.</b> The plasma trail over the terminator.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/parachutes.jpg" width="100%" alt="Three main parachutes deployed"><br><sub><b>Three mains.</b></sub></td>
<td width="50%" valign="top"><img src="docs/media/splashdown.jpg" width="100%" alt="Capsule floating after splashdown"><br><sub><b>Splashdown</b> in the Pacific.</sub></td>
</tr>
</table>

### Menu

A menu that runs over the live Earth, and dives straight down to the pad when you launch.

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/menu-title.jpg" width="100%" alt="Title screen over the live Earth"><br><sub><b>Title screen</b>, rendered live, not a video.</sub></td>
<td width="50%" valign="top"><img src="docs/media/menu-choose-craft-fleet.jpg" width="100%" alt="Choose a craft screen listing eight craft, with the Azimuth Pathfinder on its pad"><br><sub><b>Choose a craft.</b> Eight craft in three families, each with its Δv, thrust and burns.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/menu-choose-pad.jpg" width="100%" alt="Choose a pad screen with two spaceports"><br><sub><b>Choose a pad.</b> Two spaceports with live pad availability.</sub></td>
<td width="50%" valign="top"><img src="docs/media/menu-universe.jpg" width="100%" alt="Universe rules screen"><br><sub><b>The universe's rules</b>, shown before you fly.</sub></td>
</tr>
</table>

### Preview: the shared universe

> [!NOTE]
> These shots come from flag-gated prototypes. Extra vessels in the local simulation stand in for other players, and docking uses the game's own capture logic with prototype port hardware. Live multiplayer between separate clients is still in active build.

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/mp-concurrent-launches.jpg" width="100%" alt="Several rockets launching from neighboring pads"><br><sub><b>Concurrent launches</b> from neighboring pads.</sub></td>
<td width="50%" valign="top"><img src="docs/media/mp-pad-pullback.jpg" width="100%" alt="Rocket climbing with two other launches behind it"><br><sub><b>Not alone.</b> Other launches climbing behind you.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/mp-four-contrails.jpg" width="100%" alt="Four contrails arcing over the cloud deck"><br><sub><b>Four ascents, one sky.</b></sub></td>
<td width="50%" valign="top"><img src="docs/media/mp-ascent-race.jpg" width="100%" alt="Two rockets racing to orbit with a nameplate"><br><sub><b>Race to orbit</b>, with a live nameplate on the other ship.</sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/mp-map-other-pilots.jpg" width="100%" alt="Map view showing other pilots' orbits"><br><sub><b>Other pilots on the map.</b> Their orbits and targets.</sub></td>
<td width="50%" valign="top"><img src="docs/media/collision.jpg" width="100%" alt="Two craft colliding in orbit"><br><sub><b>Collisions are real.</b></sub></td>
</tr>
</table>

<table>
<tr>
<td width="33%" valign="top"><img src="docs/media/dock-approach.jpg" width="100%" alt="Capsule approaching a station docking port"><br><sub><b>1 · Approach</b></sub></td>
<td width="33%" valign="top"><img src="docs/media/dock-latch.jpg" width="100%" alt="Docking ports latching"><br><sub><b>2 · Capture</b></sub></td>
<td width="33%" valign="top"><img src="docs/media/dock-docked-pair.jpg" width="100%" alt="Capsule docked to station module over Earth"><br><sub><b>3 · Docked</b></sub></td>
</tr>
</table>

### Preview: beyond the Moon

> [!NOTE]
> All 32 bodies are already in the simulation on real orbits, and you can reach them. The game's own renderer now draws the four giant planets, with a second round of work on them in progress, but not yet Mars or the other solid bodies. These frames use flag-gated prototype renderers.

<table>
<tr>
<td width="50%" valign="top"><img src="docs/media/mars-approach.jpg" width="100%" alt="Spacecraft arriving at Mars above Valles Marineris"><br><sub><b>Mars.</b> Arriving over Valles Marineris.</sub></td>
<td width="50%" valign="top"><img src="docs/media/phobos-flyby.jpg" width="100%" alt="Spacecraft passing Phobos with Mars below"><br><sub><b>Phobos flyby.</b></sub></td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/media/jupiter-great-red-spot.jpg" width="100%" alt="Spacecraft above Jupiter's Great Red Spot"><br><sub><b>Jupiter.</b> Skimming the Great Red Spot.</sub></td>
<td width="50%" valign="top"><img src="docs/media/saturn-rings.jpg" width="100%" alt="Spacecraft in front of Saturn's rings"><br><sub><b>Saturn</b>, through the ring plane.</sub></td>
</tr>
</table>

<img src="docs/media/earth-from-orbit.jpg" width="100%" alt="Earth from orbit with cloud systems and the atmosphere's limb">
<p align="center"><sub><b>Home.</b> Earth from orbit.</sub></p>

## Under the hood

| Layer | Approach |
|---|---|
| **Renderer** | Raw WebGPU and WGSL, with no engine. Floating-origin rendering keeps precision at true scale, from the pad to deep space. |
| **Sky and atmosphere** | Physically based scattering for sunsets, the limb glow and the sky from orbit. Volumetric clouds and a real starfield. |
| **Ocean** | FFT wave cascades with foam, sun glint and splashdown spray. |
| **Terrain** | Streamed tiles baked from real elevation and imagery for Earth's launch regions and the whole Moon, delivered as content-addressed tile packs. |
| **Simulation** | Deterministic TypeScript on a fixed 1/120 s tick. Patched conics with SOIs, on-rails coasting, integrated burns, drag and reentry heating. Vessels are trees of craft joined by dock links. |
| **Data-driven** | Bodies, parts, vehicles, sites and scenarios are JSON definitions (281 files). Adding new ones needs no engine changes. |
| **Multiplayer** *(in build)* | Server-authoritative islands of nearby craft, a versioned wire protocol and Postgres persistence. Designed to run on Railway and Modal. |
| **Testing** | Vitest unit suites, a headless full-mission flight checked against a golden hash, Playwright in Chrome with real WebGPU, and a reference-image gate. |

**Requirements:** desktop Chrome or Edge with WebGPU and a dedicated GPU. Mobile and unsupported devices are blocked with an explanation.

## Development

```bash
npm install
npm run dev      # app at /, lab pages at /labs/<name>/
```

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server (app at `/`, lab pages at `/labs/<name>/`) |
| `npm run typecheck` | strict TypeScript over the whole repo |
| `npm run typecheck:paths -- <paths>` | same, but only fails on errors inside the given paths |
| `npm test` | headless unit tests (vitest) |
| `npm run test:mission` | headless full-mission flight (`tests/mission`) |
| `npm run test:py` | Python bake library vs. TypeScript golden files |
| `npm run e2e` | Playwright functional tests in installed Chrome with real WebGPU |
| `npm run e2e:perf` / `npm run e2e:mission` | perf checkpoints (GPU lock) / real-time browser mission |
| `npm run build` | typecheck + production build to `dist/` |
| `npm run golden` | regenerate cross-language golden files in `tools/bake/golden` |

Baked data (`data/tiles`, `data/sky`) is produced by the pipelines under `tools/bake` and is not in git.
API keys live in `.env` (see `.env.example`), are used only by build-time tools, and are never committed
or shipped to the client.

**Docs:** requirements in [`PROMPT.txt`](PROMPT.txt) · architecture, conventions and definition of done in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · detailed designs in [`docs/research/`](docs/research/) · shared contracts in [`src/core/contracts/`](src/core/contracts/) · live status in [`docs/STATUS.md`](docs/STATUS.md)
