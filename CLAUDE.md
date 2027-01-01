# Failure to Orbit

A shared, true-scale spaceflight universe in the browser. Read `docs/ARCHITECTURE.md` before changing anything
structural; `docs/ROADMAP.md` says what must stay possible; `docs/OPERATIONS.md` covers running and deploying.

## Rules

- The server decides; the client predicts. Never show as fact something the server has not said.
- `src/sim`, `src/universe`, `src/session`, `src/terrain`, `src/pilot`: no DOM, GPU, timers, `Date`, `Math.random`.
- App, UI, map and renderer use `FlightSession` and `SimSnapshot` only, never a concrete session. Sessions are
  made in two files only: `src/app/universeLink.ts` (`NetSession`) and `src/app/game.ts` (`createSession`, `rehearse`).
- Engine code never names a specific body, vehicle, part or site. Content and rule values live in `data/defs`.
- Nothing is released: one version of every format, no compatibility layers. Bump and wipe.
- Planets and ship models are frozen until they are rebuilt by bake workflows: fix only what breaks play. Graphics that every
  body and ship shares (clouds, air, light, water, exhaust) may improve, as long as they take a body from its definition.
- Tests assert behaviour a player or operator would notice. No tests of tooling, documents or source text.
- Comments say why, briefly. No history, request numbers, dates or names of who did what.
- Documentation is the few files in `docs/`. Do not add status logs, hand-offs or reviews; git has the history.

## Commands

- `npm run dev`: the game with offline practice. `npm run stack`: the whole game with server and Postgres.
- `npm run check`: types, boundaries and fast tests. Every commit passes it, on GitHub's machines: commit, then
  `node tools/dev/remote.mjs` runs it there and prints what failed (`--files=...`: those tests alone; `--suite=slow`: an hour or
  two). Single test files stay local, and so do the limits of speed: there they are listed as not run.
  The repository is public: what it pushes is published for good.
- Heavy jobs go through `node tools/dev/heavy.mjs --class=cpu|gpu|stack -- <command>`. **One WebGPU browser at a time**:
  the development machine has crashed under parallel GPU load.
- Browser tests need installed Chrome (`channel: 'chrome'`); Playwright's own shell has no WebGPU.
- `node tools/dev/delegate.mjs run <name> --brief=<file>`: a separate Claude session on a worktree of its own, for work that
  runs beside yours. `status`, `say`, `resume` and `stop` go with it. You review and merge its branch.

## Data

`data/tiles`, `data/packs` and `data/sky` are git-ignored, large, and the only local master copies. Never run a script that
walks or edits `data/` without excluding them, and never delete a directory that contains a link into them. Worktrees are
made and removed with `node tools/dev/worktree.mjs add|remove <name>`; **never call `git worktree remove`**: it empties the
masters through the links.
