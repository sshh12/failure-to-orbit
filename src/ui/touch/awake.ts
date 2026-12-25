/**
 * Keeps the screen on while somebody flies by thumb: in a long stretch of "Hands off" nobody touches the glass, and a phone
 * would go dark. The browser takes it back whenever the page is hidden, and may refuse it (a low battery): then the phone does
 * as its owner has set it.
 */
export interface Awake {
  set(on: boolean): void;
}

export function createAwake(): Awake {
  let on = false;
  let has: WakeLockSentinel | null = null;
  let asking = false;

  const ask = async (): Promise<void> => {
    if (!on || has || asking || document.visibilityState !== 'visible') return;
    asking = true;
    const lock = await navigator.wakeLock?.request('screen').catch(() => null);
    asking = false;
    if (!lock) return;
    if (!on) return void lock.release().catch(() => undefined);
    has = lock;
    lock.addEventListener('release', () => {
      if (has === lock) has = null;
    });
  };
  const seen = (): void => void ask();

  return {
    set(want) {
      if (want === on) return;
      on = want;
      if (on) {
        document.addEventListener('visibilitychange', seen);
        void ask();
        return;
      }
      document.removeEventListener('visibilitychange', seen);
      void has?.release().catch(() => undefined);
      has = null;
    },
  };
}
