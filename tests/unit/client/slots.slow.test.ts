/**
 * THE REPLICA'S SCRATCH ISLANDS HOLD AND DROP NOTHING OF THE LIVE ISLAND'S GROUND (review 1 of netcode-client,
 * finding 3; src/client/net/slots.ts).
 *
 * The suites' ground is in memory for free: `release` does nothing and a body is always loaded, so nobody saw
 * that the island `checkSlow` reads twice a second, the island whose bytes the hash line asks for and the
 * island a restore replaces each dropped the live island's `vessel:` / `impact:` / `body:` slots when they were
 * disposed (the review: 37 discs asked for and 37 slots released in a 16 s landing with no restore at all).
 * HERE THE CLIENT'S GROUND COUNTS AND IS SERVED LAZILY: a body is loaded only while a slot holds it, a request
 * is answered a turn of the event loop later, and every request and release is kept by the slot's full name.
 *
 * THE LINE: a slot is asked for when the live island needs it and released when the live island (or the
 * session's end) lets go of it; it is never released while its vessel is a member of the live island, and never
 * asked for again after a release.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { TerrainLoadResult, TerrainProvider } from '@/core/contracts/terrain';
import { stateCopier, type IslandCopier } from '@/client/net/replica';
import type { IslandDeps } from '@/sim/island';
import { flatTerrain } from '../session/fixtures';
import { stateBodyOf } from '../../net/client/harness/reversalRuns';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

let defs: DefLibrary;
const SCENARIO = 'slots-landing';

/** A lander `height` m above the ground of its body, at rest. */
function landing(base: DefLibrary, height: number): DefLibrary {
  const from = base.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(from);
  // What it breaks into, and when, hangs on its load: its own, and not that of the recorded flight.
  const resources = { capsule: { RCSProp: 150, Ablator: 150 }, 'ascent-stage': { LOX: 8452.174, CH4: 2347.826, RCSProp: 228.84 }, 'descent-stage': { LOX: 17966.04, CH4: 4990.567, RCSProp: 133.825 } };
  const scenario: ScenarioDef = { ...from, id: SCENARIO, milestones: [], resources, start: { kind: 'state', bodyId, r: [0, 0, base.bodies[bodyId]!.radius + height], v: [0, 0, 0], attitude: 'radialOut' } };
  return { ...base, scenarios: { ...base.scenarios, [SCENARIO]: scenario } };
}

beforeAll(async () => {
  defs = await library();
});

interface Counting extends TerrainProvider {
  /** Every request and release, in order, by the slot's name at the authority. */
  log: { what: 'load' | 'release'; slot: string }[];
  held: Map<string, string>;
}

/** The suites' flat ground behind an authority that serves lazily and counts. */
function countingLazy(lib: DefLibrary): Counting {
  const log: Counting['log'] = [];
  const held = new Map<string, string>();
  /** The request each slot waits for (a slot released before its answer holds nothing). */
  const asked = new Map<string, number>();
  let serial = 0;
  const load = (bodyId: string, slot: string): Promise<TerrainLoadResult> => {
    log.push({ what: 'load', slot });
    const mine = ++serial;
    asked.set(slot, mine);
    // (Answered a turn later: until then the slot is 'loading' and the body is not in.)
    return Promise.resolve().then(() => {
      if (asked.get(slot) === mine) held.set(slot, bodyId);
      return { ok: true as const };
    });
  };
  return {
    ...flatTerrain(lib),
    log,
    held,
    bodyLoaded: (bodyId: string): boolean => [...held.values()].includes(bodyId),
    loadBody: (bodyId, slot) => load(bodyId, slot),
    loadDisc: (bodyId, _dir, _radius, slot) => load(bodyId, slot),
    release: (slot: string): void => {
      log.push({ what: 'release', slot });
      asked.delete(slot);
      held.delete(slot);
    },
  };
}

interface Flight {
  terrain: Counting;
  bot: Bot;
  world: World;
  restores: { inPlace: number; decoded: number };
  /** The pilot's craft. */
  craft: string;
}

async function fly(height: number, seconds: number, script: ((world: World, bot: Bot) => void) | null = null): Promise<Flight> {
  const lib = landing(defs, height);
  const world = await World.create({ scenario: SCENARIO, defs: lib });
  const terrain = countingLazy(lib);
  world.clientTerrain = () => terrain;
  const restores = { inPlace: 0, decoded: 0 };
  world.botOptions = () => ({
    // (The session's own copier, counted: which restores put the state back in place and which decoded another island.)
    copier: (deps: IslandDeps): IslandCopier => {
      const inner = stateCopier(deps) as IslandCopier;
      return { ...inner, restore: (copy, island) => {
        const out = inner.restore(copy, island);
        restores[out === island ? 'inPlace' : 'decoded']++;
        return out;
      } };
    },
  });
  const craft = await world.server.addScenarioCraft(SCENARIO, 'ann');
  const bot = world.addBot('ann', profileOf('rtt150', 3));
  await world.seat(bot, craft.vesselId);
  script?.(world, bot);
  await world.run(seconds);
  return { terrain, bot, world, restores, craft: craft.vesselId };
}

const levers = (throttle: number): ControlInputs => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle });

/** The slots of the log by name: how often each was asked for, how often released, and whether anything came after its release. */
function bySlot(log: Counting['log']): Map<string, { loads: number; releases: number; afterRelease: number }> {
  const out = new Map<string, { loads: number; releases: number; afterRelease: number }>();
  for (const e of log) {
    const s = out.get(e.slot) ?? { loads: 0, releases: 0, afterRelease: 0 };
    if (s.releases > 0) s.afterRelease++;
    if (e.what === 'load') s.loads++;
    else s.releases++;
    out.set(e.slot, s);
  }
  return out;
}

/** The vessel a slot of the authority is of (`<policy>/vessel:<id>`, `<policy>/impact:<id>`), or null for the island's own slot. */
const vesselOf = (slot: string): string | null => /\/(?:vessel|impact):(.+)$/.exec(slot)?.[1] ?? null;

describe("the replica's scratch islands and the live island's ground, over an authority that serves lazily and counts", () => {
  it('a fall over the ground with `islandSlow` compared twice a second and the hash line asking the ring for bytes: every slot is asked for once and nothing is released until the session ends; the clock is never held', async () => {
    // (Three hundred metres up, at rest, twelve seconds: the craft falls 117 m inside the terrain regime; nothing breaks and no member leaves.)
    const f = await fly(300, 12);
    const s = f.bot.session;
    const stats = s.replica.stats;
    const slots = bySlot(f.terrain.log);
    const line = `slots ${JSON.stringify([...slots])}; islandSlow compared ${stats.slowChecked}; asks of scratch islands left out ${stats.slotsLeftOut}; hashes compared ${f.bot.hashes.compared}; frames ${f.bot.frames}`;
    // The scratch islands were there, and asked: `checkSlow` compared, the hash line read the ring.
    console.log(`[slots] a fall of 12 s: ${line}`);
    expect(stats.slowChecked, line).toBeGreaterThan(10);
    expect(f.bot.hashes.compared, line).toBeGreaterThan(50);
    expect(stats.slotsLeftOut, line).toBeGreaterThan(stats.slowChecked);
    // THE LIVE ISLAND'S GROUND: its body, the disc under the craft, the disc of its impact hint; each asked for ONCE, none released.
    expect(slots.size, line).toBeGreaterThanOrEqual(2);
    expect([...slots.keys()].some((k) => vesselOf(k) !== null), line).toBe(true);
    expect([...slots.keys()].some((k) => vesselOf(k) === null), line).toBe(true);
    for (const [name, n] of slots) expect(n, `${name}: ${line}`).toEqual({ loads: 1, releases: 0, afterRelease: 0 });
    // The picture ran: the replica is not held, and stands where the clock is.
    expect(s.held, line).toBe(false);
    expect(s.terrainRefusal(), line).toBeNull();
    expect(f.bot.frames, line).toBeGreaterThan(600);
    expect(s.netStats().resyncsAsked, line).toBe(0);
    // THE END: each slot is released, once, and the authority holds nothing.
    s.dispose();
    for (const [name, n] of bySlot(f.terrain.log)) expect(n, `${name} after the end`).toEqual({ loads: 1, releases: 1, afterRelease: 0 });
    expect(f.terrain.held.size).toBe(0);
  }, 120_000);

  /** The line of a flight in which members come and go: held while a member, let go once when not, never asked for again. */
  const holdsItsMembers = (f: Flight, line: string): void => {
    const island = f.bot.session.replica.island!;
    for (const [name, n] of bySlot(f.terrain.log)) {
      // Never asked for again after its release, and released at most once.
      expect(n.afterRelease, `${name}: ${line}`).toBe(0);
      expect(n.releases, `${name}: ${line}`).toBeLessThanOrEqual(1);
      const vesselId = vesselOf(name);
      // A member's ground is held; the ground of a vessel that is no member any more is let go. The island's own (its body)
      // while it holds a member; an island that holds none has let it go, once (builder 14: and stands, asking nothing).
      if (vesselId !== null) expect(n.releases, `${name}: ${line}`).toBe(island.member(vesselId) !== null ? 0 : 1);
      else expect(n.releases, `${name}: ${line}`).toBe(island.members.length > 0 ? 0 : 1);
    }
    expect(f.bot.session.held, line).toBe(false);
    f.bot.session.dispose();
    for (const [name, n] of bySlot(f.terrain.log)) expect(n.releases, `${name} after the end`).toBe(1);
    expect(f.terrain.held.size).toBe(0);
  };
  const lineOf = (f: Flight): string => {
    const stats = f.bot.session.replica.stats;
    return `restores in place ${f.restores.inPlace}, by a decode ${f.restores.decoded}; slots ${JSON.stringify([...bySlot(f.terrain.log)])}; members ${f.bot.session.replica.island!.members.map((m) => m.vessel.id).join(', ')}; reaped ${stats.slotsReaped}; left out ${stats.slotsLeftOut}; rollbacks ${stats.rollbacks} ${JSON.stringify(stats.rollbackCauses)}`;
  };

  it('A RESTORE THAT DECODES ANOTHER ISLAND (levers the server dropped are taken back across the separation the pilot was shown at once): the island that takes the place holds the ground the replaced one held; the staged piece keeps its disc through the replay; nothing is released', async () => {
    let turns = 0;
    let stagedAt = 0;
    let partedAt = 0;
    const f = await fly(300, 8, (world, bot) => {
      bot.pilot = (s, commands) => {
        turns++;
        // (A first lever early: the server measures the margin of its stamp, without which nothing is shown before
        // the server. Then the stage, shown at once; and from there a lever at every turn that the server drops and
        // says so a round trip later: the one on its way when the craft parts is taken back ACROSS the parting.)
        if (turns === 45) {
          stagedAt = turns;
          commands.stage();
          world.server.dropLevers = 1000;
        }
        if (partedAt === 0 && s.vessels.length > 1) partedAt = turns;
        if (partedAt > 0 && turns === partedAt + 12) world.server.dropLevers = 0;
        return levers(stagedAt === 0 ? (turns >= 5 ? 0.1 : 0) : partedAt > 0 && turns > partedAt + 12 ? 0.2 : turns % 2 === 0 ? 0.2 : 0.4);
      };
    });
    const line = `${lineOf(f)}; staged at turn ${stagedAt}, parted at turn ${partedAt}; levers dropped ${f.bot.session.netStats().inputsDropped}; reversals ${f.bot.session.netStats().reversals}`;
    expect(partedAt, line).toBeGreaterThan(stagedAt);
    expect(f.bot.session.netStats().inputsDropped, line).toBeGreaterThan(0);
    expect(f.bot.session.netStats().reversals, line).toBe(0);
    expect(f.restores.decoded, line).toBeGreaterThan(0);
    // (The staging made a piece: it is a member, with a disc of its own.)
    expect(f.bot.session.replica.island!.members.length, line).toBeGreaterThan(1);
    for (const [name, n] of bySlot(f.terrain.log)) expect(n, `${name}: ${line}`).toEqual({ loads: 1, releases: 0, afterRelease: 0 });
    holdsItsMembers(f, line);
  }, 120_000);

  // RESTATED (builder 13, on request netcode-client-11 - contact-docking's answer, 9efd7186's table): what "broke off and was
  // gone" in fourteen seconds before c4a1810e was the landing gear FALLING THROUGH THE GROUND (the fault that commit cured).
  // Now every piece a hard fall makes is made and gone in the same tick (no island holds it at a tick's end: it never has a
  // slot), and THE MEMBER THAT IS GONE IS THE CRAFT ITSELF: thrown up by the blast of its descent stage at the touchdown, it
  // comes down again and is destroyed 76.6 s after the start. So the flight is eighty seconds, and what is let go is the
  // ground of THE PILOT'S OWN CRAFT, gone: THE CLIENT RELEASES IT, ONCE (the replica's island ends the member with the
  // server's operation, followed out). What this case no longer holds - a piece with a slot of its own that is gone while the
  // craft flies on - no case of the client's holds now (hand-off, builder 13). BUILDER 14: what was red there was not the
  // destroy's replay - the replica's island that held no member any more (the craft gone) was advanced on, and its ground gate
  // asked for the body its last member's departure had let go (`PredictingReplica.run`: such an island stands now). The case
  // below holds what this one no longer does.
  // WHAT THE HARD LANDING NO LONGER HOLDS (builder 14, the lead's order on request netcode-client-11): A PIECE WITH A SLOT OF ITS
  // OWN THAT IS GONE WHILE THE CRAFT FLIES ON. The scene's lander 300 m up; its legs taken in at turn 30 and staged at turn 45 as
  // in the restore's case above (the same parting: the descent stage, `~stage-separator`, is the spent stage), and from there at
  // full throttle. The spent stage falls the 300 m and meets the ground 18.5 s after the start; ITS ENGINE AND ITS LANDING LEGS,
  // taken in, BREAK OFF AS PIECES OF THEIR OWN (members with their own discs) AND ARE DESTROYED WITHIN THREE TICKS, while the
  // craft flies on and the rest of the stage lies on the ground.
  it('A SPENT STAGE THAT FALLS AND BREAKS WHILE THE CRAFT FLIES ON (the lander 300 m up, legs in at turn 30, staged at turn 45, then full throttle): the ground of the piece that breaks off it and is destroyed is let go once and never asked for again; the craft\'s, the stage\'s and the island\'s are held', async () => {
    let turns = 0;
    let stagedAt = 0;
    let craft: string | null = null;
    let spent: string | null = null;
    const f = await fly(300, 30, (_world, bot) => {
      bot.pilot = (s, commands) => {
        turns++;
        if (turns === 30) commands.toggleLegs();
        if (turns === 45) {
          stagedAt = turns;
          commands.stage();
        }
        if (spent === null && s.vessels.length > 1) {
          craft = s.activeVesselId;
          spent = s.vessels.find((v) => v.id !== s.activeVesselId)?.id ?? null;
        }
        return levers(stagedAt > 0 ? 1 : 0);
      };
    });
    const island = f.bot.session.replica.island!;
    // (What the server ended: the pieces that broke off the spent stage, and nothing else.)
    const ended = f.world.server.ended;
    const gone = ended.map((e) => e.vesselId);
    const line = `${lineOf(f)}; staged at turn ${stagedAt}; the craft ${craft}, the spent stage ${spent}; the server's ends ${JSON.stringify(ended)}; removed ${JSON.stringify(f.world.server.events.filter((e) => e.event.type === 'vesselRemoved').map((e) => [e.tick, (e.event as { vesselId: string }).vesselId]))}`;
    console.log(`[slots] a spent stage: ${line}`);
    expect(spent, line).not.toBeNull();
    // (A piece of the spent stage is gone - destroyed on the server, a member before it - and the craft flies on, the stage
    // with it in the island: or the line proves nothing.)
    expect(gone.length, line).toBeGreaterThan(0);
    expect(new Set(gone).size, line).toBe(gone.length);
    for (const id of gone) {
      expect(id.startsWith(`${craft}~`) && id !== spent && id !== craft, line).toBe(true);
      expect(island.member(id), line).toBeNull();
    }
    expect(island.member(craft!), line).not.toBeNull();
    expect(island.member(spent!), line).not.toBeNull();
    const slots = bySlot(f.terrain.log);
    for (const id of gone) expect(slots.get([...slots.keys()].find((k) => vesselOf(k) === id) ?? ''), `${id}: ${line}`).toEqual({ loads: 1, releases: 1, afterRelease: 0 });
    holdsItsMembers(f, line);
  }, 120_000);

  it('a hard landing (thirty metres: the craft breaks at the touchdown and is destroyed when it comes down, 76.6 s): the ground of the craft that is gone is let go once, a member\'s never, and none is asked for again', async () => {
    const f = await fly(30, 80);
    const line = lineOf(f);
    const craft = f.craft;
    const slots = bySlot(f.terrain.log);
    // (The craft is gone, and its ground with it - or the line proves nothing.)
    expect(f.bot.session.replica.island!.member(craft), line).toBeNull();
    expect([...slots].some(([name, n]) => vesselOf(name) === craft && n.releases === 1), line).toBe(true);
    holdsItsMembers(f, line);
  }, 300_000);
});
