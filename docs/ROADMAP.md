# Direction beyond the MVP

None of this is being built yet. It is here because it constrains what we build now. Each section says where we are
going, the seam that keeps the way open, and the mistake that would close it.

## Worlds and assets baked by agents

Every planet, ship and other asset will be replaced by procedural work written and judged by agent workflows: one
workflow run builds one planet or one ship. Today's planets, bakes and ship models are therefore frozen. Fix what
breaks play; add nothing.

- **Ships.** The seam exists. A part names a visual generator (`src/render/vehicle/parts/registry.ts`); physics reads
  mass, colliders and modules from the part definition and never the mesh.
- **Planets.** Bodies are drawn by technique today. When the first baked planet lands, add an optional `renderer` id to
  `BodyDef`; the stock terrain, ocean and atmosphere features skip a body that names one.
- **The rule for a planet:** it ships a deterministic height function that runs on the CPU first, then a picture that
  matches it. A planet that exists only on the GPU cannot be landed on. The contract to aim for is small:
  `heightAt(dir, detail)`, `range()`, `boundAbove(dir, detail)`.
- **The rule for anything baked:** content is data plus a registered module, addressed by id, with nothing in the
  engine that knows its name. A bad asset must fail alone: a ship whose part has vanished is set aside, not fatal.

## The same universe on weak and mobile devices

A phone should fly in the same universe as a workstation, with less drawn and less computed on the device, while the
best machines keep photorealism.

- **The seam is `FlightSession` + `SimSnapshot`.** A `ViewerSession` would interpolate what the server already streams
  (poses, fuel, temperatures, structure) and leave prediction, contact and planning to the server.
- **A mobile picture is a second, small `Renderer`** over the same snapshot, not more switches on the desktop one.
- **Do not** let the app, HUD, map or renderer reach past `FlightSession`, and do not make a client's correctness
  depend on simulating. The gate refuses phones honestly until this exists.

## A sandbox: stations, bases, mining, astronomy, vehicles, aircraft, EVA

It should be a full game even for someone who never leaves Earth.

| Thing | How it fits |
|---|---|
| Stations | Docked assemblies already are. Needs building tools and shared ownership, not new physics |
| EVA in free space | A small vessel with a suit part |
| **Walking inside a moving ship** | A **rider**: `{ parentVesselId, partKey, localPosition, localRotation, localVelocity }`, moved kinematically in the parent's frame after the parent steps. It becomes a vessel only when it leaves the hatch. Docking, warp, merges and hand-overs then carry riders for free. **Do not** make walkers rigid bodies in the contact solver |
| Ground vehicles | A wheel module, tyre friction, and brake and steer inputs |
| Aircraft | A `wing` aero element and control-surface modules. Today's aero has no lift worth the name |
| Ground bases | Placed structures with collision. Vessels can already be held to the ground |
| Mining | Stock per place, keyed `(body, cell)`. **Do not** deform terrain: proven height bounds depend on it being fixed |
| Astronomy | Instruments that read the real ephemerides and star catalogue |

New kinds enter through the island and its vessel report. Keep them out of `src/universe/host.ts`.

## Scale

One Node process runs one universe. The way up is more islands per process, then islands in worker threads, then more
processes behind the `DirectoryPort` interface. Measure first: the cost of a pilot is written in
[OPERATIONS.md](OPERATIONS.md).
