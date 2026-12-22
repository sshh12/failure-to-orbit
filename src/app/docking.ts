/**
 * Docking as the pilot does it: which two ports belong together, what the card and the key say, and what the key does.
 * One key: near another ship it opens the own port, aims it at theirs and looks along it; pressed again it lets go of
 * that; docked, two presses undock. What is on the card comes from the snapshot: the server's instruments, not a guess.
 */
import type { CommandResult, PlayerCommands } from '@/core/contracts/controls';
import type { DefLibrary, DockingPortModuleDef } from '@/core/contracts/defs';
import type { DockingPortState, DockingReadout, PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { activeVesselOf, craftOf, partKeyOf } from '@/core/access/snapshotAccess';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { portPose } from '@/camera';
import type { DockingCardView, DockingRow } from '@/ui';

export interface DockingOptions {
  defs: DefLibrary;
  /** The pilot's callsign; null while there is nobody to dock with (offline, no account). */
  me(): string | null;
  commands(): PlayerCommands;
  notify(message: string, tone: 'info' | 'caution'): void;
  /** Look along the port, or go back to the view from before. */
  look(alongPort: boolean): void;
  /** The key of an action as the player knows it (null: unbound). */
  keys: { dock: string | null; sas: string | null; slide: string; along: string; roll: string };
}

export interface Docking {
  readonly card: DockingCardView | null;
  /** The key, or the card's button. */
  press(): void;
  update(s: SimSnapshot, now: number): void;
}

/** Two ships this near each other, port to port, are offered to dock, m. */
const OFFER_RANGE = 200;
/** Inside this distance the numbers are judged by what the latches take, m. */
const NEAR = 5;
/** Two pilots turn to face each other for this long at the most, s: a friend who does not turn is flown around. */
const FACE_TIME = 45;
/** A second press within this time undocks, s. */
const AGAIN = 4;

interface Port {
  vessel: VesselSnapshot;
  part: PartSnapshot;
  key: string;
  state: DockingPortState;
  def: DockingPortModuleDef;
}

const GROUNDED: ReadonlySet<VesselSnapshot['situation']> = new Set<VesselSnapshot['situation']>(['prelaunch', 'landed', 'splashed']);

const LIMITS: Record<string, string> = { lateral: 'too far to the side', angle: 'at an angle', roll: 'rolled', closing: 'at the wrong speed', lateralSpeed: 'sliding sideways', rate: 'turning' };

export function createDocking(o: DockingOptions): Docking {
  const { defs, keys } = o;
  let snapshot: SimSnapshot | null = null;
  let card: DockingCardView | null = null;
  let now = 0;
  /** The pair the pilot chose to line up. */
  let pair: { own: string; vesselId: string; port: string } | null = null;
  /** When the attitude hold was given the port to face, once: the pilot may choose another after that. */
  let facedAt: number | null = null;
  let undockAsked = -Infinity;
  let helm: { vesselId: string; callsign: string | null } | null = null;

  const portsOf = (vessel: VesselSnapshot): Port[] =>
    vessel.parts.flatMap((part) => {
      const state = part.modules.find((m): m is DockingPortState => m.type === 'dockingPort');
      const def = defs.parts[part.def]?.modules.find((m): m is DockingPortModuleDef => m.type === 'dockingPort');
      return state && def ? [{ vessel, part, key: partKeyOf(vessel, part), state, def }] : [];
    });
  const free = (p: Port): boolean => !p.part.shielded && (p.state.state === 'ready' || p.state.state === 'disabled');
  const mine = (v: VesselSnapshot, craftId: string): boolean => (v.helm.callsign === o.me() && v.helm.craftId === craftId) || craftOf(v, craftId)?.ownerCallsign === o.me();
  /** Who a ship is to the pilot: the friend aboard, else its owner, else its own name. */
  const whose = (v: VesselSnapshot, craftId = v.helm.craftId): string => v.helm.callsign ?? craftOf(v, craftId)?.ownerCallsign ?? v.name;
  const portAt = (s: SimSnapshot, vesselId: string, key: string): Port | null => {
    const v = s.vessels.find((x) => x.id === vesselId);
    return (v && portsOf(v).find((p) => p.key === key)) ?? null;
  };

  /** On the nose: the port a pilot flies in with, and the one a friend turns to it. */
  const onNose = (v: VesselSnapshot, axis: Vec3): boolean => quat.rotateInv(v.q, axis).y > 0.9;

  /**
   * The two ports to line up: one of the pilot's own and one of a ship that is near that takes it. Of several, the one
   * that is open already (a friend has chosen it), then the ones on the noses, then the nearest.
   */
  const nearest = (s: SimSnapshot, me: VesselSnapshot): { own: Port; other: Port; gap: number } | null => {
    let best: { own: Port; other: Port; gap: number; cost: number } | null = null;
    const own = GROUNDED.has(me.situation) ? [] : portsOf(me).filter((p) => free(p) && mine(me, p.part.craftId));
    if (own.length === 0) return null;
    for (const v of s.vessels) {
      // (A spent stage with a free port is no ship to dock with.)
      if (v.id === me.id || v.presence !== 'solid' || !v.crafts.some((c) => c.commandPart !== null) || v3.dist(v.rRoot, me.rRoot) > OFFER_RANGE * 2) continue;
      for (const other of portsOf(v).filter(free))
        for (const a of own) {
          const from = a.def.portType === other.def.portType ? portPose(defs, me, a.key) : null;
          const to = from && portPose(defs, v, other.key);
          if (!from || !to) continue;
          const gap = v3.dist(from.face, to.face);
          const cost = gap + OFFER_RANGE * ((other.state.armed ? 0 : 4) + (onNose(me, from.axis) ? 0 : 2) + (onNose(v, to.axis) ? 0 : 1));
          if (gap < OFFER_RANGE && (!best || cost < best.cost)) best = { own: a, other, gap, cost };
        }
    }
    return best;
  };

  const run = (what: string, r: CommandResult | undefined): boolean => {
    if (r?.ok) return true;
    o.notify(r?.reason ?? `${what} is not possible here`, 'caution');
    return false;
  };

  const lineUp = (s: SimSnapshot, me: VesselSnapshot): void => {
    const at = nearest(s, me);
    if (!at) return o.notify(o.me() === null ? 'Docking needs another ship, and Practice has none: fly with others' : `No ship with a free docking port within ${OFFER_RANGE} m`, 'info');
    const c = o.commands();
    if (!run('Flying from the port', c.setControlPoint?.(at.own.key)) || !run('Opening the port', c.armPort?.(at.own.key, true)) || !run('Aiming at the port', c.setTarget({ kind: 'port', vesselId: at.other.vessel.id, portId: at.other.key }))) return;
    if (!s.readouts.rcsEnabled) c.setRcsEnabled(true);
    if (!s.readouts.sasEnabled) c.setSasEnabled(true);
    pair = { own: at.own.key, vesselId: at.other.vessel.id, port: at.other.key };
    facedAt = null;
  };

  /**
   * Two pilots each point the nose at the other's port, which puts both ships on one line; the hold then keeps the two
   * axes parallel, which stays steady when they are close. A ship that nobody turns is lined up with as it stands.
   */
  const face = (s: SimSnapshot, p: NonNullable<typeof pair>): void => {
    const d = s.readouts.docking;
    const { sasMode, sasModesAvailable } = s.readouts;
    if (!d || !sasModesAvailable.includes('portAlign')) return;
    if (facedAt === null) {
      facedAt = now;
      o.commands().setSasMode(s.vessels.find((v) => v.id === p.vesselId)?.helm.callsign != null ? 'target' : 'portAlign');
      o.look(true);
    } else if (sasMode === 'target' && ((d.within.angle && Math.hypot(...d.lateral) < 0.2 * d.axial) || now - facedAt > FACE_TIME)) o.commands().setSasMode('portAlign');
  };

  /** The friend opened another port than the one aimed at: that is the one to fly to. */
  const follow = (s: SimSnapshot, p: NonNullable<typeof pair>): void => {
    const v = s.vessels.find((x) => x.id === p.vesselId)!;
    const own = portAt(s, s.activeVesselId!, p.own);
    const ports = portsOf(v);
    if (!own || ports.find((x) => x.key === p.port)?.state.armed) return;
    const open = ports.find((x) => free(x) && x.state.armed && x.def.portType === own.def.portType);
    if (open && o.commands().setTarget({ kind: 'port', vesselId: v.id, portId: open.key }).ok) p.port = open.key;
  };

  const letGo = (s: SimSnapshot, close: boolean): void => {
    const c = o.commands();
    if (close && pair) {
      c.armPort?.(pair.own, false);
      if (s.readouts.sasMode === 'portAlign' || s.readouts.sasMode === 'target') c.setSasMode('stability');
      if (s.vessels.some((v) => v.id === pair!.vesselId)) c.setTarget({ kind: 'vessel', id: pair.vesselId });
    }
    c.setControlPoint?.(null);
    pair = null;
    o.look(false);
  };

  /** The dock that holds one of the pilot's own craft to another: the own port and the other craft. */
  const heldBy = (v: VesselSnapshot): { own: string; other: string } | null => {
    for (const l of v.links) {
      const [a, b] = [l.a, l.b].map((key) => ({ key, craftId: portsOf(v).find((p) => p.key === key)?.part.craftId ?? '' }));
      if (mine(v, a!.craftId)) return { own: a!.key, other: b!.craftId };
      if (mine(v, b!.craftId)) return { own: b!.key, other: a!.craftId };
    }
    return null;
  };

  const rowsOf = (d: DockingReadout): DockingRow[] => {
    // From port to port, as the offer says it: along the axis alone, a port behind the own one would read as touching.
    const gap = Math.hypot(d.axial, ...d.lateral);
    const tone = (ok: boolean): DockingRow['tone'] => (ok ? 'good' : gap < NEAR ? 'caution' : '');
    return [
      { label: 'Distance', value: `${gap.toFixed(gap < 10 ? 2 : 1)} m`, tone: '' },
      { label: d.closing >= 0 ? 'Closing' : 'Backing off', value: `${Math.abs(d.closing).toFixed(2)} m/s`, tone: tone(d.within.closing) },
      { label: 'To the side', value: `${Math.hypot(...d.lateral).toFixed(2)} m`, tone: tone(d.within.lateral) },
      { label: 'Angle', value: `${Math.hypot(...d.angleDeg).toFixed(1)}°`, tone: tone(d.within.angle) },
      { label: 'Roll', value: `${Math.abs(d.rollDeg).toFixed(1)}°`, tone: tone(d.within.roll) },
    ];
  };

  /** The one thing to do now. */
  const advice = (s: SimSnapshot, d: DockingReadout, own: Port, other: Port): Pick<DockingCardView, 'text' | 'tone'> => {
    const say = (text: string, tone: DockingCardView['tone'] = 'do'): Pick<DockingCardView, 'text' | 'tone'> => ({ text, tone });
    const { minClosing, maxClosing } = own.def.capture;
    if (d.phase === 'soft') return say('The latches have it. Hands off: they pull you together.', 'done');
    if (!d.targetArmed) return say(other.vessel.helm.callsign !== null ? `${other.vessel.helm.callsign}'s port is closed. Ask them to press ${keys.dock ?? 'Dock'}.` : 'Its port is closed, and nobody is aboard to open it.', 'warn');
    if (!s.readouts.sasEnabled) return say(`Switch attitude hold on${keys.sas ? ` with ${keys.sas}` : ''}: it keeps your port facing theirs.`, 'warn');
    if (!d.within.angle) return say(s.readouts.sasMode === 'target' ? 'Turning to face each other. Wait for it.' : 'Turning to face the port. Wait for it.');
    if (d.axial < 0) return say(`You are beside the port. Back off with ${keys.along}.`, 'warn');
    if (!d.within.lateral && d.axial < NEAR) return say(`Stop here and slide toward the dot with ${keys.slide}.`, 'warn');
    if (!d.within.lateral) return say(`Slide toward the dot with ${keys.slide}.`);
    if (!d.within.roll) return say(`Roll with ${keys.roll} until the roll reads zero.`);
    if (d.axial < NEAR && d.closing > maxClosing) return say(`Too fast: slow down below ${maxClosing} m/s with ${keys.along}.`, 'warn');
    if (d.closing < minClosing) return say(`Close in with ${keys.along}: ${minClosing} to ${maxClosing} m/s at the touch.`);
    return say('Lined up. Keep it like this until the latches have it.', 'done');
  };

  const cardOf = (s: SimSnapshot, me: VesselSnapshot): DockingCardView | null => {
    const held = heldBy(me);
    if (held) {
      const other = craftOf(me, held.other);
      const steers = me.helm.callsign === null || me.helm.callsign === o.me() ? 'You have the helm' : `${me.helm.callsign} has the helm`;
      const again = now - undockAsked < AGAIN;
      return {
        title: `Docked with ${other?.ownerCallsign && other.ownerCallsign !== o.me() ? `${other.ownerCallsign}'s ` : ''}${other?.name ?? 'another ship'}`,
        text: `${steers}.`,
        tone: 'done',
        scope: null,
        action: { label: again ? 'Press again to undock' : 'Undock', title: 'Let go of the other ship: each pilot flies the own ship again' },
      };
    }
    if (pair) {
      const own = portsOf(me).find((p) => p.key === pair!.own);
      const other = portAt(s, pair.vesselId, pair.port);
      const d = s.readouts.docking;
      if (!own || !other) return null;
      const stop = { label: 'Stop docking', title: 'Close the port and fly from the cabin again' };
      const title = `Docking with ${whose(other.vessel)}`;
      if (!d) return { title, text: 'Opening your port.', tone: 'do', scope: null, action: stop };
      const a = portPose(defs, me, own.key);
      const b = portPose(defs, other.vessel, other.key);
      // The offset in the craft's own axes, the ones its thrusters push along.
      const off = a && b ? quat.rotateInv(me.q, v3.sub(b.face, a.face)) : v3.zero();
      const reach = own.def.capture.maxLateral;
      return { title, ...advice(s, d, own, other), scope: { x: off.x / reach, y: off.z / reach, ok: d.within.lateral, rows: rowsOf(d) }, action: d.phase === 'soft' ? null : stop };
    }
    const near = o.me() !== null ? nearest(s, me) : null;
    if (!near) return null;
    const who = whose(near.other.vessel);
    return {
      title: near.other.state.armed ? `${who}'s port is open` : `${who} is near`,
      text: `${Math.round(near.gap)} m from port to port.`,
      tone: 'do',
      scope: null,
      action: { label: 'Dock', title: 'Open your docking port, turn it to theirs and look along it' },
    };
  };

  const tell = (s: SimSnapshot, me: VesselSnapshot): void => {
    for (const e of s.events) {
      if (e.type === 'captureLost' && e.vesselId === me.id && e.partId === pair?.own) o.notify(e.reason === 'envelope' && e.limit ? `The latches missed: ${LIMITS[e.limit] ?? e.limit}. Back off and try again` : 'The latches let go. Back off and try again', 'caution');
      else if (e.type === 'undocked' && [me.id, helm?.vesselId].some((id) => id !== undefined && (e.vesselId === id || e.newVesselIds.includes(id)))) o.notify('Undocked. Back away slowly', 'info');
    }
    // The helm changes hands in the ship they share.
    if (helm !== null && helm.vesselId === me.id && helm.callsign !== me.helm.callsign && me.links.length > 0 && me.helm.callsign !== null) o.notify(me.helm.callsign === o.me() ? 'You have the helm' : `${me.helm.callsign} has the helm`, 'info');
    helm = { vesselId: me.id, callsign: me.helm.callsign };
  };

  return {
    get card() {
      return card;
    },
    press() {
      const s = snapshot;
      const me = s && activeVesselOf(s);
      if (!s || !me) return;
      const held = heldBy(me);
      if (held) {
        if (now - undockAsked >= AGAIN) undockAsked = now;
        else if (run('Undocking', o.commands().undock?.(held.own))) undockAsked = -Infinity;
      } else if (pair) letGo(s, true);
      else lineUp(s, me);
    },
    update(s, at) {
      snapshot = s;
      now = at;
      const me = activeVesselOf(s);
      if (!me) {
        pair = null;
        helm = null;
        card = null;
        return;
      }
      tell(s, me);
      if (pair) {
        // Docked, or the other ship is gone: the pilot flies from the cabin again.
        if (heldBy(me) || !portsOf(me).some((p) => p.key === pair!.own)) letGo(s, false);
        else if (!s.vessels.some((v) => v.id === pair!.vesselId)) letGo(s, true);
        else {
          follow(s, pair);
          face(s, pair);
        }
      }
      card = cardOf(s, me);
    },
  };
}
