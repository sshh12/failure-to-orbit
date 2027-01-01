/**
 * Two pilots who want to meet: what the pilot list says and offers, invitations and their answers, targets, the warning
 * before the first warp away from somebody, the phrases, the feed, and the names over the ships.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createFriends, WARP_WARNING_KEY, type Friends } from '@/app/friends';
import { joinLink, joinOf } from '@/app/joinLink';
import { createNameplates, type PlatesInput } from '@/app/nameplates';
import { MutableStore } from '@/client/net';
import type { AxisAction, ButtonAction, CommandResult, PlayerCommands } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type FeedEvent, type LinkState, type Prompt, type RosterEntry, type TargetRef, type UniverseRules } from '@/core/contracts/net';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { DEFAULT_BINDINGS, type FlightInputFrame } from '@/input';
import { CONDITIONS } from '@/input/hands';
import { glassOf, joinScheme } from '@/input/schemes';
import { createSession } from '@/session';
import { phoneBoxes } from '@/ui/hud/layouts/boxes';
import { placeGlass } from '@/ui/touch/place';
import { fleetTerrain } from '../fleet/flights';

let defs: DefLibrary;
let base: SimSnapshot;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
  const session = createSession(defs, 'transfer-leo-200', { terrain: fleetTerrain(defs) });
  await session.ready;
  base = session.snapshot();
});

const MINUTES = 60 * TICKS_PER_SECOND;
const NO_AXES: Record<AxisAction, number> = { pitch: 0, yaw: 0, roll: 0, translateX: 0, translateY: 0, translateZ: 0, throttleRate: 0, cameraYaw: 0, cameraPitch: 0, cameraZoom: 0 };
const own = (s: SimSnapshot): VesselSnapshot => s.vessels.find((v) => v.id === s.activeVesselId)!;

/** Another pilot's ship, `offset` m from the player's and moving at `drift` m/s against it. */
function ship(callsign: string, offset: Vec3, drift: Vec3 = v3.zero(), piloted = true): VesselSnapshot {
  const me = own(base);
  const id = `ship-${callsign}`;
  return {
    ...me,
    id,
    name: 'Curlew 7',
    helm: { ...me.helm, accountId: piloted ? `acc-${callsign}` : null, callsign: piloted ? callsign : null },
    crafts: me.crafts.map((c) => ({ ...c, id, ownerId: `acc-${callsign}`, ownerCallsign: callsign })),
    rRoot: v3.add(me.rRoot, offset),
    vRoot: v3.add(me.vRoot, drift),
  };
}

const pilotOnline = (callsign: string, change: Partial<RosterEntry> = {}): RosterEntry => ({ accountId: `acc-${callsign}`, callsign, place: 'orbit', vesselId: `ship-${callsign}`, shipName: 'Curlew 7', vehicleId: own(base).vehicleId, bodyId: own(base).bodyId, siteId: null, clockId: 'live', timeOffset: 0, aboard: false, ...change });

/** The page's frame loop as far as the friends are in it, with a server that answers when it is told to. */
class Page {
  readonly notes: string[] = [];
  readonly calls: unknown[][] = [];
  readonly said: [string, string | null][] = [];
  readonly kept: Record<string, string> = {};
  readonly roster = new MutableStore<readonly RosterEntry[]>([]);
  readonly prompts = new MutableStore<readonly Prompt[]>([]);
  readonly feed = new MutableStore<readonly FeedEvent[]>([]);
  readonly link = new MutableStore({ state: 'online' } as LinkState);
  readonly friends: Friends;
  ships: VesselSnapshot[] = [];
  /** The next passes of the target: after how long, how near. */
  passes: [number, number][] = [[600, 1200]];
  target: TargetRef | null = null;
  shared = true;
  ahead = 0;
  warp = 1;
  now = 100;
  /** A crew that asks the player in. */
  crew: { crew: string; text: string } | null = null;
  private events: SimSnapshot['events'] = [];
  private cmdId = 0;

  constructor() {
    const sent = (...call: unknown[]): CommandResult => (this.calls.push(call), { ok: true, pending: true, cmdId: ++this.cmdId });
    const commands = {
      setTarget: (ref: TargetRef | null) => ((this.target = ref), { ok: true }),
      jump: (to: unknown) => sent('jump', to),
      invite: (id: string) => sent('invite', id),
      home: () => sent('home'),
      replyProposal: (id: string, accept: boolean) => sent('reply', id, accept),
    } as unknown as PlayerCommands;
    this.friends = createFriends({
      defs,
      net: { stores: { link: this.link, roster: this.roster, prompts: this.prompts, feed: this.feed, rules: new MutableStore({ time: { inviteTime: 60 } } as UniverseRules) }, universe: { quick: (phrase, to) => void this.said.push([phrase, to]) } },
      crews: ((p: Page) => ({
        open: () => undefined,
        get invitation() {
          return p.crew;
        },
        answer: (crew: string, yes: boolean) => (p.calls.push(['crew', crew, yes]), Promise.resolve(yes ? 'The Diggers is full' : null)),
      }))(this),
      shared: () => this.shared,
      me: () => 'BOB',
      commands: () => commands,
      bindings: DEFAULT_BINDINGS,
      storage: { getItem: (k) => this.kept[k] ?? null, setItem: (k, v) => void (this.kept[k] = v) },
      notify: (m) => this.notes.push(m),
      inviteLink: (c) => `https://game.example/?join=${c}`,
      copy: () => Promise.resolve(),
    });
    this.frame();
  }

  snapshot(): SimSnapshot {
    const ref = this.target;
    const at = ref && ref.kind === 'vessel' ? this.ships.find((v) => v.id === ref.id) : undefined;
    const target = at ? { ref: ref!, name: at.name, presence: 'solid' as const, timeOffset: 0, range: v3.len(v3.sub(at.rRoot, own(base).rRoot)), rangeRate: -2, relVelocity: null, relSpeed: 2.5, relativeInclination: 0.01, closestApproaches: this.passes.map(([after, distance]) => ({ ut: base.ut + after, distance, relSpeed: 3 })), lvlh: null, offer: null } : null;
    const s: SimSnapshot = {
      ...base,
      vessels: [...base.vessels, ...this.ships],
      warp: { ...base.warp, factor: this.warp },
      time: { ...base.time, clockId: this.ahead === 0 ? 'live' : 'own', relation: this.ahead === 0 ? 'live' : 'ahead', offset: this.ahead },
      readouts: { ...base.readouts, target },
      events: this.events,
    };
    this.events = [];
    return s;
  }

  /** One frame; returns the actions that go on to the flight's controls. */
  frame(...press: ButtonAction[]): ButtonAction[] {
    this.now += 0.5;
    const pointer = { x: 0, y: 0, dx: 0, dy: 0, wheel: 0, buttons: 0, pressed: false, released: false, doubleClick: false, overUi: false } as unknown as FlightInputFrame['pointer'];
    const f = this.friends.input({ axes: NO_AXES, pressed: new Set(press), pointer, ui: new Set() } as unknown as FlightInputFrame, this.snapshot(), this.now);
    this.friends.update(this.snapshot(), this.now, true);
    return [...f.pressed];
  }

  answered(ok: boolean, reason?: string): void {
    this.events = [{ type: 'commandResult', ut: base.ut, vesselId: own(base).id, cmdId: this.cmdId, ok, appliedTick: 0, ...(reason ? { reason } : {}) }];
    this.friends.update(this.snapshot(), (this.now += 0.5), true);
  }

  row(callsign: string) {
    return this.friends.view.list?.rows.find((r) => r.callsign === callsign);
  }

  lines(): string[] {
    return this.friends.view.feed.map((l) => (l.who ? `${l.who}: ${l.text}` : l.text));
  }
}

const line = (id: string, kind: FeedEvent['kind'], text: string, callsigns: string[]): FeedEvent => ({ id, wallMs: 0, tick: 0, kind, text, vesselIds: [], callsigns, provisional: false });

describe('the pilot list', () => {
  it('says who is online, what they fly, where, and when in plain words, and offers the one action that brings the two together', () => {
    const p = new Page();
    p.roster.set([
      pilotOnline('MIRA', { clockId: 'c1', timeOffset: 12 * MINUTES }),
      pilotOnline('TOMAS', { clockId: 'c2', timeOffset: -33 * MINUTES }),
      pilotOnline('IVO', { place: 'atmosphere' }),
      pilotOnline('ANA', { place: 'menu', vesselId: null, shipName: null, vehicleId: null, bodyId: null, clockId: null }),
    ]);
    p.frame('toggleRoster');
    const body = defs.bodies[own(base).bodyId]!.name;
    expect(p.row('MIRA')).toMatchObject({ when: '12 min ahead', meet: 'join', what: `Curlew 7 · in orbit around ${body}` });
    expect(p.row('TOMAS')).toMatchObject({ when: '33 min behind', meet: 'invite' });
    expect(p.row('IVO')).toMatchObject({ when: 'now', meet: null, what: `Curlew 7 · in the atmosphere of ${body}`, flies: true });
    expect(p.row('ANA')).toMatchObject({ when: '', meet: null, flies: false, what: 'In the menu' });
    // Who shares the player's time comes first; who is in the menu last.
    expect(p.friends.view.list!.rows.map((r) => r.callsign)).toEqual(['IVO', 'MIRA', 'TOMAS', 'ANA']);
    p.frame('toggleRoster');
    expect(p.friends.view.list).toBeNull();
  });

  it('JOIN jumps to their time; a refusal is told in the words of the server', () => {
    const p = new Page();
    p.roster.set([pilotOnline('MIRA', { clockId: 'c1', timeOffset: 12 * MINUTES })]);
    p.frame();
    p.friends.meet('acc-MIRA');
    expect(p.calls).toEqual([['jump', { clockId: 'c1' }]]);
    p.answered(false, 'Cut the engines first');
    expect(p.notes).toEqual(['Cut the engines first']);
    p.friends.meet('acc-MIRA');
    p.answered(true);
    expect(p.notes.at(-1)).toBe("You are at MIRA's time now");
  });

  it('INVITE is asked once and says when they arrived; their ship is then the target', () => {
    const p = new Page();
    p.roster.set([pilotOnline('MIRA', { timeOffset: -5 * MINUTES })]);
    p.ahead = 5 * MINUTES;
    p.frame('toggleRoster');
    p.friends.meet('acc-MIRA');
    p.answered(true);
    expect(p.row('MIRA')).toMatchObject({ invited: true });
    p.friends.meet('acc-MIRA');
    expect(p.calls).toEqual([['invite', 'acc-MIRA']]);
    p.roster.set([pilotOnline('MIRA', { clockId: 'own' })]);
    p.ships = [ship('MIRA', { x: 4000, y: 0, z: 0 })];
    p.frame();
    p.frame();
    expect(p.notes.at(-1)).toContain('MIRA joined you');
    expect(p.target).toEqual({ kind: 'vessel', id: 'ship-MIRA' });
    expect(p.row('MIRA')).toMatchObject({ when: 'now', meet: null, targeted: true });
  });

  it('in Practice the keys say that nobody else is here', () => {
    const p = new Page();
    p.shared = false;
    p.frame('toggleRoster');
    expect(p.notes).toEqual([expect.stringContaining('Practice is offline')]);
    expect(p.friends.view).toMatchObject({ list: null, online: null, time: null });
  });

  it('copies the link a friend joins with, and the page of that friend reads the callsign from it', async () => {
    const p = new Page();
    p.frame('toggleRoster');
    p.friends.copyLink();
    await Promise.resolve();
    p.frame();
    expect(p.friends.view.list!.link).toBe('https://game.example/?join=BOB');
    const link = joinLink({ origin: 'https://game.example', pathname: '/' }, 'MIRA-7');
    expect(joinOf(new URL(link).searchParams)).toBe('MIRA-7');
    expect(joinOf(new URLSearchParams('join=<script>'))).toBeNull();
  });
});

describe('time', () => {
  it('the chip says LIVE, or how far ahead of live the player is', () => {
    const p = new Page();
    expect(p.friends.view.time).toEqual({ live: true, label: 'LIVE', home: false });
    p.ahead = 14 * MINUTES;
    p.frame();
    expect(p.friends.view.time).toEqual({ live: false, label: '14 min ahead of live', home: true });
  });

  it('nothing is called live while the connection is lost', () => {
    const p = new Page();
    p.link.set({ state: 'reconnecting' } as LinkState);
    p.frame();
    expect(p.friends.view.time).toEqual({ live: false, label: 'No connection', home: false });
    p.link.set({ state: 'online' } as LinkState);
    p.frame();
    expect(p.friends.view.time).toEqual({ live: true, label: 'LIVE', home: false });
  });

  it('the first warp away from pilots who fly at the same time is held back once, with who is left behind, however far off they are', () => {
    const p = new Page();
    p.roster.set([pilotOnline('IVO'), pilotOnline('MIRA'), pilotOnline('ANA', { vesselId: null, clockId: null }), pilotOnline('TOMAS', { clockId: 'c2', timeOffset: 5 * MINUTES })]);
    p.ships = [ship('MIRA', { x: 4000, y: 0, z: 0 })];
    expect(p.frame('warpUp')).toEqual([]);
    expect(p.notes).toEqual([expect.stringMatching(/^Warping takes you ahead of MIRA and IVO\. They can join you later, and you can come back once you are landed or in a stable orbit\./)]);
    expect(p.frame('warpUp')).toEqual(['warpUp']);
    expect(p.kept[WARP_WARNING_KEY]).toBe('seen');
  });

  it('a pilot alone warps at once', () => {
    const p = new Page();
    p.roster.set([pilotOnline('ANA', { vesselId: null, clockId: null })]);
    p.ships = [ship('MIRA', { x: 4000, y: 0, z: 0 }, v3.zero(), false)];
    expect(p.frame('warpUp')).toEqual(['warpUp']);
    expect(p.notes).toEqual([]);
  });

  it('a warp that ends ahead of the others says so once, with the way to meet again', () => {
    const p = new Page();
    p.roster.set([pilotOnline('MIRA', { timeOffset: -3 * MINUTES })]);
    p.ahead = 3 * MINUTES;
    p.warp = 5;
    p.frame();
    expect(p.notes).toEqual([]);
    p.warp = 1;
    p.frame();
    p.frame();
    expect(p.notes).toEqual([expect.stringMatching(/^You are 3 min ahead of the live clock\. .*invite them to your time/)]);
    // Whoever is in a friend's time is not alone in it.
    const q = new Page();
    q.roster.set([pilotOnline('MIRA', { clockId: 'own' })]);
    q.ahead = 3 * MINUTES;
    q.frame();
    expect(q.notes).toEqual([]);
  });
});

describe('the way back to the live clock', () => {
  it('is offered ahead of it only; a refusal is told in the words of the server, and the arrival when the ship is there', () => {
    const p = new Page();
    p.frame();
    expect(p.friends.view.time).toMatchObject({ live: true, home: false });
    p.ahead = 3 * MINUTES;
    p.frame();
    expect(p.friends.view.time).toMatchObject({ home: true });
    p.friends.goHome();
    // (A second press while the first is on its way asks nothing more.)
    p.friends.goHome();
    expect(p.calls).toEqual([['home']]);
    p.answered(false, 'Only from a stable orbit or from the ground');
    expect(p.notes).toEqual(['Only from a stable orbit or from the ground']);
    p.frame();
    expect(p.friends.homing).toBeNull();
    p.friends.goHome();
    p.frame();
    expect(p.friends.homing).toBe('asked');
    // The server's yes is not the arrival: with others aboard it only means that they are asked.
    p.answered(true);
    expect(p.notes).toHaveLength(1);
    p.ahead = 0;
    p.frame();
    expect(p.friends.homing).toBe('arrived');
    expect(p.friends.view.time).toMatchObject({ live: true, home: false });
    p.frame();
    expect(p.friends.homing).toBeNull();
    expect(p.notes.slice(1)).toEqual(['You are on the live clock again']);
  });
});

describe('an invitation', () => {
  it('Y takes it, and a refusal leaves it on the screen with the reason', () => {
    const p = new Page();
    p.prompts.set([{ id: 'q1', kind: 'invite', fromCallsign: 'MIRA', text: 'MIRA invites you to their time, 20 min ahead', expiresUpMs: null, onExpire: 'decline' }]);
    p.frame();
    expect(p.friends.view.prompt).toEqual({ id: 'q1', text: 'MIRA invites you to their time, 20 min ahead', yes: 'Join them' });
    p.frame('acceptPrompt');
    expect(p.calls).toEqual([['reply', 'q1', true]]);
    p.answered(false, 'Leave the atmosphere first');
    expect(p.notes).toEqual(['Leave the atmosphere first']);
    expect(p.friends.view.prompt).not.toBeNull();
  });

  it('into a crew waits behind what cannot wait, and is answered in the same place', async () => {
    const p = new Page();
    p.crew = { crew: 'crew-1', text: 'ANA asks you into the crew The Diggers' };
    p.prompts.set([{ id: 'q1', kind: 'invite', fromCallsign: 'MIRA', text: 'MIRA invites you to their time', expiresUpMs: null, onExpire: 'decline' }]);
    p.frame();
    expect(p.friends.view.prompt).toMatchObject({ text: 'MIRA invites you to their time' });
    p.prompts.set([]);
    p.frame();
    expect(p.friends.view.prompt).toMatchObject({ text: 'ANA asks you into the crew The Diggers', yes: 'Join' });
    p.frame('acceptPrompt');
    expect(p.calls).toEqual([['crew', 'crew-1', true]]);
    await Promise.resolve();
    expect(p.notes).toEqual(['The Diggers is full']);
    p.friends.answer(p.friends.view.prompt!.id, false);
    expect(p.calls[1]).toEqual(['crew', 'crew-1', false]);
  });

  it('Y without one says so', () => {
    const p = new Page();
    p.frame('acceptPrompt');
    expect(p.notes).toEqual(['Nobody has invited you']);
  });
});

describe('targets', () => {
  it('the key goes through the ships in view, pilots first, and then lets go', () => {
    const p = new Page();
    p.ships = [ship('ANA', { x: 300, y: 0, z: 0 }, v3.zero(), false), ship('MIRA', { x: 9000, y: 0, z: 0 }), ship('IVO', { x: 2000, y: 0, z: 0 })];
    const seen: (string | null)[] = [];
    for (let i = 0; i < 4; i++) {
      p.frame('cycleTarget');
      seen.push(p.target && p.target.kind === 'vessel' ? p.target.id : null);
    }
    expect(seen).toEqual(['ship-IVO', 'ship-MIRA', 'ship-ANA', null]);
    expect(p.notes[2]).toBe("Target: ANA's Curlew 7");
  });

  it('shows distance, closing speed and the next closest approach', () => {
    const p = new Page();
    p.ships = [ship('MIRA', { x: 12_400, y: 0, z: 0 })];
    p.frame('cycleTarget');
    p.frame();
    const said = Object.fromEntries(p.friends.view.target!.rows.map((r) => [r.label, r.value.replaceAll('\u202f', ' ')]));
    expect(p.friends.view.target!.name).toBe('MIRA');
    expect(said['Distance']).toMatch(/^12\.4/);
    expect(said['Closing']).toBe('2.0 m/s');
    expect(said['Closest']).toBe('1 200 m in 10:00');
  });

  it('names the next pass beside the closest one when a later pass is nearer', () => {
    const p = new Page();
    p.ships = [ship('MIRA', { x: 12_400, y: 0, z: 0 })];
    p.passes = [[600, 2400], [6000, 1200], [11_400, 3100]];
    p.frame('cycleTarget');
    p.frame();
    const said = p.friends.view.target!.rows.map((r) => [r.label, r.value.replaceAll('\u202f', ' ')]);
    expect(said).toContainEqual(['Next pass', '2 400 m in 10:00']);
    expect(said).toContainEqual(['Closest', '1 200 m in 1:40:00']);
  });

  it('a pilot at another time becomes the target when their ship comes into view, unless another one is chosen meanwhile', () => {
    const p = new Page();
    p.roster.set([pilotOnline('MIRA', { clockId: 'c1', timeOffset: 12 * MINUTES })]);
    p.frame();
    p.friends.aimAt('acc-MIRA');
    expect(p.target).toBeNull();
    expect(p.notes).toEqual(['MIRA is 12 min ahead of you. Join them and their ship is your target']);
    p.ships = [ship('MIRA', { x: 4000, y: 0, z: 0 }), ship('IVO', { x: 2000, y: 0, z: 0 })];
    p.frame();
    expect(p.target).toEqual({ kind: 'vessel', id: 'ship-MIRA' });
    p.target = { kind: 'vessel', id: 'ship-IVO' };
    p.frame();
    p.target = null;
    p.frame();
    expect(p.target).toBeNull();
  });
});

describe('what pilots say', () => {
  it('Enter opens the phrases, a number says one, Tab chooses to whom; the flight does not see the keys', () => {
    const p = new Page();
    p.roster.set([pilotOnline('MIRA')]);
    p.frame('openQuickComms');
    expect(p.friends.view.phrases).toMatchObject({ to: 'everybody', items: expect.arrayContaining([{ key: '1', text: 'Hello!' }]) });
    expect(p.frame('toggleNavballMode')).toEqual([]);
    expect(p.friends.view.phrases!.to).toBe('MIRA');
    // (The keys 1 to 8 are the holds' while the phrases are closed.)
    expect(p.frame('sas:stability')).toEqual([]);
    expect(p.said).toEqual([['hello', 'acc-MIRA']]);
    expect(p.friends.view.phrases).toBeNull();
    expect(p.frame('sas:stability')).toEqual(['sas:stability']);
  });

  it('9 turns the page and comes round again', () => {
    const p = new Page();
    p.roster.set([pilotOnline('MIRA')]);
    p.frame('openQuickComms');
    const first = p.friends.view.phrases!.items;
    p.frame('mfdCycle:0');
    expect(p.friends.view.phrases!.items).not.toEqual(first);
    p.frame('mfdCycle:0');
    expect(p.friends.view.phrases!.items).toEqual(first);
  });

  it('the feed names who speaks, leaves out what the player did, and keeps the last four lines for a while', () => {
    const p = new Page();
    p.feed.set([line('0', 'online', 'IVO is online', ['IVO'])]);
    const q = new Page();
    q.feed.set([line('1', 'launch', 'BOB launched Curlew 7', ['BOB']), line('2', 'quick', 'Hello!', ['BOB']), line('3', 'quick', 'On my way.', ['MIRA']), line('4', 'launch', 'MIRA launched Curlew 7', ['MIRA'])]);
    q.frame();
    expect(q.lines()).toEqual(['You: Hello!', 'MIRA: On my way.', 'MIRA launched Curlew 7']);
    q.feed.set([...q.feed.get(), ...['5', '6', '7'].map((id) => line(id, 'orbit', `${id} reached orbit`, [id]))]);
    q.frame();
    expect(q.lines()).toHaveLength(4);
    q.now += 20;
    q.frame();
    expect(q.lines()).toEqual([]);
  });
});

describe('nameplates', () => {
  const W = 1600;
  const H = 900;
  /** The camera 60 m behind the player's ship, away from the body, looking along `look`. */
  function input(ships: VesselSnapshot[], look: Vec3, change: Partial<PlatesInput> & { target?: string } = {}): PlatesInput {
    const me = own(base);
    const back = v3.normalize(look);
    const right = v3.normalize(v3.anyOrthogonal(back));
    const up = v3.cross(right, back);
    const z = v3.neg(back);
    const q = quat.fromBasis(right, up, z);
    const camera = { positionRoot: v3.addScaled(me.rRoot, back, -60), qViewToRoot: q, fovY: 0.9, kind: 'external' } as PlatesInput['camera'];
    const { target, ...rest } = change;
    const s = { ...base, vessels: [...base.vessels, ...ships], readouts: { ...base.readouts, target: target ? ({ ref: { kind: 'vessel', id: target } } as SimSnapshot['readouts']['target']) : null } };
    return { snapshot: s, camera, width: W, height: H, obstacles: [], free: { x0: 260, y0: 100, x1: 1340, y1: 660 }, now: 0, ...rest };
  }
  const out = (): Vec3 => v3.normalize(v3.sub(own(base).rRoot, base.bodies.find((b) => b.id === own(base).bodyId)!.rRoot));
  const along = (): Vec3 => v3.normalize(v3.anyOrthogonal(out()));
  const place = (i: PlatesInput) => createNameplates({ defs }).place(i)!;
  const touch = (a: { x: number; y: number }, b: { x: number; y: number }): boolean => Math.abs(a.x - b.x) < 60 && Math.abs(a.y - b.y) < 30;

  it('names the pilot, the distance and the closing speed over their ship', () => {
    const d = along();
    const { plates, arrow } = place(input([ship('MIRA', v3.scale(d, 12_400), v3.scale(d, -35))], d));
    expect(arrow).toBeNull();
    expect(plates).toHaveLength(1);
    expect(plates[0]).toMatchObject({ name: 'MIRA', tone: 'pilot', mark: true });
    expect(plates[0]!.detail.replaceAll('\u202f', ' ')).toBe('12.40 km · closing 35.0 m/s');
    expect(plates[0]!.y).toBeLessThan(plates[0]!.at.y);
  });

  it('two ships side by side do not write over each other, and none writes over a panel', () => {
    const d = along();
    const side = v3.cross(d, out());
    const ships = [ship('MIRA', v3.scale(d, 9000)), ship('IVO', v3.addScaled(v3.scale(d, 9000), side, 30))];
    const { plates } = place(input(ships, d));
    expect(plates).toHaveLength(2);
    expect(touch(plates[0]!, plates[1]!)).toBe(false);
    const panel = { x: 500, y: 100, width: 600, height: 600 };
    expect(place(input(ships, d, { obstacles: [panel] })).plates).toEqual([]);
  });

  it.each([[375, 559, 1, true], [375, 559, 1.18, false], [667, 331, 1, false], [734, 343, 1.18, true], [812, 331, 1, false], [320, 568, 2, true]])('on a phone of %i x %i, text %d, card %s: no name lies over a control, and the target is still pointed at', (width, height, text, shown) => {
    const inset = width > 800 ? 47 : 0;
    const screen = { width, height, left: inset, right: inset, top: 0, bottom: 0 };
    const phone = phoneBoxes(screen, text);
    const { strip, dial, card, arrow: free, glass: all, unit } = phone;
    const scheme = joinScheme(defs.schemes!['rocket']!, defs.schemes!['common']!);
    const d = along();
    const side = v3.cross(d, out());
    for (const mode of scheme.modes) {
      const glass = placeGlass(glassOf(mode, new Set(CONDITIONS)).map((c) => (c.act === 'abort' && height > width ? { ...c, at: 'head' as const } : c)), screen);
      const controls = [...[strip, dial, ...(shown ? [card] : [])].map((b) => ({ x: b.x, y: b.y, width: b.w, height: b.h })), ...glass.map((p) => ({ x: p.x - p.w / 2, y: p.y - p.h / 2, width: p.w, height: p.h }))];
      for (let x = -0.5; x < 0.55; x += 0.1)
        for (let y = -0.5; y < 0.55; y += 0.1) {
          const mira = ship('MIRA', v3.scale(v3.normalize(v3.addScaled(v3.addScaled(d, side, x), out(), y)), 12_400), v3.scale(d, -35));
          const { plates, arrow } = place(input([mira], d, { width, height, free, phone, obstacles: controls, target: mira.id }));
          const said = plates[0] ?? arrow;
          expect(said, `${mode.id} ${x.toFixed(1)} ${y.toFixed(1)}`).toBeTruthy();
          // It points at the ship, also where that is in sight and only its name has no room.
          const [ship0] = place(input([mira], d, { width, height, free: null, obstacles: [] })).plates;
          if (arrow && ship0) {
            const to = Math.atan2(ship0.at.y - arrow.y, ship0.at.x - arrow.x);
            expect(Math.cos(to - (arrow.angleDeg * Math.PI) / 180)).toBeGreaterThan(0.99);
          }
          // (Two lines of eleven points, and a letter is about half as wide as it is high. Where they have no room the arrow stands alone.)
          const large = Math.max(1, (unit * 1.56) / 11);
          const w = said!.name === '' ? unit * 2.4 : Math.max(said!.name.length, said!.detail.length) * 5.3 * large;
          const box = said!.name === '' ? { x: said!.x - w / 2, y: said!.y - w / 2, width: w, height: w } : { x: plates[0] ? said!.x : said!.x - w / 2, y: said!.y, width: w, height: 27 * large };
          if (arrow) expect(box.x > all.x0 - 1 && box.x + box.width < all.x1 + 1 && box.y > all.y0 - 1 && box.y + box.height < all.y1 + 1, `on the glass: ${JSON.stringify(box)}`).toBe(true);
          const hit = controls.find((c) => box.x < c.x + c.width && c.x < box.x + box.width && box.y < c.y + c.height && c.y < box.y + box.height);
          expect(hit, `${mode.id} ${JSON.stringify(box)}`).toBeUndefined();
        }
    }
  });

  it('what stands for the target on a phone does not come and go while the ship hangs still', () => {
    const [width, height] = [667, 375];
    const screen = { width, height, left: 0, right: 0, top: 0, bottom: 0 };
    const phone = phoneBoxes(screen, 1);
    const scheme = joinScheme(defs.schemes!['rocket']!, defs.schemes!['common']!);
    const controls = [...[phone.strip, phone.dial, phone.card].map((b) => ({ x: b.x, y: b.y, width: b.w, height: b.h })), ...placeGlass(glassOf(scheme.modes[0]!, new Set(CONDITIONS)), screen).map((p) => ({ x: p.x - p.w / 2, y: p.y - p.h / 2, width: p.w, height: p.h }))];
    const d = along();
    const side = v3.cross(d, out());
    let blinks = 0;
    for (let x = -0.75; x < 0.76; x += 0.05)
      for (let y = -0.45; y < 0.46; y += 0.05) {
        const plates = createNameplates({ defs });
        let changes = 0;
        let was: { is: string; x: number; y: number } | null = null;
        for (let i = 0; i < 120; i++) {
          // (A hand that rests is never quite at rest.)
          const mira = ship('MIRA', v3.scale(v3.normalize(v3.addScaled(v3.addScaled(d, side, x + 0.001 * Math.sin(0.31 * i)), out(), y + 0.001 * Math.cos(0.23 * i))), 2400));
          const { plates: names, arrow } = plates.place(input([mira], d, { width, height, free: phone.arrow, phone, obstacles: controls, target: mira.id, now: i / 60 }))!;
          const at = names[0] ?? arrow!;
          const is = `${names.length} ${at.name}`;
          if (was && (is !== was.is || Math.hypot(at.x - was.x, at.y - was.y) > 40)) changes++;
          was = { is, x: at.x, y: at.y };
        }
        if (changes > 2) blinks++;
      }
    expect(blinks).toBe(0);
  });

  it('on a phone nothing points at a ship that fills the picture, though its middle lies under a control', () => {
    const [width, height] = [375, 559];
    const phone = phoneBoxes({ width, height, left: 0, right: 0, top: 0, bottom: 0 }, 1);
    const { dial } = phone;
    const d = along();
    const right = v3.normalize(v3.anyOrthogonal(d));
    const up = v3.cross(right, d);
    const tan = Math.tan(0.45);
    const under = (far: number) => {
      const to = v3.addScaled(v3.addScaled(d, right, ((dial.x + dial.w / 2) / (width / 2) - 1) * tan * (width / height)), up, (1 - (dial.y + dial.h / 2) / (height / 2)) * tan);
      const { q, comLocal } = own(base);
      const mira = ship('MIRA', v3.sub(v3.addScaled(v3.scale(d, -60), to, far), quat.rotate(q, comLocal)));
      return place(input([mira], d, { width, height, free: phone.arrow, phone, obstacles: [{ x: dial.x, y: dial.y, width: dial.w, height: dial.h }], target: mira.id }));
    };
    expect(under(30)).toEqual({ plates: [], arrow: null });
    expect(under(300).arrow).not.toBeNull();
  });

  it('a target out of the picture is an arrow at the edge of the free area, on its side', () => {
    const d = along();
    const mira = ship('MIRA', v3.scale(d, -9000));
    const { plates, arrow } = place(input([mira], d, { target: mira.id }));
    expect(plates).toEqual([]);
    expect(arrow).not.toBeNull();
    expect(arrow!.x).toBeGreaterThanOrEqual(260);
    expect(arrow!.x).toBeLessThanOrEqual(1340);
    expect(arrow!.y).toBeGreaterThanOrEqual(100);
    expect(arrow!.y).toBeLessThanOrEqual(660);
    // Nobody asked for the others: no arrow without a target.
    expect(place(input([mira], d)).arrow).toBeNull();
  });

  it('a ship behind the planet has no plate, a stage or a fairing never has one', () => {
    const down = v3.neg(out());
    const far = ship('MIRA', v3.scale(down, 3 * defs.bodies[own(base).bodyId]!.radius));
    expect(place(input([far], down)).plates).toEqual([]);
    const near = ship('IVO', v3.scale(along(), 500));
    const debris = { ...near, crafts: near.crafts.map((c) => ({ ...c, commandPart: null })) };
    expect(place(input([debris], along())).plates).toEqual([]);
  });
});
