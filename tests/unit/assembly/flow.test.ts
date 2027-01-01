import type { AssemblyLink, Flow } from '@/core/contracts/assembly';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import { flowEnds, routeFlows, settleFlows, startFlow, type Assembly, type FlowAsk, type FlowEnd, type ReachInput } from '@/sim/assembly';
import { assembleVessel, dockMerge, type Vessel } from '@/sim/vessel';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadLibrary } from '../sim-vessel/helpers';
import { dice, facing, partDef, portDef, Yard } from './build';

const name = (r: string): string => ({ LOX: 'oxygen', CH4: 'methane' })[r] ?? r;
const tank = (id: string, lox: number, ch4: number): PartDef =>
  partDef(id, { resources: [{ resource: 'LOX', capacity: lox, tankBottomY: 0, tankHeight: 2 }, { resource: 'CH4', capacity: ch4, tankBottomY: 2, tankHeight: 2 }, { resource: 'Ablator', capacity: 50, tankBottomY: 0, tankHeight: 1, transferable: false }] });
const engine = partDef('engine', {
  modules: [{ type: 'engine', thrustVac: 1e5, ispVac: 350, ispSL: 300, minThrottle: 0.4, throttleable: true, spoolUp: 1, spoolDown: 1, maxIgnitions: null, propellants: [{ resource: 'LOX', ratio: 18 / 23 }, { resource: 'CH4', ratio: 5 / 23 }], nozzles: [], chamberPressure: 1e7, plume: '', sound: '' }],
});

/** A tanker, a lander of two tanks and a third ship, in a row: tanker - lander - other. */
function row(o: { giver?: number; lander?: number } = {}): { yard: Yard; input: ReachInput; shut: Set<string>; kg(craft: string, r: string): number; all(r: string): number } {
  const yard = new Yard();
  const link = (a: number, b: number): void => yard.link(a, b);
  yard.craft('tanker', 'Pelican');
  yard.part('tank', tank('big', 36_000, 10_000));
  const ta = yard.part('port', portDef('ring'), 0, { x: 2, y: 2, z: 0 }, facing(1, 0));
  yard.craft('lander', 'Egret');
  const lower = yard.part('lower', tank('lower', 30_000, 8_000));
  yard.part('upper', tank('upper', 12_000, 3_500), lower);
  yard.part('engine', engine, lower);
  const la = yard.part('port', portDef('ring'), lower, { x: -2, y: 2, z: 0 }, facing(-1, 0));
  const lb = yard.part('aft', portDef('ring', { maxRate: 200 }), lower, { x: 2, y: 2, z: 0 }, facing(1, 0));
  yard.craft('other', 'Heron');
  const other = yard.part('tank', tank('small', 9_000, 2_500));
  const oa = yard.part('port', portDef('ring'), other, { x: -2, y: 2, z: 0 }, facing(-1, 0));
  link(ta, la);
  link(lb, oa);
  const fill = (part: string, craft: number, share: number): void => {
    const p = yard.parts.find((x) => x.instanceId === part && x.craft === craft)!;
    p.resources = p.def.resources!.map((r) => r.capacity * share);
  };
  fill('tank', 0, o.giver ?? 1);
  fill('lower', 1, o.lander ?? 0.2);
  fill('upper', 1, (o.lander ?? 0.2) * 0.5);
  fill('tank', 2, 0.1);
  const shut = new Set<string>();
  const kg = (craft: string, r: string): number => yard.parts.filter((p) => yard.crafts[p.craft]!.craftId === craft).reduce((s, p) => s + (p.def.resources?.reduce((t, x, k) => t + (x.resource === r ? p.resources[k]! : 0), 0) ?? 0), 0);
  return { yard, shut, input: { assemblies: [yard], berths: [], shut: (g) => shut.has(`${g.craft}/${g.part}/${g.item}`) }, kg, all: (r) => ['tanker', 'lander', 'other'].reduce((s, c) => s + kg(c, r), 0) };
}
const ask = (o: Partial<FlowAsk> = {}): FlowAsk => ({ id: 1, from: 'tanker', to: 'lander', mix: null, kg: null, by: 'ann', ...o });
const started = (f: Flow | string): Flow => {
  if (typeof f === 'string') throw new Error(f);
  return f;
};

describe('fuel from ship to ship', () => {
  it('fills what the taker burns, at the rate of the narrowest port, every tank to the brim together', () => {
    const s = row();
    const flows: Flow[] = [];
    const f = started(startFlow(s.input, flows, ask({ kg: 20_000 }), 1200, name));
    expect(f.rate).toBe(400);
    expect(f.mix.map((m) => m.resource)).toEqual(['LOX', 'CH4']);
    const [lox, ch4] = [s.all('LOX'), s.all('CH4')];
    const before = s.kg('lander', 'LOX') + s.kg('lander', 'CH4');
    expect(flowEnds(s.input, flows)).toBe(1200 + 50 * 120);
    expect(settleFlows(s.input, flows, 1200 + 50 * 120).map((e) => e.why)).toEqual(['done']);
    expect(s.kg('lander', 'LOX') + s.kg('lander', 'CH4') - before).toBeCloseTo(20_000, 6);
    expect(s.all('LOX')).toBeCloseTo(lox, 6);
    expect(s.all('CH4')).toBeCloseTo(ch4, 6);
    // Both tanks of the lander are short of full by the same share of the room they had.
    const [lower, upper] = [1, 2].map((k) => s.yard.parts[k + 1]!);
    const left = (p: typeof lower, share: number): number => (p!.def.resources![0]!.capacity - p!.resources[0]!) / (p!.def.resources![0]!.capacity * (1 - share));
    expect(left(lower, 0.2)).toBeCloseTo(left(upper, 0.1), 9);
  });

  it('moves the same kilograms however often it is looked at, and none is lost or made', () => {
    const rnd = dice(7);
    for (let night = 0; night < 60; night++) {
      const o = { giver: rnd(), lander: rnd() * 0.9 };
      const second = rnd() < 0.5;
      const third = Math.round(rnd() * 20_000);
      const run = (cuts: number[]): { amounts: number[]; ends: string[]; kept: number[] } => {
        const s = row(o);
        const total = [s.all('LOX'), s.all('CH4'), s.all('Ablator')];
        const flows: Flow[] = [];
        const ends: FlowEnd[] = [];
        started(startFlow(s.input, flows, ask(), 0, name));
        const to = 30_000;
        const times = [...cuts, third, to].sort((a, b) => a - b);
        for (const t of times) {
          // Something happens at `third`, and at the end of a flow the others are led anew, as an island does it.
          for (let next = flowEnds(s.input, flows); next !== null && next <= t; next = flowEnds(s.input, flows)) {
            ends.push(...settleFlows(s.input, flows, next));
            routeFlows(s.input, flows);
          }
          ends.push(...settleFlows(s.input, flows, t));
          if (t === third && second && !flows.some((f) => f.id === 2)) {
            const f = startFlow(s.input, flows, ask({ id: 2, from: 'lander', to: 'other', kg: 3_000 }), t, name);
            expect(typeof f === 'string' ? f : f.rate).toSatisfy((x: unknown) => typeof x === 'string' || x === 200);
          }
        }
        const after = [s.all('LOX'), s.all('CH4'), s.all('Ablator')];
        return { amounts: s.yard.parts.flatMap((p) => p.resources), ends: ends.map((e) => `${e.flow.id} ${e.why} ${e.resource}`), kept: after.map((x, k) => x - total[k]!) };
      };
      const once = run([]);
      const often = run(Array.from({ length: 200 }, () => Math.floor(rnd() * 30_000)));
      for (const x of [...once.kept, ...often.kept]) expect(Math.abs(x)).toBeLessThan(1e-6);
      expect(often.ends).toEqual(once.ends);
      once.amounts.forEach((x, k) => expect(Math.abs(often.amounts[k]! - x)).toBeLessThan(1e-6));
      expect(Math.min(...once.amounts)).toBeGreaterThanOrEqual(0);
    }
  });

  it('shares a port between two pumps, and gives all of it to the one that is left', () => {
    const s = row();
    const flows: Flow[] = [];
    const first = started(startFlow(s.input, flows, ask(), 0, name));
    const second = started(startFlow(s.input, flows, ask({ id: 2, to: 'other', kg: 1_000 }), 0, name));
    expect([first.rate, second.rate]).toEqual([200, 200]);
    const end = flowEnds(s.input, flows)!;
    expect(settleFlows(s.input, flows, end).map((e) => e.flow.id)).toEqual([2]);
    expect(routeFlows(s.input, flows)).toEqual([]);
    expect(first.rate).toBe(400);
  });

  it('says which tank ran dry, and stops when a valve shuts, a link opens or an engine lights', () => {
    const s = row({ giver: 0.1 });
    s.yard.parts[0]!.resources[1] = 100;
    const flows: Flow[] = [];
    started(startFlow(s.input, flows, ask(), 0, name));
    expect(settleFlows(s.input, flows, 100_000)).toMatchObject([{ why: 'empty', resource: 'CH4' }]);
    expect(s.kg('tanker', 'CH4')).toBe(0);
    for (const stop of ['valve', 'link', 'engine'] as const) {
      const t = row();
      const pumps: Flow[] = [];
      started(startFlow(t.input, pumps, ask(), 0, name));
      const had = t.kg('lander', 'LOX');
      expect(settleFlows(t.input, pumps, 1200)).toEqual([]);
      const came = t.kg('lander', 'LOX') - had;
      expect(came).toBeCloseTo((4000 * 18) / 23, 6);
      if (stop === 'valve') t.shut.add('lander/port/dockingPort');
      else if (stop === 'link') t.yard.links.shift();
      else for (const m of t.yard.parts[4]!.modules) if (m.type === 'engine') m.thrust = 1000;
      const ends = [...settleFlows(t.input, pumps, 1200), ...routeFlows(t.input, pumps)];
      expect(ends.map((e) => e.why)).toEqual([stop === 'engine' ? 'burn' : 'parted']);
      expect(settleFlows(t.input, pumps, 9000)).toEqual([]);
      expect(t.kg('lander', 'LOX') - had).toBe(came);
    }
  });

  it('tells the pilot why it does not start', () => {
    const s = row();
    const why = (o: Partial<FlowAsk>): string => {
      const flows: Flow[] = [];
      const f = startFlow(s.input, flows, ask(o), 0, name);
      expect(flows).toEqual([]);
      return f as string;
    };
    expect(why({ mix: [{ resource: 'Ablator', share: 1 }] })).toBe('Pelican has no Ablator left');
    s.shut.add('tanker/port/dockingPort');
    expect(why({})).toBe('No pipe leads from Pelican to Egret');
    s.shut.clear();
    s.yard.parts[0]!.resources[0] = 0;
    expect(why({})).toBe('Pelican has no oxygen left');
    s.yard.parts[0]!.resources[0] = 10;
    for (const p of s.yard.parts) if (p.craft === 1) p.resources = p.def.resources?.map((r) => r.capacity) ?? [];
    expect(why({})).toBe('Egret is full of oxygen');
    expect(why({ from: 'gone' })).toBe('That ship is not docked here any more');
    expect(why({ to: 'gone', kg: 10, mix: [{ resource: 'LOX', share: 1 }] })).toBe('That ship is not docked here any more');
    for (const kg of [0, -5, NaN, Infinity]) expect(why({ kg })).toBe('Say how much');
  });

  it('never brings the giver anything, nor more than the port lets through, whatever mix is asked for', () => {
    const lox = (share: number): FlowAsk['mix'] => [{ resource: 'LOX', share }];
    const wrong = [[], lox(-1), lox(20), lox(0.5), lox(NaN), lox(Infinity), [...lox(2)!, { resource: 'CH4', share: -1 }], [...lox(1)!, { resource: 'CH4', share: 0 }], [...lox(0.5)!, ...lox(0.5)!]];
    for (const mix of wrong) {
      const s = row({ giver: 0.5 });
      const had = s.yard.parts.map((p) => [...p.resources]);
      const flows: Flow[] = [];
      expect(startFlow(s.input, flows, ask({ mix }), 0, name)).toBe('Say what to pump, in shares of one whole');
      settleFlows(s.input, flows, 1200);
      expect(s.yard.parts.map((p) => p.resources)).toEqual(had);
    }
    // What a message rounds is still a whole.
    const s = row({ giver: 0.5 });
    const flows: Flow[] = [];
    const before = s.kg('lander', 'LOX') + s.kg('lander', 'CH4');
    const f = started(startFlow(s.input, flows, ask({ mix: [{ resource: 'LOX', share: 0.7827 }, { resource: 'CH4', share: 0.2174 }] }), 0, name));
    settleFlows(s.input, flows, 1200);
    expect(s.kg('lander', 'LOX') + s.kg('lander', 'CH4') - before).toBeCloseTo(10 * f.rate, 6);
  });

  it('fills and drains only the tanks a pipe leads to', () => {
    const wall = partDef('wall', { crossfeed: false });
    const build = (): { yard: Yard; input: ReachInput } => {
      const yard = new Yard();
      for (const [craft, side] of [['tanker', 1], ['lander', -1]] as const) {
        yard.craft(craft, craft === 'tanker' ? 'Pelican' : 'Egret');
        const upper = yard.part('upper', tank('u', 10_000, 3_000));
        const w = yard.part('wall', wall, upper, { x: 0, y: -1, z: 0 });
        yard.part('lower', tank('l', 10_000, 3_000), w, { x: 0, y: -5, z: 0 });
        yard.part('port', portDef('ring'), upper, { x: 2 * side, y: 2, z: 0 }, facing(side, 0));
      }
      yard.link(3, 7);
      return { yard, input: { assemblies: [yard], berths: [], shut: () => false } };
    };
    const lox = [{ resource: 'LOX', share: 1 }];
    const run = (tanks: [upper: number, lower: number, upper2: number, lower2: number]): { said: string; kg: number[] } => {
      const { yard, input } = build();
      const parts = [0, 2, 4, 6].map((i) => yard.parts[i]!);
      parts.forEach((p, k) => (p.resources = [tanks[k]!, 0, 0]));
      const flows: Flow[] = [];
      const f = startFlow(input, flows, ask({ mix: lox }), 0, name);
      const ends = settleFlows(input, flows, 100_000);
      return { said: typeof f === 'string' ? f : ends.map((e) => e.why).join(), kg: parts.map((p) => p.resources[0]!) };
    };
    expect(run([4_000, 9_000, 0, 0])).toEqual({ said: 'empty', kg: [0, 9_000, 4_000, 0] });
    expect(run([9_000, 9_000, 4_000, 0])).toEqual({ said: 'full', kg: [3_000, 9_000, 10_000, 0] });
    expect(run([0, 9_000, 0, 0]).said).toBe('No pipe leads to the oxygen Pelican has left');
    expect(run([9_000, 0, 10_000, 0]).said).toBe('No pipe leads to the room Egret has for oxygen');
  });

  it('pumps no more than was set aside when the giver is a town', () => {
    const s = row();
    const flows: Flow[] = [];
    const hut = new Yard();
    hut.craft('town', 'Moon Base');
    hut.part('tank', tank('store', 22_000, 8_000));
    hut.part('port', portDef('ring'), 0, { x: 2, y: 2, z: 0 }, facing(1, 0));
    s.yard.links.shift();
    const input: ReachInput = { ...s.input, assemblies: [s.yard, hut], berths: [{ own: { craft: 'lander', part: 'port' }, host: { craft: 'town', part: 'port' }, roll: 0, gap: 1.5 }] };
    const had = s.kg('lander', 'LOX') + s.kg('lander', 'CH4');
    const f = started(startFlow(input, flows, ask({ from: 'town', kg: 5_000, mix: [{ resource: 'LOX', share: 0.75 }, { resource: 'CH4', share: 0.25 }] }), 0, name));
    settleFlows(input, flows, 600);
    expect(f.left).toBeCloseTo(3_000, 9);
    expect(settleFlows(input, flows, 6_000).map((e) => e.why)).toEqual(['done']);
    expect(s.kg('lander', 'LOX') + s.kg('lander', 'CH4') - had).toBeCloseTo(5_000, 6);
    expect(hut.parts[0]!.resources[0]).toBe(22_000);
  });
});

describe('the ships of today', () => {
  let defs: DefLibrary;
  beforeAll(async () => {
    defs = await loadLibrary();
  });

  /** The ship as it flies when its launcher has gone: cut at the first joint towards the pad that leaves it an engine. */
  function inOrbit(id: string, craftId: string): Vessel {
    const v = assembleVessel(defs, id, { craft: { craftId } });
    const chain = (i: number): number[] => (i < 0 ? [] : [...chain(v.parts[i]!.parent), i]);
    const has = (i: number, type: string): boolean => v.parts[i]!.def.modules.some((m) => m.type === type);
    const clamp = v.parts.findIndex((_, i) => has(i, 'launchClamp'));
    const without = (cut: number): number[] => v.parts.map((_, i) => i).filter((i) => !chain(i).includes(cut));
    const cut = chain(clamp).find((i) => has(i, 'decoupler') && without(i).some((k) => v.parts[k]!.def.modules.some((m) => m.type === 'engine' && !m.fixedBurn)));
    if (cut === undefined) return v;
    const kept = without(cut);
    v.parts = kept.map((i) => v.parts[i]!);
    for (const p of v.parts) p.parent = kept.indexOf(p.parent);
    return v;
  }

  it('can be refuelled at their ports, whichever of them dock', () => {
    const portsOf = (v: Vessel): number[] => v.parts.flatMap((p, i) => (p.def.modules.some((m) => m.type === 'dockingPort') ? [i] : []));
    let filled = 0;
    const shipIds = Object.keys(defs.vehicles).filter((id) => {
      const ship = inOrbit(id, 'one');
      return portsOf(ship).length > 0 && ship.parts.some((p) => p.resources.length > 0);
    });
    for (const giver of shipIds) {
      for (const taker of shipIds) {
        const base = inOrbit(giver, 'one');
        const other = inOrbit(taker, 'two');
        const type = (v: Vessel, i: number): string => v.parts[i]!.def.modules.flatMap((m) => (m.type === 'dockingPort' ? [m.portType] : []))[0]!;
        const pa = portsOf(base).find((a) => portsOf(other).some((b) => type(base, a) === type(other, b)));
        if (pa === undefined) continue;
        dockMerge(base, other, pa, portsOf(other).find((b) => type(base, pa) === type(other, b))!, 0);
        const links: AssemblyLink[] = base.links.map((l) => ({ ...l, join: 'mated', gap: 0 }));
        const v: Assembly = { parts: base.parts, crafts: base.crafts, links };
        for (const p of v.parts) if (p.craft === base.crafts.findIndex((c) => c.craftId === 'two')) p.def.resources?.forEach((r, k) => (p.resources[k] = r.capacity * 0.5));
        const mass = (): number => v.parts.reduce((s, p) => s + p.resources.reduce((a, b) => a + b, 0), 0);
        const before = mass();
        const flows: Flow[] = [];
        const input: ReachInput = { assemblies: [v], berths: [], shut: () => false };
        const f = startFlow(input, flows, { id: 1, from: 'one', to: 'two', mix: null, kg: 100, by: 'ann' }, 0, name);
        expect(typeof f === 'string' ? `${giver} to ${taker}: ${f}` : 'runs').toMatch(/^runs$|has no |has nothing|do not pass (oxygen and )?LH2/);
        if (typeof f === 'string') continue;
        expect(settleFlows(input, flows, flowEnds(input, flows)!)).toHaveLength(1);
        expect(Math.abs(mass() - before)).toBeLessThan(1e-6);
        filled++;
      }
    }
    expect(filled).toBeGreaterThan(5);
  });
});
