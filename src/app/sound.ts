/**
 * The player's volume and mute, kept in this browser and applied to the audio engine once there is one.
 */
import type { SoundHost } from '@/shell';

export const SOUND_PREFS_KEY = 'fto.sound.v1';

export interface SoundSettings extends SoundHost {
  /** The engine that plays from now on. */
  attach(engine: { setMasterVolume(v: number): void }): void;
}

const clamp = (x: number): number => Math.min(1, Math.max(0, x));

/** `silenced`: the page was asked to make no sound (`&mute=1`): nothing the player sets is heard. */
export function createSoundSettings(storage: Pick<Storage, 'getItem' | 'setItem'> | null, silenced = false): SoundSettings {
  let volume = 1;
  let muted = false;
  try {
    const kept: unknown = JSON.parse(storage?.getItem(SOUND_PREFS_KEY) ?? 'null');
    if (typeof kept === 'object' && kept !== null) {
      const k = kept as Record<string, unknown>;
      if (typeof k['volume'] === 'number' && Number.isFinite(k['volume'])) volume = clamp(k['volume']);
      muted = k['muted'] === true;
    }
  } catch {
    // (Nothing readable is stored: the defaults.)
  }
  let engine: { setMasterVolume(v: number): void } | null = null;
  // Loudness is heard on a curve: half the slider is a quarter of the amplitude.
  const apply = (): void => engine?.setMasterVolume(silenced || muted ? 0 : volume * volume);
  const changed = (): void => {
    apply();
    try {
      storage?.setItem(SOUND_PREFS_KEY, JSON.stringify({ volume, muted }));
    } catch {
      // (Not remembered, then.)
    }
  };
  return {
    volume: () => volume,
    muted: () => muted,
    setVolume(v) {
      volume = clamp(v);
      if (volume > 0) muted = false;
      changed();
    },
    setMuted(on) {
      muted = on;
      changed();
    },
    attach(e) {
      engine = e;
      apply();
    },
  };
}
