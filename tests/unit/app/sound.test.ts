import { describe, expect, it } from 'vitest';
import { createSoundSettings } from '@/app/sound';

const memory = (): Pick<Storage, 'getItem' | 'setItem'> => {
  const kept = new Map<string, string>();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) };
};
const engine = (): { level: number; setMasterVolume(v: number): void } => ({
  level: -1,
  setMasterVolume(v) {
    this.level = v;
  },
});

describe('volume and mute', () => {
  it('are heard at once and are the same on the next visit', () => {
    const storage = memory();
    const e = engine();
    const s = createSoundSettings(storage);
    s.attach(e);
    expect(e.level).toBe(1);
    s.setVolume(0.5);
    expect(e.level).toBeGreaterThan(0);
    expect(e.level).toBeLessThan(1);
    const half = e.level;
    s.setMuted(true);
    expect(e.level).toBe(0);

    const later = engine();
    const again = createSoundSettings(storage);
    again.attach(later);
    expect(later.level).toBe(0);
    again.setMuted(false);
    expect(later.level).toBe(half);
  });

  it('turning the volume up ends the mute', () => {
    const s = createSoundSettings(memory());
    s.setMuted(true);
    s.setVolume(0.3);
    expect(s.muted()).toBe(false);
  });

  it('a page asked for silence stays silent', () => {
    const e = engine();
    const s = createSoundSettings(memory(), true);
    s.attach(e);
    s.setVolume(1);
    expect(e.level).toBe(0);
  });

  it('a value somebody edited by hand gives the default', () => {
    const storage = memory();
    storage.setItem('fto.sound.v1', '{"volume":"loud"');
    expect(createSoundSettings(storage).volume()).toBe(1);
  });
});
