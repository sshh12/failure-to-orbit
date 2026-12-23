/** Sources that are not engines. Data outside the simulation's hash. */
export type Machine = 'jet' | 'piston' | 'turbine' | 'electric' | 'rotor' | 'tyres' | 'flow' | 'scrape' | 'hum' | 'loop' | 'tones' | 'rocket';

/** data/defs/audio/sources/<id>.json; `LookDef.sounds[].profile` names it. */
export interface SoundSourceDef {
  id: string;
  machine: Machine;
  /** At full, at `at` metres. */
  level: { dB: number; at: number };
  cone: 'all' | 'fore' | 'aft';
  /** Loss through its own body into its own room. */
  body: { dB: number; cutoff: number };
  /** Not started beyond, m. */
  near?: number;
  params: Record<string, number | number[] | number[][]>;
  /** 'start', 'stop', 'stop-reached' -> event sound. */
  events?: Record<string, string>;
}
/** data/defs/audio/rooms/<id>.json; `ZoneDef.sound` names it. */
export interface RoomSoundDef {
  id: string;
  absorb: number;
  bed?: string;
  bright: number;
}
/** data/defs/audio/events.json */
export interface EventSoundDef {
  files: string[];
  dB: number;
  vary: { rate: number; dB: number };
  path: 'air' | 'structure' | 'both';
  duck?: number;
  caption?: string;
}
