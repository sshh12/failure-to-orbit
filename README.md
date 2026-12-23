# Failure to Orbit

**A shared, true-scale solar system that you fly in from a browser.**

Pick a callsign, launch from a real coastline, and climb out through real air into an orbit you have to earn. The Earth and
the Moon are full size and the right distance apart, and no loading screen stands between the pad and deep space.

**Play: [failure-to-orbit.up.railway.app](https://failure-to-orbit.up.railway.app)**

<img src="docs/media/reel.webp" width="100%" alt="Gameplay: ignition, lift-off, staging over the Earth, orbital sunrise, a landing on the Moon, reentry and splashdown">

<sub>Every picture on this page was rendered by the game in real time and captured in Chrome.</sub>

## What it is

- **True scale.** Real elevation data under the launch sites and over the whole Moon. The ground you see is the ground you hit.
- **Real flight.** Staging, drag, reentry heating, patched-conic orbits, maneuver nodes and time warp. A bad ascent breaks the ship.
- **One shared universe.** The server owns every ship, so two pilots can meet, dock or collide, and a ship you leave in
  orbit is kept for up to 14 days after your last visit.
- **Eight craft and two spaceports**, from a small probe to a three-stage lunar stack with a lander.
- **No engine.** The renderer is written directly on WebGPU: scattering atmosphere, volumetric clouds, a wave-spectrum ocean.

| | |
|---|---|
| <img src="docs/media/launch-dawn-ignition.jpg" alt="Ignition at dawn on the coast"> | <img src="docs/media/hud-ascent.jpg" alt="Ascent with the navball, the stage list and the orbit read-out"> |
| <img src="docs/media/hero-stage-over-earth.jpg" alt="A first stage burning above the cloud deck"> | <img src="docs/media/map-maneuver-node.jpg" alt="Planning a burn on the map"> |
| <img src="docs/media/moon-earthrise.jpg" alt="The Earth over the lunar horizon"> | <img src="docs/media/moon-touchdown.jpg" alt="The lander touching down on the Moon"> |
| <img src="docs/media/reentry-over-earth.jpg" alt="A capsule in reentry plasma at dawn"> | <img src="docs/media/dock-docked-pair.jpg" alt="A capsule docked to a station module"> |

The docking picture is from a prototype scene.

## Status

This is an early build, not a finished game.

- The whole flight from the Earth to the Moon and back has been flown in one session by a scripted pilot using the
  player's own controls. It is also an automated test.
- The shared universe is online, and new: the server, the reconnecting client and docking work in tests, which is not the same
  as many players. Expect faults, and expect the universe to be wiped between versions.
- The simulation knows 32 bodies. Only the Earth, the Moon, the Sun and the four giant planets are drawn properly so far.

**You need** a browser with WebGPU. Desktop Chrome or Edge with a dedicated graphics card shows the full picture; a phone, a
tablet or a small graphics chip gets the lite one, and flying needs a keyboard. A device that cannot run the game gets a
page that says why.

## First flight

| Key | |
|---|---|
| `Z` / `X` | Full throttle / cut |
| `Space` | Fire the next stage |
| `W` `S` `A` `D` `Q` `E` | Pitch, yaw, roll |
| `T`, `1`–`8` | Attitude hold (SAS) and what it holds; `2` is prograde |
| `M`, `C` | Map, camera |
| `.` `,` | Time warp |
| `F1`, `F4` | Launch guide, autopilot to orbit |
| `` ` `` | All the keys |

SAS is on already: go to full throttle and fire the first stage. Tilt about 10 degrees east at one kilometre, hold prograde from
three, drop each stage when it is empty, and burn again at the top of the arc.

## Run it yourself

Node 24, and the Chrome or Edge you already have:

```bash
npm install
npx tsx tools/pack/cli.ts pull     # terrain and sky from the hosted game: about 17 GB
npm run stack -- --page=build      # the whole game: page, server and its own Postgres
```

The planet data is not in git, and without it the game does not start. `npm run dev`, offline practice on a development page,
reads the unpacked data, which only a machine that baked it has. [docs/OPERATIONS.md](docs/OPERATIONS.md) says how the data is
made and how to host the game.

```bash
npm run check       # secrets, types, import rules, fast tests, both builds: a few minutes, needs no planet data
npm run test:slow   # the rest of the unit tests
```

## Documents

- [Architecture](docs/ARCHITECTURE.md): how it is built, and the decisions that hold it together.
- [Roadmap](docs/ROADMAP.md): where it is going, and what must stay possible.
- [Operations](docs/OPERATIONS.md): running, hosting and what it costs.
- [Render API](docs/RENDER_API.md): for someone writing a planet, a ship or an effect.

Terrain, imagery and star data come from public sources, listed on the Credits screen of the game
([credits.json](data/defs/visuals/credits.json)).
