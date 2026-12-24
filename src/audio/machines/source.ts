/** A source of data/defs/audio/sources, checked and ready to be played: its machine's patch with the source's own numbers in it. */
import type { Machine, SoundSourceDef } from '@/core/contracts/sound';
import type { Field } from '../config';
import { electric } from './electric';
import { flow } from './flow';
import { hum } from './hum';
import { jet } from './jet';
import { gainOf, type Channels, type Drive, type MachineKind, type MachineWorld } from './kind';
import { loop } from './loop';
import { PatchBuilder, type Patch } from './patch';
import { piston } from './piston';
import { rotor } from './rotor';
import { scrape } from './scrape';
import { tones } from './tones';
import { turbine } from './turbine';
import { tyres } from './tyres';

export const MACHINES: Record<Machine, MachineKind<object>> = { jet, piston, turbine, electric, rotor, tyres, flow, scrape, hum, loop, tones };
const NAMES = Object.keys(MACHINES) as Machine[];

/** RMS of a voice at full, before its level in the world is laid on. */
export const OUTPUT_AT_FULL = 0.1;

export interface SoundSource {
  id: string;
  machine: Machine;
  level: SoundSourceDef['level'];
  cone: SoundSourceDef['cone'];
  body: SoundSourceDef['body'];
  /** Not started beyond, m; Infinity = wherever it can be heard. */
  near: number;
  /** Event of the machine -> the takes of its sound, asset ids. */
  events: Record<string, string[]>;
  patch: Patch;
  drive: Drive;
  /** Every channel, as it is with nothing bound to it, and as it is at full. */
  idle: Channels;
  full: Channels;
  /** Gain that brings the patch's output to OUTPUT_AT_FULL at full. */
  gain: number;
}

const EVENTS = ['start', 'stop', 'stop-reached'];

export function readSource(n: Field, id: string, world: Omit<MachineWorld, 'asset'>, sounds: { loop(ref: Field): NonNullable<MachineWorld['asset']>; takes(ref: Field): string[] }): SoundSource {
  if (n.get('id').str() !== id) n.get('id').fail(`must be the file's name, "${id}"`);
  const machine = n.get('machine').oneOf(NAMES);
  const kind = MACHINES[machine];
  const params = n.get('params');
  const p = kind.read(params);
  for (const [key, value] of params.entries()) if (!(key in p)) value.fail(`a ${machine} has no such number`);
  const asset = n.opt('asset');
  if (machine === 'loop' && !asset) n.get('asset');
  if (machine !== 'loop' && asset) asset.fail('only a source of machine "loop" plays a file');
  const level = n.get('level');
  const body = n.get('body');
  const b = new PatchBuilder();
  const drive = kind.build(p, b, { ...world, asset: asset && sounds.loop(asset) });
  const events: Record<string, string[]> = {};
  for (const [event, ref] of n.opt('events')?.entries() ?? []) {
    if (!EVENTS.includes(event)) ref.fail(`"${event}" is not one of ${EVENTS.join(', ')}`);
    events[event] = sounds.takes(ref);
  }
  const trim = level.get('trim').num({ min: -80, max: 80 });
  return {
    id,
    machine,
    level: { dB: level.get('dB').num({ min: 0, max: 200 }), at: level.get('at').num({ gt: 0 }), trim },
    cone: n.get('cone').oneOf(['all', 'fore', 'aft'] as const),
    body: { dB: body.get('dB').num({ max: 0 }), cutoff: body.get('cutoff').num({ gt: 0, max: 20000 }) },
    near: n.opt('near')?.num({ gt: 0 }) ?? Infinity,
    events,
    patch: b.finish(),
    drive,
    idle: kind.channels,
    full: { ...kind.channels, ...kind.full(p) },
    gain: gainOf(trim),
  };
}
