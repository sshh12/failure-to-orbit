/**
 * The hands of the headless players: each flies a player's own ship through the public controls and nothing else, from
 * what the snapshot shows, as somebody at the keyboard does. They put together the pilots and the advice of the game:
 * the autopilot to orbit, the steps of the card that lead to another ship, the docking pilot.
 */
import { nextGoals, newTrip, type GoalAction } from '@/app/goals';
import type { ControlInputs, PlayerCommands, SasMode } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { DockingPortState, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { createDockingPilot, type DockingPilot, type DockingPilotOptions } from '@/pilot';
import { OrbitAutopilot, type AutopilotEnd } from '@/pilot/orbitAutopilot';
import { analyzeVehicle } from '@/sim/vessel/analyze';

/** What a player does in a control tick: levers, and commands as they are due. Null leaves the levers as they are. */
export type Hand = (s: SimSnapshot, commands: PlayerCommands) => ControlInputs | null;

export const STILL: ControlInputs = { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 };
export const still: Hand = () => STILL;

export const own = (s: SimSnapshot): VesselSnapshot | undefined => s.vessels.find((v) => v.id === s.activeVesselId);
export const holding = (s: SimSnapshot, partKey: string): VesselSnapshot | undefined => s.vessels.find((v) => v.parts.some((p) => `${p.craftId}/${p.instanceId}` === partKey));
export const portState = (s: SimSnapshot, partKey: string): DockingPortState | undefined =>
  holding(s, partKey)
    ?.parts.find((p) => `${p.craftId}/${p.instanceId}` === partKey)
    ?.modules.find((m): m is DockingPortState => m.type === 'dockingPort');

/** The part keys of a craft's free docking ports, the one its nose points along first. */
export function portsOf(s: SimSnapshot, craftId: string): string[] {
  const parts = s.vessels.flatMap((v) => v.parts.filter((p) => p.craftId === craftId && p.modules.some((m) => m.type === 'dockingPort' && m.state !== 'hard' && m.state !== 'soft')));
  return parts.sort((a, b) => b.localPos.y - a.localPos.y).map((p) => `${p.craftId}/${p.instanceId}`);
}

/** Presses a key again only after a while: what it does is seen a round trip later. */
class Keys {
  private readonly at = new Map<string, number>();
  constructor(private readonly againAfterS = 2) {}
  press(key: string, ut: number, act: () => unknown): void {
    if (ut - (this.at.get(key) ?? -Infinity) < this.againAfterS) return;
    this.at.set(key, ut);
    act();
  }
}

export interface Climb {
  hand: Hand;
  /** How the autopilot let go; null while it flies. */
  readonly end: AutopilotEnd | null;
}

/** Engages the autopilot to orbit as soon as there is a ship to take, and lets it fly. */
export function toOrbit(defs: DefLibrary): Climb {
  let end: AutopilotEnd | null = null;
  let auto: OrbitAutopilot | null = null;
  let seen: { s: SimSnapshot; commands: PlayerCommands } | null = null;
  let out: ControlInputs | null = null;
  return {
    get end() {
      return end;
    },
    hand(s, commands) {
      seen = { s, commands };
      if (end) return STILL;
      if (!auto) {
        const v = own(s);
        if (!v) return null;
        auto = new OrbitAutopilot({ peek: () => seen!.s, setControls: (c) => void (out = c), get commands() { return seen!.commands; } }, (e) => void (end = e));
        const refusal = auto.engage(analyzeVehicle(defs, defs.vehicles[v.vehicleId]!));
        if (refusal !== null) end = { kind: 'gaveUp', text: refusal };
      }
      out = null;
      auto.tick();
      return out;
    },
  };
}

/** The lever of "a little". */
const LITTLE = 0.15;
/** A nose this close to where the hold turns it is there. */
const THERE = 6 * DEG;

/** Nearer than this the card shows how to dock, m; and the speed to come nearer with, m/s. */
const DOCKING_CARD = 200;
const CLOSING = 1.5;

const offHold = ({ readouts: { sasMode }, navball: { markers } }: SimSnapshot): number => {
  const at = sasMode in markers ? markers[sasMode as keyof typeof markers] : null;
  return at ? Math.acos(Math.max(-1, Math.min(1, at.y))) : 0;
};

/**
 * On the way to the ship with the craft `craftId`, by the steps of the card's "Meet another pilot", until it is within
 * `range` m and drifts slower than `drift` m/s, where it is held. Time stays the live clock's: whoever speeds it up leaves the others behind,
 * so a wait is waited.
 */
export function meets(defs: DefLibrary, craftId: string, range: number, drift = 0.3): { hand: Hand; readonly there: boolean; readonly doing: string } {
  const keys = new Keys();
  const trip = newTrip();
  let there = false;
  let doing = '';
  return {
    get there() {
      return there;
    },
    get doing() {
      return doing;
    },
    hand(s, commands) {
      const it = s.vessels.find((v) => v.crafts.some((c) => c.id === craftId));
      const me = own(s);
      if (!it || !me || it.id === me.id) return STILL;
      const t = s.readouts.target;
      if (t?.ref.kind !== 'vessel' || t.ref.id !== it.id) {
        keys.press('target', s.simUt, () => commands.setTarget({ kind: 'vessel', id: it.id }));
        return STILL;
      }
      if (!s.readouts.sasEnabled) keys.press('sas', s.simUt, () => commands.setSasEnabled(true));
      // (Near enough, the ship is held where it is: the hand stays on the levers for as long as it is asked.)
      there = t.range < range && (t.relSpeed ?? Infinity) < drift;
      const all = nextGoals(defs, s, (a) => a, trip).find((g) => g.id === 'meet')?.steps ?? [];
      // Within the last kilometres the thrusters do all of it: an engine that is opened by hand overshoots.
      const near = t.range < 5_000;
      if (t.range < DOCKING_CARD) return closesIn(s, commands, t.range);
      const steps = near ? all.filter((x) => !x.keys.includes('throttleUp')) : all;
      for (const { text, keys: [action] } of steps) {
        doing = text;
        switch (action as GoalAction | undefined) {
          case undefined:
            // (A line that orders nothing is waited out; one that only says what comes after another is passed over.)
            return STILL;
          case 'push':
            return { ...STILL, translate: { x: 0, y: 1, z: 0 } };
          case 'throttleUp':
            return { ...STILL, throttle: LITTLE };
          case 'throttleFull':
            return { ...STILL, throttle: 1 };
          case 'throttleCut':
            return STILL;
          case 'stage':
            keys.press('stage', s.simUt, () => commands.stage());
            return STILL;
          case 'toggleRcs':
            keys.press('rcs', s.simUt, () => commands.setRcsEnabled(true));
            continue;
          case 'toggleNavballMode':
            keys.press('ball', s.simUt, () => commands.setNavballMode(near ? 'target' : 'orbit'));
            return STILL;
          default: {
            const mode = /^sas:(.+)$/.exec(action!)?.[1] as SasMode | undefined;
            if (!mode) return STILL;
            if (s.readouts.sasMode !== mode) {
              keys.press('hold', s.simUt, () => commands.setSasMode(mode));
              return STILL;
            }
            if (offHold(s) > THERE) return STILL;
          }
        }
      }
      return STILL;
    },
  };

  /** The last leg, which the card leaves to its dockings: toward the other ship at a speed that ends inside `range`, by all thrusters, whichever way the nose is. */
  function closesIn(s: SimSnapshot, commands: PlayerCommands, distance: number): ControlInputs {
    doing = there ? 'holds beside it' : 'closes in by hand';
    const me = own(s)!;
    const it = s.vessels.find((v) => v.crafts.some((c) => c.id === craftId))!;
    if (!s.readouts.rcsEnabled) keys.press('rcs', s.simUt, () => commands.setRcsEnabled(true));
    if (s.readouts.sasMode !== 'target') keys.press('hold', s.simUt, () => commands.setSasMode('target'));
    const speed = Math.max(0, Math.min(CLOSING, (distance - 0.8 * range) / 50));
    const off = v3.sub(v3.addScaled(it.v, v3.normalize(v3.sub(it.r, me.r)), speed), me.v);
    const u = quat.rotateInv(me.q, off);
    const lever = (x: number): number => (Math.abs(x) < 0.03 ? 0 : Math.max(-1, Math.min(1, x / 0.3)));
    return { ...STILL, translate: { x: lever(u.x), y: lever(u.y), z: lever(u.z) } };
  }
}

/** The nose of the ship that holds `port` is turned to this pilot's ship and held there (parallel to hers: near by, a little beside her). */
export function facesMe(s: SimSnapshot, port: string): boolean {
  const other = holding(s, port);
  const mine = own(s);
  if (!other || !mine) return false;
  const nose = quat.rotate(other.q, { x: 0, y: 1, z: 0 });
  return v3.dot(nose, v3.normalize(v3.sub(mine.r, other.r))) > Math.cos(10 * DEG) && v3.len(other.w) < 0.1 * DEG;
}

/** The one who waits to be docked to: the own port armed, the nose on the friend's port, hands off the levers. */
export function waits(port: string, friendsPort: string): Hand {
  let ready = false;
  return (s, commands) => {
    const other = holding(s, friendsPort);
    const mine = own(s);
    if (!ready && other && mine && other.id !== mine.id) {
      ready = commands.setSasEnabled(true).ok && commands.setRcsEnabled(true).ok && commands.setControlPoint!(port).ok && commands.armPort!(port, true).ok && commands.setTarget({ kind: 'port', vesselId: other.id, portId: friendsPort }).ok;
    } else if (ready && portState(s, port)?.state === 'ready' && s.readouts.sasMode !== 'portAlign') commands.setSasMode('portAlign');
    return STILL;
  };
}

/** The one who flies in: the friend's port targeted, then the docking pilot once the friend faces her; it stays docked. */
export function fliesIn(defs: DefLibrary, port: string, friendsPort: string, o: Partial<DockingPilotOptions> = {}): { pilot: DockingPilot; hand: Hand } {
  const pilot = createDockingPilot(defs, { milestones: [] }, { ownPort: port, stay: null, ...o });
  let prevUt: number | null = null;
  const target = (s: SimSnapshot, commands: PlayerCommands): boolean => {
    const other = holding(s, friendsPort);
    if (!other || other.id === s.activeVesselId) return false;
    const ref = s.readouts.target?.ref;
    if (ref?.kind === 'port' && ref.portId === friendsPort) return true;
    commands.setTarget({ kind: 'port', vesselId: other.id, portId: friendsPort });
    return false;
  };
  return {
    pilot,
    hand: (s, commands) => {
      if (pilot.done || pilot.failure !== null) return STILL;
      if (prevUt === null) {
        if (!target(s, commands) || !portState(s, friendsPort)?.armed || !facesMe(s, friendsPort)) return STILL;
        prevUt = s.simUt;
      }
      const c = pilot.update(s, commands, s.simUt - prevUt);
      prevUt = s.simUt;
      return c;
    },
  };
}
