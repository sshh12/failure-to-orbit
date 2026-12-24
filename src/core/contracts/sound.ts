/** Sources of lasting sound: engines, tyres, wind, fans, horns. Data outside the simulation's hash. A rocket engine's voice is a profile of data/defs/audio/engines.json. */
export type Machine = 'jet' | 'piston' | 'turbine' | 'electric' | 'rotor' | 'tyres' | 'flow' | 'scrape' | 'hum' | 'loop' | 'tones';

/** data/defs/audio/sources/<id>.json; `LookDef.sounds[].profile` names it, its `channels` are the machine's (src/audio/machines). */
export interface SoundSourceDef {
  id: string;
  machine: Machine;
  /**
   * Sound pressure level at full, `at` metres away on its loud side. `trim` (dB) brings the machine's own output at full to
   * -20 dBFS; `npx tsx tools/audio/sources.ts --trim` writes it after a change of `params`.
   */
  level: { dB: number; at: number; trim: number };
  /** How it falls away from its axis, by the graph. A machine that is loud on both sides in different ways (a jet) does it by itself and says 'all'. */
  cone: 'all' | 'fore' | 'aft';
  /** Loss through its own body into its own room. */
  body: { dB: number; cutoff: number };
  /** Not started beyond, m. */
  near?: number;
  params: Record<string, number | number[] | number[][]>;
  /** Machine 'loop': the looping sound of assets.json it plays. */
  asset?: string;
  /** 'start', 'stop', 'stop-reached' -> a sound of assets.json, or the name its takes `<name>-1..n` share. */
  events?: Record<string, string>;
}
/** data/defs/audio/surfaces.json, by `SurfaceDef.sound`: what a tyre makes of it. */
export interface SurfaceSoundDef {
  /** Middle of the rolling noise, Hz, and its share. */
  peak: number;
  road: number;
  /** Stones, crumbs, crust: middle of their patter, Hz, and its share. */
  grainHz: number;
  grain: number;
  /** Share of the low rumble of uneven ground, and of a sliding tyre's squeal. */
  rumble: number;
  squeal: number;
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
