# The owner's brief

The newest section wins where they differ.

## 2026-12-23: vehicles, colonies, any device

> For this next pass build and test this with a large workflow(s). If architecture doesn't support these cleanly refactor
> as you go. avoid overfitting privatives as we'll surely expand the game to be even more real and immersive. You have many
> credits to work in parallel.
>
> - auto pilot should be non mission specific and let you pick a target, e.g. orbit height, some body in the solar system,
>   landing on a specific body, a ship to dock with. tell you the odds and then take you through step by step controlling
>   your own staging, thrust, waypoints, etc. it can be disengaged and re-engaged and autopilot works around what it can
>   work with/current state.
> - loading should take around <10s to first ~playable/clickable on any modern device (gaming pc to like a recent
>   iphone/pixel, we should prob test a grid of devices and network configs, for mobile minimally it should prob work as a
>   installable pwa). it should look good and then get better as things load in as needed. even better if we can lean on
>   server-side where feasible to simplify and really wow factory. if the device supports it, still expect AAA photorealism
>   sometime after starting. we should support mobile in the same universe/server and really think the right game controls
>   that work for those devices.
> - we should support air / water / ground vehicles to the level of quality, photo, animation, and physics realism as if
>   that was the main game. they should function for all the various environments possible in the game. For now can keep
>   models simple so we can loop iterate to refine them to hyper real in a future pass. we should also support standing
>   structures and space stations, e.g. build a full colony on the moon with a garage of ridable vehicles. when we build
>   the crafts we should study real ones, sound designs, collision behaviors, etc. also think through the right space craft
>   shapes to actually support bringing them over and how unloading/piloting/driving mechanics work. in the future we might
>   even support mining/built launch pads/etc level of gameplay as well as EVAs/walking around. We may also allow
>   building/customizing vehicles/crafts in some way.
>
> as an e2e test we should be able to autopilot several parallel missions (as if we were a player doing it) on the main prod
> server that ship and assemble a space station in orbit and a plausible colony on the moon. then i can like fly there in
> some god/observer mode to inspect it.
>
> another e2e: walk along the deck of an aircraft carrier controlled by another player going in the sea. Take and fly an
> aircraft from the deck and land onto another carrier unmanned, take it over and steer it to a dock, walk from dock to a
> jeep, then drive to airfield, take plane to land near a rocket pad, then get into that rocket (actually climb the ladder
> etc on the pad), and dock with a friends fuel resupply in low orbit, refuel, then go and land on the moon. No loading
> screens or menus in between.
>
> another e2e: a team of 10 players builds a full little town colony on the moon all from launches from earth. The pods
> interconnect so you can walk within airlock for a garden, solar, lunar craft pad, etc. almost feels star citizen level
> but all built and shipped over with auto pilot. We prob need to allow these structures/parked things to persist much
> longer on log out.

Then, on testing devices and on hosting:

> yeah emulate as best you can but ok if it's approximate . I'm ok with beefy server just as long as cost scales with usage,
> we can't expand base cost with zero users. also if it auto scales dynamically that's great. you have both railway and modal
>
> yeah I can see cases like auto pilot or in atmosphere, moving etc that hold compute even when offline
>
> yeah don't go too far down optimizing ka lae bc we will probably later swap for deeper procedural planets in a future pass
>
> note moon modules as feature isn't moon specific thou we can start there. like future venus balloon, etc.
>
> when you are done could be nice to have quick and simple video of those e2e gameplay scenes as proof I can watch, copied to desktop
>
> also one thing that'd be cool in settings is a debug performance button someone can run to do a detailed graphics profile on diff
> scenes and then submit to backend for us to analyze in batch, esp for poor perf machines
>
> nice and in the future we can maybe even rent various devices online to run that test and collect data

Then, on what a phone showed, and on graphics and physics:

> nice yup it loads, just ui scale/touch controls pretty off as expected
>
> while this is happening in bugs or graphics roadmap items (keeping in mind well in the future swap to procedural bodies) we
> cannot farm out to Claude -p (run with ultra code, xhigh effort, and opus). making clouds better, physics, etc.

## 2026-12-21: the pivot to an MVP

> - for now lets focus on getting the game e2e playable multiplayer and hosted (less/pause on planet set, minor graphics
>   things, more ships etc.). below are some future directions to steer architecture towards (ie delete and rebuild as
>   needed if what we built wont work) but not yet explicitly build these features on yet.
> - rename the project+repo+UIs to "Failure to Orbit" (rather than fable space program)
> - lets clean up the repo, purging all misc scripts etc and bloated .md files not needed
> - we will in the future swap out all planets for agent baked procedural rendering (dont do any more work here, e.g.
>   we'll have a dynamic workflow script build a planet), we'll also use a similar workflow for baking new ships and
>   other asserts.
> - we will in the future want to allow folks on even poor/mobile devices to play in the same universe with just certain
>   downgraded or ideally server-side computed features (while keeping photo realism for the best devices)
> - we will in the future want to add multiplayer constructed space stations, ground bases, mining, astronomy,
>   cars/vehicles, physics accurate airplanes/gliders/jets etc. also the ability to EVA or walk around within ships,
>   within moving ground/fly/orbiting ships. can imagine that its literally a full sandbox game even if you just stayed
>   on earth.

## Standing decisions

- Hosting is Railway and Modal. Cost follows use: a large server is fine while people play, and scaling by itself is
  welcome, but the cost with nobody online must not rise above what it is now (about $7 a month with the plan, measured
  2026-12-23). What is really under way may hold compute with its owner offline: an autopilot's mission, a flight in the
  air, anything moving. What stands still may not. Stay on the Hobby plan; tell the owner before Pro or any rise in standing spend.
- The whole game must also run locally, end to end, with one command.
- Identity is anonymous by default, with room for other sign-ins later. No alerting yet.
- No more real-world tile datasets: everything new is procedural.
- The live universe may be wiped whenever that makes an update clean: accounts and ships there are not kept for now.
- The game stays non-commercial for now, so the launch sites' CC BY-NC-SA imagery and the cloud map stay. A layer of our
  own may replace them; it has to before the game earns money in any way.
- Players see who is online, join or invite each other to a time, meet, dock and lend a ship to anyone. Messages, crews and
  links to friends are out for now.
- A flight is flown by hand or by Auto, and a launch has its help card. Nobody is led key by key through a goal.
- A pilot lives in the browser they began in, without a code that brings them back, for now.
- There is one game, the shared one: no offline practice for players. The performance test and the local simulation stay.
- Never touch the Railway project `haulpoint-tms`, or Modal apps outside the environment `fsp`.

## The original brief (2026-11)

Build a AAA-quality, photorealistic spaceflight simulator that runs in desktop Chrome/Edge on WebGPU, on a modern dedicated GPU. Don't build a WebGL fallback or a mobile version.

World
- A photorealistic Earth at true scale (atmosphere, clouds, oceans, day/night), with a fictional but plausible launch pad to start from.
- The real Moon at its true size and distance, with terrain detailed enough to fly over and land on.
- Every body must look photorealistic at every distance: standing on the pad, climbing through the atmosphere, in orbit, and far out in deep space. The view must change seamlessly during flight, with no loading screens, visible LOD popping, or swaps between separate scenes.
- KSP-style physics: patched conics with spheres of influence, on rails while coasting and integrated during burns and in atmosphere, plus atmospheric drag, reentry heating, and time warp. Keep the true scale: solve the precision and LOD problems it creates instead of shrinking the world.

Vehicle
- A fictional but plausible modern multi-stage rocket with a crew capsule and a lunar lander. It needs convincing engine plumes and burns, visible stage separation, and full sound design (ignition, rumble, staging, reentry, muffled in vacuum).

Controls & UI
- KSP-style controls: a navball, throttle, pitch/yaw/roll, a stage stack that the player fires by hand, and SAS with hold modes (stability, prograde/retrograde, normal/antinormal, radial in/out). The player flies every burn by hand: no autopilots.
- Three views: a first-person cockpit (no EVA for now), a third-person chase cam, and a map view for planning orbits (trajectories, Ap/Pe, maneuver nodes).

Architecture
- Don't hard-code this one mission. Planets, moons, vehicles, and launch sites should be data-driven, so we can add new ones later without rewriting the engine. Leave room to add EVA later, both floating in space and walking on planet and moon surfaces.

Don't cut corners
- Rendering: physically based atmospheric scattering (sky color, sunsets, the glow at the planet's edge from orbit), real elevation data with streamed high-res terrain on Earth and the Moon, Sun lighting, and a real starfield. No blue gradients, halo sprites, or smooth spheres.
- Simulation: Earth rotates (launches pick up its spin), the Moon really orbits, and landings collide with the actual terrain. The map view draws true predicted trajectories across SOI changes, with maneuver nodes the player can edit. The navball is a true 3D ball with prograde/retrograde, normal, and radial markers.
- Vehicle: detailed models and a real cockpit interior. Plumes respond to throttle and air pressure, and spent stages fall away as physical objects. Reentry shows plasma, builds heat, and can destroy the ship. Splashdown needs parachutes and a real ocean. Sound reacts to throttle, altitude, and camera position.
- Finish: no placeholder art, stubs, or TODOs, and 60 fps on the target GPU. To call it done, fly the whole mission under real physics. Test scripts may drive the controls, but no teleporting or cheats.

Process
- Work on your own until you're done, and only stop if you're truly blocked. Check your own work as you go with automated tests and browser screenshots.
- When you use workflows or subagents, be mindful of model choice and scale: match the model to each task, and don't start more agents than the work needs.

Resources
- The .env file has keys for OpenAI, Hugging Face, and ElevenLabs. The Modal CLI is logged in for GPU jobs; leave the existing Modal apps alone. Use any of these if they help (textures, sound effects, GPU jobs), up to $500 per provider. Never commit the keys or ship them to the client.

Done means I can launch from the pad, reach orbit, land on the Moon, return to Earth, and survive reentry and splashdown, all in one session.

--- expansion ---

These requirements extend the original scope; exceptions below apply only where stated.

World & vehicles
- Expand to the entire solar system at true scale, with all planets and major moons on real orbits. Keep the Earth and Moon detail above; other bodies may use placeholder visuals and simple surfaces for now, overriding the original terrain and no-placeholder requirements for those bodies only. Players must be able to reach and orbit them. Design for landing in a future update.
- Offer a varied fleet of plausible rockets and spacecraft for different capabilities and flight profiles. Players freely choose a vehicle and launch from Earth; don't tie vehicles to prescribed missions.

Live multiplayer
- Design and implement the backend, networking, and hosting. Choose Modal, Netlify, Railway, or a combination to fit the architecture; credentials are already set up. Create a GitHub repo called fable-space-program for the project.
- Build around lobbies, but put everyone in one shared mega-lobby for now. Architect for front-page-of-Hacker-News traffic, with basic load tests and documented capacity, bottlenecks, and a scaling path.
- Players share a live universe and can rendezvous, dock with each other, undock, and crash into each other freely. Support multiple Earth launch pads and concurrent launches. Decide how docked craft share control.
- Persist ships and docked assemblies across logout, reconnects, and server restarts. Choose sensible, configurable universe-timeout and cleanup rules for abandoned ships and debris; define the clock used and how activity and docking affect expiry, and make the rules visible to players.
- Choose and implement the most fun workable multiplayer time-warp model. Resolve how players at different flight stages coexist, synchronize for encounters, and handle collisions, docking, and persistent ships through warp.
- Extend the KSP-style map with live player craft, predicted intercepts, closest approaches, relative motion, and maneuver planning for rendezvous across spheres of influence.

Presentation & access
- Give the front end AAA polish: a Battlefield 1-inspired menu over a live Earth and space view, with vehicle selection and a seamless transition into spawning and launch.
- Detect WebGPU/device capabilities and run a short performance benchmark to automatically choose graphics settings; allow manual adjustment. Clearly block mobile and unsupported devices with an explanation. Keep the desktop WebGPU target.

Don't cut corners
- Shared simulation: use server-authoritative state and a coherent time model. Handle latency, reconnects, and simultaneous interactions; nearby players must agree on positions, burns, collisions, and damage. Don't fake multiplayer with cosmetic ghost ships or client-only outcomes.
- Docking and collisions: implement relative-velocity contact, collision response, docking-port alignment, persistent physical assemblies, and undocking with consistent momentum and control. No overlapping ships disguised as docking. Keep fast-moving craft from tunneling through each other, and handle launch-pad contention.
- Time warp: implement the synchronization rules end to end, including entering and leaving warp near other craft, burns, SOI transitions, logout, and cleanup. No divergent timelines silently merged by teleporting ships, or a global warp control that makes everyone else's flight unplayable.
- Map and scale: derive trajectories and intercepts from the actual simulation and its time model, including moving targets and SOI changes. Preserve precision for close docking anywhere in the solar system. No decorative orbit lines, scripted rendezvous, or shrinking distances.
- Persistence and capacity: save authoritative state durably and recover it after a restart, including docked assemblies. Scale simulation and network updates by proximity and relevance while keeping the mega-lobby coherent; don't broadcast every object every frame. Bound abandoned-object growth and measure load with simulated active players, not just idle connections or HTTP requests.
- Verification: test with separate clients flying, docking, colliding, warping, disconnecting, and reconnecting, including under latency. Demonstrate restart recovery, expiry behavior, an interplanetary flight into orbit, and concurrent launches. Report measured load-test limits honestly; architecture alone isn't proof of capacity.

Resources & completion
- The original $500 per provider allowance is for R&D, not a hosting budget cap. Estimate ongoing hosting costs and ask for additional funds when needed. Keep credentials out of GitHub and the client.
- The original Earth-Moon-return flight still needs to work. Completion also requires the deployed multiplayer experience, freely selectable vehicles, persistent ships, working rendezvous and docking between real clients, reachable solar-system destinations, and the polished menu and automatic graphics setup above.
