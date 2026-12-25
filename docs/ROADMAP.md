# Direction

What is decided and being built carries a mark in [ARCHITECTURE.md](ARCHITECTURE.md). This file is about what comes after it. None of
it is being built. It is here because it constrains what we build now: where we are going, the seam that keeps the way open, and the
mistake that would close it.

## Worlds and assets baked by agents

Every planet, ship and other asset will be replaced by procedural work written and judged by agent workflows: one run builds one
planet or one ship. Today's planets and the models of today's parts are therefore frozen. Fix what breaks play; add nothing.
What every body and ship shares (clouds, air, light, water, exhaust) goes on improving, and a baked planet gets it from its definition.

- **Things.** A thing is a form, physics and a look. A baked look replaces the look alone (`LookDef.baked`); the check of things holds
  it to the same form. **Do not** let physics, people or doors read a mesh.
- **Planets.** When the first baked planet lands, add an optional `renderer` id to `BodyDef`; the stock terrain, ocean and atmosphere
  features skip a body that names one.
- **The rule for a planet:** it ships a deterministic height function that runs on the CPU first, then a picture that matches it.
  A planet that exists only on the GPU cannot be landed on. The contract to aim for is small: `heightAt(dir, detail)`, `range()`,
  `boundAbove(dir, detail)`.
- **The rule for anything baked:** content is data plus a registered module, addressed by id, with nothing in the engine that knows
  its name. A bad asset must fail alone.

## Building

| Thing | How it fits |
|---|---|
| Craft editor | A design is a list of parts, `CraftDoc.design`; documents, wire and picture take one already. The editor writes it |
| One's own town plans | `TownPlan` as a document of an account or crew |
| Pads built by players | A settlement module with a clamp station, and a booking of a place. **Do not** tie pads to the launch sites' data |
| Mining | A module that fills a tank at a place; stock kept by `(body, cell)`. **Do not** deform terrain: proven height bounds depend on it being fixed |
| Crew needs, wear, spare parts, money | Contents are straight lines in time already; what is missing is a rule that spends them. **Do not** step a town that nobody visits |
| Rovers at a town's port, hoses, rails | A berth or a link of its own kind; `reach` takes a new word for what passes |
| Giving things away, asking for leave | One more wish in `manage`, with the other's consent |

## More to drive, more to do

- **Vehicles.** A new one is data. A new way of moving (tracks, a towing cable, a rotor, a sail) is a module kind: one file.
- **Astronomy.** Instruments that read the real ephemerides and star catalogue.
- **Weather.** The environment a craft asks has a place for wind. It must be a function of place and tick, the same on both sides.
- **Transfer between two ships at sea, sinking, soft ground that keeps its ruts for physics**: not before somebody needs them.
- **Autopilots that walk.** Goals move crafts. A leg for a person fits the same table when a mission needs one.
- **Other ways to steer** (one hand, tilt, remapped keys) are schemes, which are data; what is missing is a page that writes them.

**Do not** let the app, the HUD, the map or a renderer reach past `FlightSession`, and do not make a client's correctness depend on
simulating: a watcher and a weak phone must stay possible.

## Scale

One Node process runs one universe. The way up: a larger machine, then islands in worker threads, then more processes behind the
`DirectoryPort` interface, then several universes. What must stay true for that: a host reads the directory's records and changes
none, speaks to it through the port, and islands share no object. Measure first: the cost of a pilot is written in
[OPERATIONS.md](OPERATIONS.md). Climb when the 95th percentile of a pass stays over 12 ms with real players, not before.

Nothing may be added that costs money while nobody is there.
