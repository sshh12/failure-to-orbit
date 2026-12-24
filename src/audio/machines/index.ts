/**
 * Machines: what makes a lasting sound without a recording. A source (data/defs/audio/sources) names its machine and gives it
 * numbers; the thing that carries it binds the machine's channels to what its modules publish. A new vehicle adds data here,
 * never code.
 */
export { MACHINES, OUTPUT_AT_FULL, type SoundSource } from './source';
export type { Channels, Sense } from './kind';
export { createMachineVoice, prepareMachine, type MachineVoice } from './voice';
