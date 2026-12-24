import { describe, expect, it } from 'vitest';
import { createLabels, keyCap, padPrint } from '@/input/labels';
import { Player } from './player';

describe('what the player is told to press', () => {
  it('is a key at a keyboard, a print on the pad in the hands, a word on the glass', () => {
    const p = new Player().go('rocket', { has: new Set(['abortable']) });
    const labels = createLabels(p.hands, p.pad);
    expect(['stage', 'throttle+', 'pitch', 'holdMode:1', 'view.menu'].map(labels.text)).toEqual(['Space', 'Left Shift', 'S W', '2', 'Esc']);
    p.hold([0.5]).wait(0.1);
    expect(['stage', 'throttle+', 'pitch-', 'view.menu'].map(labels.text)).toEqual(['A', 'RT', 'Left stick ↓', 'Menu']);
    expect(labels.of('abort')).toMatchObject({ text: 'B', hold: true });
    expect(labels.of('holdMode:1')).toBeNull();
    p.tap('stick');
    expect(['stage', 'throttle+', 'yaw-', 'holdMode:1', 'set:throttle=0'].map(labels.text)).toEqual(['Stage', 'Thr ↑', 'Turn ←', 'Pro', 'Thr ↓']);
    expect(labels.of('stage')?.slot).toBe('main');
    expect(labels.of('time.faster')).toMatchObject({ text: 'Faster', slot: 'sheet' });
  });

  it('follows the mode: the lever that was the throttle pushes, and STAGE is not on the glass', () => {
    const p = new Player('touch').go('rocket');
    const labels = createLabels(p.hands);
    p.tap('b').wait(0.1);
    expect(['slideY+', 'throttle+', 'set:throttle=0', 'stage', 'still'].map(labels.text)).toEqual(['Push ↑', '', '', '', 'Stop']);
  });

  it('a pad says what is printed on it', () => {
    expect([padPrint('south', 'playstation'), padPrint('south', 'nintendo'), padPrint('rightTrigger', 'playstation'), padPrint('dpadUp', 'xbox')]).toEqual(['Cross', 'B', 'R2', 'D-pad ↑']);
    const p = new Player().go('jeep');
    p.pad.read([{ index: 3, id: 'DualSense Wireless Controller (Vendor: 054c Product: 0ce6)', connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: [{ pressed: true, value: 1 }] }]);
    p.frame = p.hands.update(p.now, p.place, null);
    expect(createLabels(p.hands, p.pad).text('brake')).toBe('Cross');
  });

  it('what the craft does not have is not spoken of', () => {
    const p = new Player().go('rocket');
    const labels = createLabels(p.hands);
    expect(labels.text('gear')).toBe('');
    p.place = { ...p.place!, has: new Set(['gear']) };
    p.wait(0.1);
    expect(labels.text('gear')).toBe('G');
  });

  it('keys are named as they are printed', () => {
    expect(['KeyW', 'Digit4', 'Numpad4', 'F4', 'Space', 'BracketLeft', 'ArrowUp', 'Escape'].map(keyCap)).toEqual(['W', '4', 'Num 4', 'F4', 'Space', '[', '↑', 'Esc']);
  });
});
