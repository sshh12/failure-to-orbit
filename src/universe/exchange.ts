/**
 * TANKS BETWEEN A SHIP AND A TOWN. A town has one tank for all clocks, and the ship that pumps may be days ahead. So nobody pumps out
 * of the tank itself: what a ship is to get leaves the tank before the pump starts (`SettlementState.held`), runs into the ship on
 * the ship's own clock (`Flow.line`), and what the ship did not take goes back when the pump has ended. The other way round room is
 * kept for what the ship brings, and what came is booked at the end.
 *
 * NO KILOGRAM IS THERE TWICE, whenever the process dies. What was not pumped stands in the flow, beside the ship's tanks, in
 * whatever the ship is written as; the flow stays when it has ended, and goes in the batch that books the tank and writes down what
 * the ship has now. After a restart every amount that is set aside is therefore judged as at any other time: by the flow of its ship.
 */
import type { Flow, TankLine } from '@/core/contracts/assembly';
import type { ResourceId } from '@/core/contracts/defs';
import type { AccountId, CraftId, PartKey, PrincipalId, SettlementId } from '@/core/contracts/ids';
import type { SettlementDoc, SettlementState } from '@/core/contracts/settlement';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { mayUse } from '@/core/rights';
import { behindPort, burnsOf, type FlowAsk, pipeBetween, startFlow } from '@/sim/assembly/flow';
import { facing, portAt, type PortFace, portsOf, standing, type Makers } from '@/sim/settlement/build';
import { endHeld, setAside, tankOf, townReach, type Town } from '@/sim/settlement/state';
import { standsAt } from '@/sim/support/hold';
import { pipesOf } from '@/sim/vessel/pump';
import type { Vessel } from '@/sim/vessel';
import type { UniverseHost } from './host';
import type { HostedIsland } from './host/api';
import { islandInput, stamp } from './islands';
import type { Universe } from './universe';

export const LINE_RULES = {
  /** A line reaches this far from port to port, m, and parts when the ship has gone the second farther. */
  reach: 40,
  give: 2,
  /** How often the pipe in the town is looked at again, ms: a room may be parted, or a valve turned. */
  pipeEveryMs: 1000,
} as const;

/** Less than this in a tank, or less room, is nothing, kg. */
const DREGS = 1e-6;

export interface LineAsk {
  /** The port of the ship, and the one of the town. */
  own: PartKey;
  host: PartKey;
  /** The part of the town whose tanks are meant. */
  tank: PartKey;
  /** take: out of the town into the ship; bring: the other way round. */
  way: 'take' | 'bring';
  /** Null: what the ship burns; of a ship that burns nothing, and of what it brings, whatever the one has and the other has room for. */
  mix: Flow['mix'] | null;
  /** Null: as much as goes in. */
  kg: number | null;
  by: PrincipalId;
}
export type LineAnswer = { ok: true; id: number; mix: Flow['mix']; kg: number } | { ok: false; reason: string };

/** A town as it is now, with all that was due in it, and what reads its state. */
export interface Inside {
  doc: SettlementDoc;
  town: Town;
  state: SettlementState;
}

/** What the keeper of the towns shows, and the one thing that may be changed. */
export interface TankKeeper {
  readonly make: Makers;
  now(id: SettlementId): { doc: SettlementDoc; state: SettlementState | null } | null;
  /** Null: there is no such town, or it is in orbit, where a station is a ship like another. */
  inside(id: SettlementId): Inside | null;
  documents(): SettlementDoc[];
  keep(state: SettlementState): void;
}

interface Pump {
  id: number;
  town: SettlementId;
  ship: CraftId;
  /** kg not pumped yet, when the ship was last seen; a ship that is lost leaves this behind. */
  left: number;
  line: TankLine | null;
  /** Up-time at which its pipe in the town was last looked at. */
  pipeAt: number;
}

/** The vessel a craft is in now. `island` null: it is in none, and nothing of it runs. */
interface Ship {
  id: string;
  vessel: Vessel;
  island: HostedIsland | null;
}

const no = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
const taking = (f: Pick<Flow, 'to' | 'line'>): boolean => f.to === f.line!.own.craft;

export class Exchange {
  private readonly pumps = new Map<number, Pump>();
  private host: UniverseHost | null = null;

  constructor(
    private readonly u: Universe,
    private readonly towns: TankKeeper,
  ) {}

  /** `host` holds the ships, as they were when the towns were written down: what was under way is taken up. */
  attach(host: UniverseHost): void {
    this.host = host;
    this.pumps.clear();
    const found: Pump[] = [];
    for (const { id: town } of this.towns.documents()) {
      for (const h of this.towns.now(town)!.state?.held ?? []) found.push({ id: h.id, town, ship: h.by, left: Math.abs(h.kg), line: null, pipeAt: -Infinity });
    }
    // (And pumps nothing is set aside for any more.)
    const known = new Set(found.map((p) => p.id));
    for (const h of host.islands.values()) {
      for (const { vessel } of h.island.members) {
        for (const f of vessel.flows) if (f.line && !known.has(f.id)) found.push({ id: f.id, town: '', ship: f.line.own.craft, left: 0, line: f.line, pipeAt: -Infinity });
      }
    }
    for (const p of found.sort((a, b) => a.id - b.id)) this.pumps.set(p.id, p);
  }

  /** The parts of a town something runs to or from now, and the ship at the other end. */
  at(town: SettlementId): { key: PartKey; ship: CraftId }[] {
    return [...this.pumps.values()].flatMap((p) => {
      const held = p.town === town ? this.heldOf(p) : undefined;
      return held === undefined ? [] : [held.key, ...(p.line === null ? [] : [p.line.host])].map((key) => ({ key, ship: p.ship }));
    });
  }

  // ------------------------------------------------------------------------------------------------ start and stop

  /**
   * Begin to pump. For the server's own code, which has judged that whoever asks can reach the line. Whether something may be taken
   * is judged here, and for as long as the pump runs: taking is by the leave of the tank's owner, and bringing by nobody's.
   */
  start(ask: LineAsk): LineAnswer {
    const { u, towns } = this;
    const host = this.host!;
    // (It rests where it last landed, and the line is put to it now.)
    const resting = this.shipOf(ask.own.craft);
    if (resting !== null && resting !== 'on its way' && resting.island) host.rouse(resting.island);
    const on = u.carriers.of(ask.tank.craft);
    const at = on?.kind === 'settlement' ? towns.inside(on.settlement) : null;
    const module = at?.doc.modules.find((m) => m.craft === ask.tank.craft);
    if (!at || !module) return no('There is no such tank');
    const ship = this.shipOf(ask.own.craft);
    if (ship === null) return no('That ship is not there any more');
    if (ship === 'on its way' || ship.island === null || u.vessels.get(ship.id)?.islandId !== ship.island.id) return no('Somebody has to be with the ship');
    const { vessel, island: h } = ship;
    if (standsAt(vessel) === null) return no('It is still moving');
    const apart = this.apart(ship, h, ask, at.doc);
    if (apart === null) return no('There is no port there');
    if (apart > LINE_RULES.reach) return no(`${Math.round(apart)} m apart: a line reaches ${LINE_RULES.reach} m`);
    const take = ask.way === 'take';
    if (take && !this.mayTake(ask.by, module)) return no(`${module.name} is not yours to take from`);
    const taken = this.portTaken(at.doc, ask.host, h.clockId);
    if (taken !== null) return no(taken);
    const pipe = pipeBetween(townReach(at.town, at.state, 'flow', u.up), ask.tank, ask.host);
    if (pipe === null) return no(`No pipe leads from ${module.name} to this port`);
    const behind = behindPort(pipesOf(vessel), ask.own);
    if (behind === null) return no('This port of the ship is in use');

    const { name: shipName } = vessel.crafts.find((c) => c.craftId === ask.own.craft)!;
    const mix = ask.mix ?? (take ? burnsOf(vessel, ask.own.craft) : null) ?? this.whateverFits(at, ask.tank, behind, pipe.passes, take);
    if (mix === null) return no(take ? `${module.name} has nothing ${shipName} has room for` : `${shipName} has nothing ${module.name} has room for`);
    const blocked = mix.find((m) => !pipe.passes(m.resource));
    if (blocked) return no(`The ports of ${at.doc.name} do not pass ${this.nameOf(blocked.resource)}`);
    const [from, to] = take ? [ask.tank.craft, ask.own.craft] : [ask.own.craft, ask.tank.craft];
    const flow: Omit<FlowAsk, 'id'> = { from, to, mix, kg: ask.kg ?? 1, by: ask.by, line: { own: ask.own, host: ask.host, rate: pipe.rate } };
    // (The ship's side of it, in the words the ship itself would answer with. Tried on no list of flows: nothing is changed.)
    const tried = startFlow(pipesOf(vessel), [], { ...flow, id: 0 }, h.island.tick, this.nameOf);
    if (typeof tried === 'string') return no(tried);

    let most = ask.kg ?? Infinity;
    for (const { resource, share } of tried.mix) {
      const tank = behind.find((b) => b.resource === resource)!;
      most = Math.min(most, (take ? tank.room : tank.held) / share);
    }
    const aside = setAside(at.town, at.state, { id: u.nextNumber(), key: ask.tank, mix: tried.mix, kg: take ? most : -most, by: ask.own.craft }, this.nameOf);
    if (typeof aside === 'string') return no(aside);
    const { id, kg } = aside.held;
    towns.keep(aside.state);
    this.pumps.set(id, { id, town: at.doc.id, ship: ask.own.craft, left: Math.abs(kg), line: flow.line!, pipeAt: u.up });
    this.tell(h, { start: { ...flow, id, mix: aside.held.mix, kg: Math.abs(kg) } });
    host.settle();
    return { ok: true, id, mix: aside.held.mix, kg: Math.abs(kg) };
  }

  /** Stop one, whosever ship it is. False: it runs no more. */
  stop(id: number): boolean {
    const p = this.pumps.get(id);
    const ship = p && this.shipOf(p.ship);
    const flow = this.flowOf(ship, id);
    if (!p || !flow || flow.rate === 0) return false;
    this.look(p, true);
    return true;
  }

  /** Once in every pass of the islands, after it: what has ended is booked, and what cannot go on is ended. */
  pass(): void {
    for (const p of [...this.pumps.values()]) this.look(p, false);
  }

  private look(p: Pump, stop: boolean): void {
    const ship = this.shipOf(p.ship);
    if (ship === 'on its way') return;
    const held = this.heldOf(p);
    let flow = this.flowOf(ship, p.id);
    if (flow && held) {
      if (flow.rate > 0 && ship?.island) {
        p.line = flow.line!;
        if (!stop && this.holds(p, flow, ship, ship.island)) {
          p.left = flow.left!;
          return;
        }
        this.tell(ship.island, { stop: p.id });
        this.host!.settle();
        flow = this.flowOf(ship, p.id);
        // (Its island has not come to it yet.)
        if (flow && flow.rate > 0) return;
      }
      if (flow) p.left = flow.left!;
    }
    if (held) {
      const { town, state } = this.towns.inside(p.town)!;
      this.towns.keep(endHeld(town, state, p.id, Math.abs(held.kg) - p.left));
    }
    // (Nothing set aside: the tank went, and all that was in it and on its way with it.)
    if (ship && flow) this.forget(ship, p.id);
    this.pumps.delete(p.id);
  }

  /** The ship holds nothing of the pump any more, and its document says what is in its tanks now. */
  private forget(ship: Ship, id: number): void {
    if (ship.island) this.tell(ship.island, { drop: id });
    else ship.vessel.flows = ship.vessel.flows.filter((f) => f.id !== id);
    this.host!.deed(ship.id);
    this.host!.settle();
  }

  // ------------------------------------------------------------------------------------------------ what there is

  private tell(h: HostedIsland, what: { start: FlowAsk } | { stop: number } | { drop: number }): void {
    const rec = this.u.islands.get(h.id);
    if (rec) islandInput(this.u, rec, { ...stamp(rec, h.island.tick), kind: 'flow', ...what });
  }

  private readonly nameOf = (r: ResourceId): string => this.u.defs.resources[r]?.name ?? r;
  private readonly accountOf = (by: PrincipalId): AccountId => this.u.pilots.get(by)?.accountId ?? (by as string);

  private mayTake(by: PrincipalId, module: SettlementDoc['modules'][number]): boolean {
    return mayUse(this.accountOf(by), module, 'take', this.u.crews);
  }

  private heldOf(p: Pump): SettlementState['held'][number] | undefined {
    return this.towns.now(p.town)?.state?.held.find((h) => h.id === p.id);
  }

  private flowOf(ship: ReturnType<Exchange['shipOf']> | undefined, id: number): Flow | undefined {
    return ship && ship !== 'on its way' ? ship.vessel.flows.find((f) => f.id === id && f.line !== undefined) : undefined;
  }

  /** Null: it is in no vessel any more. */
  private shipOf(craft: CraftId): Ship | 'on its way' | null {
    const on = this.u.carriers.of(craft);
    if (on?.kind !== 'vessel') return null;
    const id = on.vesselId;
    const island = this.host!.islandOfMember(id);
    // (A copy that stands in the island of another clock pumps nothing. The ship itself may stand in the island of a neighbour.)
    if (island && !this.host!.clonesOf(island.id).includes(id)) {
      const vessel = island.island.member(id)?.vessel;
      // (One that is still replaying its journal is not where it seems to be.)
      return vessel && !island.tail ? { id, vessel, island } : 'on its way';
    }
    const far = this.host!.farObject(id);
    return far ? { id, vessel: far.object.vessel, island: null } : 'on its way';
  }

  /** Whether a pump that runs may run on. */
  private holds(p: Pump, flow: Flow, ship: Ship, h: HostedIsland): boolean {
    const { doc } = this.towns.now(p.town)!;
    const held = this.heldOf(p)!;
    const module = doc.modules.find((m) => m.craft === held.key.craft);
    if (!module || (taking(flow) && !this.mayTake(flow.by, module))) return false;
    const { up } = this.u;
    if (up - p.pipeAt >= LINE_RULES.pipeEveryMs) {
      const at = this.towns.inside(p.town)!;
      if (pipeBetween(townReach(at.town, at.state, 'flow', up), held.key, flow.line!.host) === null) return false;
      p.pipeAt = up;
    }
    const apart = this.apart(ship, h, flow.line!, doc);
    return apart !== null && apart <= LINE_RULES.reach + LINE_RULES.give;
  }

  /** From port to port, m; null: one of them is not there. */
  private apart({ id, vessel: v }: Ship, h: HostedIsland, { own, host }: Pick<TankLine, 'own' | 'host'>, doc: SettlementDoc): number | null {
    const { island } = h;
    const module = doc.modules.find((m) => m.craft === host.craft);
    const theirs = module && standing(module, this.towns.make).ports.find((f) => f.key.part === host.part);
    const craft = v.crafts.findIndex((c) => c.craftId === own.craft);
    const mine = portsOf(v.parts.filter((x) => x.craft === craft), own.craft).find((f) => f.key.part === own.part);
    if (!theirs || !mine || island.bodyId !== doc.body) return null;
    const back = quat.conj(this.host!.frames.orientAt(island.bodyId, island.ut));
    const on = standsAt(v);
    const there: PortFace = on ? portAt(mine, on.p, on.q) : portAt(mine, quat.rotate(back, island.stateOf(id)?.r ?? v.r), quat.mul(back, v.q));
    return facing(portAt(theirs, v3.fromTuple(module.p), quat.fromTuple(module.q)), there).distance;
  }

  /** Why no line can be put to a port of a town: a tunnel is at it, or the line of another ship on the same clock. (Of who is hours ahead nobody sees anything here.) */
  private portTaken(doc: SettlementDoc, port: PartKey, clockId: string): string | null {
    const same = (k: PartKey): boolean => k.craft === port.craft && k.part === port.part;
    if (doc.links.some((l) => same(l.a) || same(l.b))) return 'This port is joined to a room';
    for (const p of this.pumps.values()) {
      if (p.town !== doc.id || p.line === null || !same(p.line.host)) continue;
      const ship = this.shipOf(p.ship);
      if (ship && ship !== 'on its way' && ship.island?.clockId === clockId) return `${ship.vessel.crafts.find((c) => c.craftId === p.ship)?.name ?? 'Another ship'} is at this port`;
    }
    return null;
  }

  /** Everything the one has and the other has room for, all to end together. */
  private whateverFits({ town, state }: Inside, tank: PartKey, behind: NonNullable<ReturnType<typeof behindPort>>, passes: (r: ResourceId) => boolean, take: boolean): Flow['mix'] | null {
    const fits = behind.flatMap(({ resource, held, room }) => {
      const there = passes(resource) ? tankOf(town, state, tank, resource) : null;
      const kg = there === null ? 0 : take ? Math.min(there.kg, room) : Math.min(held, there.room);
      return kg > DREGS ? [{ resource, kg }] : [];
    });
    const all = fits.reduce((s, x) => s + x.kg, 0);
    return all > 0 ? fits.map(({ resource, kg }) => ({ resource, share: kg / all })) : null;
  }
}
