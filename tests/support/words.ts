/** What a pilot says to a server, as the wire carries it: a launch, a seat, the levers of a rocket's helm and its buttons. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ControlProfile } from '@/core/contracts/control';
import type { ControlInputs } from '@/core/contracts/controls';
import type { SpawnRequest } from '@/core/contracts/session';
import type { ActMessage, EnterMessage, InputMessage, InputSample, ManageMessage } from '@/core/contracts/wire';
import type { Vec3 } from '@/core/math/vec3';
import { MAX_CONTROLS_BYTES, packControls } from '@/core/controls/pack';
import { actOf, handOf, type SeatCommand } from '@/sim/control/words';

const HELM = JSON.parse(readFileSync(path.resolve(__dirname, '../../data/defs/controls/rocket.json'), 'utf8')) as ControlProfile;

export const launch = (reqId: number, r: SpawnRequest): EnterMessage => ({ type: 'enter', reqId, request: { kind: 'craft', vehicle: r.vehicleId, site: r.site, pad: r.pad, slot: r.slot, name: r.name } });

/** The helm of a craft; a ship of one craft has its name. */
export const board = (reqId: number, craft: string): EnterMessage => ({ type: 'enter', reqId, request: { kind: 'station', craft } });

/** What the hands at a rocket's helm do, as a sample carries it. */
export function hand(controls: ControlInputs, sasHold: Vec3 | null): Uint8Array {
  const out = new Uint8Array(MAX_CONTROLS_BYTES);
  return out.slice(0, packControls(HELM, handOf(HELM, controls, sasHold), out));
}

/** The levers for a tick, throttle of 255 and the stick of 127, from the station of that number: the first a pilot takes is 1. */
export function levers(seq: number, applyTick: number, throttle: number, pitch = 0, yaw = 0, station = 1): InputSample {
  return { seq, applyTick, station, controls: hand({ throttle: throttle / 255, pitch: pitch / 127, yaw: yaw / 127, roll: 0, translate: { x: 0, y: 0, z: 0 } }, null) };
}

export const input = (...samples: InputSample[]): InputMessage => ({ type: 'input', presence: false, samples });

export function press(cmdId: number, tick: number, command: SeatCommand, station = 1): ActMessage {
  const act = actOf(HELM, command)!;
  return { type: 'act', cmdId, tick, station, action: act.action, arg: act.arg };
}

export const scrap = (cmdId: number, craft: string): ManageMessage => ({ type: 'manage', cmdId, ask: { kind: 'scrap', craft } });
