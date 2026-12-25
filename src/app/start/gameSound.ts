/**
 * The game's sound: the engine, the gestures that open it, and its start. THE SOUND NEVER HOLDS THE MENU: its graph is made at
 * the start and each sound is loaded when it is first wanted, the others by the table (arrivalTable.ts). The direct path has
 * every sound before its reveal: that is the start of a flight.
 */
import { createAudioEngine, type GameAudioEngine } from '@/audio';
import type { GameCore } from '../gamePart';

export interface GameSound {
  readonly audio: GameAudioEngine;
  start(): Promise<void>;
  /** The page's gestures no longer reach the engine. */
  unlisten(): void;
}

export function createGameSound({ deps }: GameCore): GameSound {
  const { loading, reportError } = deps;
  const audio = createAudioEngine({ onError: reportError });
  deps.sound.attach(audio);
  // Every real gesture resumes the context (cheap while it runs; it is also when a lost device comes back).
  const resume = (): void => void audio.resume();
  window.addEventListener('keydown', resume, true);
  window.addEventListener('pointerdown', resume, true);
  return {
    audio,
    async start() {
      loading.watch('audio', () => {
        const p = audio.probe();
        return { detail: 'sound assets decoded', done: p.assetsLoaded, total: p.assetsTotal };
      });
      loading.begin('audio');
      try {
        await audio.init(deps.defs, '/assets/audio');
        if (!deps.menu) await audio.loadRest();
      } catch (e) {
        // The game is silent then, and says so in the errors.
        reportError(`audio: ${e instanceof Error ? e.message : String(e)}`);
      }
      loading.finish('audio');
    },
    unlisten() {
      window.removeEventListener('keydown', resume, true);
      window.removeEventListener('pointerdown', resume, true);
    },
  };
}
