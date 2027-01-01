/**
 * The screen of a device in hand goes dark after half a minute without a touch, and a coast is longer than that: while the
 * player is at the controls it is kept lit. The browser lets go of it whenever the page is hidden.
 */
export function createWakeLock(nav: { wakeLock?: Pick<WakeLock, 'request'> } = navigator, doc: Document = document): (on: boolean) => void {
  let wanted = false;
  let asking = false;
  let held: WakeLockSentinel | null = null;
  const settle = (): void => {
    if (!wanted) {
      void held?.release().catch(() => undefined);
      held = null;
      return;
    }
    if (!nav.wakeLock || asking || doc.hidden || (held && !held.released)) return;
    asking = true;
    nav.wakeLock.request('screen').then(
      (got) => {
        asking = false;
        held = got;
        if (!wanted) settle();
      },
      // (Refused with an empty battery, say: the screen goes dark as it would anywhere.)
      () => (asking = false),
    );
  };
  doc.addEventListener('visibilitychange', settle);
  return (on) => {
    wanted = on;
    settle();
  };
}
