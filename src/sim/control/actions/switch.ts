import type { ActionArg, ActionDef } from '@/core/contracts/control';
import { fullSteps } from '@/core/controls/bind';
import { v3 } from '@/core/math/vec3';
import { engineRefuses } from '../../modules/airEngine';
import { machineOf } from '../machine';
import type { ActionContext, ActionHandler } from './types';

/** Slower than this a craft is at rest, m/s. */
const AT_REST = 0.5;

const channelOf = (ctx: ActionContext, def: ActionDef): number => ctx.profile.def.channels.findIndex((c) => c.id === def.params?.['channel']);

function valueNow(ctx: ActionContext, i: number): number {
  const machine = machineOf(ctx.profile.def.channels[i]!.id);
  return machine ? machine.read(ctx.vessel, ctx.craft) : ctx.station.controls.values[i]!;
}

function set(ctx: ActionContext, i: number, value: number): string | null {
  const channel = ctx.profile.def.channels[i]!;
  const machine = machineOf(channel.id);
  if (machine !== null) return machine.write(ctx.vessel, ctx.craft, value, ctx.ut, (e) => ctx.emit(e));
  ctx.station.controls.values[i] = value;
  return null;
}

function check(ctx: ActionContext, def: ActionDef, arg: ActionArg): string | null {
  const i = channelOf(ctx, def);
  if (i < 0) return 'No such switch';
  if (arg.kind === 'number' && !(Number.isInteger(arg.value) && arg.value >= 0 && arg.value <= fullSteps(ctx.profile.def.channels[i]!))) return 'No such position';
  if (def.params?.['resting'] === true && v3.len(ctx.vessel.aero.airVelocity) > AT_REST) return 'Only at rest';
  const on = arg.kind === 'number' ? arg.value > 0 : valueNow(ctx, i) === 0;
  return on ? engineRefuses(ctx.vessel, ctx.craft, ctx.profile.def.channels[i]!.id, ctx.oxygen) : null;
}

/** A number sets the channel in its own steps; without one it is thrown from one end to the other. */
export const switchOver: ActionHandler = {
  does: 'switch',
  check,
  run(ctx, def, arg) {
    const i = channelOf(ctx, def);
    return set(ctx, i, arg.kind === 'number' ? arg.value : valueNow(ctx, i) === 0 ? fullSteps(ctx.profile.def.channels[i]!) : 0);
  },
};

/** One notch more or less of a channel with several. */
export const step: ActionHandler = {
  does: 'step',
  check,
  run(ctx, def) {
    const i = channelOf(ctx, def);
    const channel = ctx.profile.def.channels[i]!;
    const now = ctx.station.controls.values[i]!;
    const full = fullSteps(channel);
    const by = Number(def.params?.['by'] ?? 0);
    if (by === 0) return null;
    // (Counted in notches: half of 255 steps is none, and two halves back would not be all the way.)
    const at = now / (full * Math.abs(by));
    const notch = by > 0 ? Math.floor(at + 0.01) + 1 : Math.ceil(at - 0.01) - 1;
    return set(ctx, i, Math.min(full, Math.max(channel.range === 'signed' ? -full : 0, Math.round(notch * full * Math.abs(by)))));
  },
};
