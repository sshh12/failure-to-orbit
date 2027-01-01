import { describe, expect, it } from 'vitest';
import { GLASS, middle, Player, REACH } from './player';

/** Seeded, so that a trembling thumb trembles the same way in every run. */
function trembling(seed: number): () => number {
  let s = seed;
  const next = (): number => (s = (s * 16807) % 2147483647) / 2147483647;
  return () => Math.sqrt(-2 * Math.log(next())) * Math.cos(2 * Math.PI * next());
}

describe('two thumbs on a phone', () => {
  it('turn, power and STAGE arrive together', () => {
    const p = new Player('touch').go('rocket').wait(1.1);
    p.finger(1, 'stick').drag(1, -50, 0).wait(0.2);
    p.finger(2, 'lever');
    for (let i = 0; i < 9; i++) p.drag(2, 0, 10).wait(1 / 60);
    p.finger(3, 'main').wait(0.05);
    expect(p.fired()).toEqual([]);
    p.lift(3).wait(1 / 60);
    expect(p.fired()).toEqual(['stage']);
    expect(p.value('yaw')).toBeLessThan(-0.7);
    expect(p.value('throttle')).toBeCloseTo(0.5, 1);
    expect(p.frame.device).toBe('touch');
  });

  it('a finger the browser takes away in a turn lets the ship go straight, keeps the throttle and fires nothing', () => {
    const p = new Player('touch').go('rocket').wait(1.1);
    p.finger(1, 'stick').drag(1, 50, 20).finger(2, 'lever').drag(2, 0, 120).finger(3, 'main').wait(0.1);
    const throttle = p.value('throttle');
    expect(throttle).toBeGreaterThan(0.6);
    p.touch.loseAll();
    p.wait(0.1);
    expect([p.value('yaw'), p.value('pitch'), p.value('throttle')]).toEqual([0, 0, throttle]);
    expect(p.fired()).toEqual([]);
  });

  it('sliding off STAGE takes the press back', () => {
    const p = new Player('touch').go('rocket').wait(1.1);
    p.finger(1, 'main').wait(0.1).drag(1, 0, 90).lift(1).wait(0.1);
    expect(p.fired()).toEqual([]);
    p.tap('main');
    expect(p.fired()).toEqual(['stage']);
  });

  /** Samples: control ticks at which the hand differs from the last one, as the session sends them. */
  const samplesOf = (p: Player, id: number, at: { x: number; y: number }, seconds: number): number => {
    const noise = trembling(7);
    let last = JSON.stringify(p.frame.values);
    let samples = 0;
    let frame = 0;
    p.wait(seconds, () => {
      p.touch.move(id, at.x + 0.3 * noise(), at.y + 0.3 * noise());
      if (++frame % 2 !== 0) return;
      const now = JSON.stringify(p.frame.values);
      if (now !== last) samples++;
      last = now;
    });
    return samples;
  };

  it.each([
    ['a stick held aslant', 'rocket', 'stick', 30, 25],
    ['a stick held near its middle', 'jeep', 'stick', 5, 2],
    ['a lever', 'rocket', 'lever', 0, 40],
    ['a finger resting on the view while walking', 'body', { x: 500, y: 150 }, 40, 0],
  ] as const)('a thumb that trembles for a minute on %s sends under two samples a second', (_, place, at, right, up) => {
    const p = new Player('touch').go(place).wait(1.1);
    const from = typeof at === 'string' ? middle(at) : at;
    p.finger(1, at).drag(1, right, up).wait(0.5);
    const samples = samplesOf(p, 1, { x: from.x + right, y: from.y - up }, 60);
    expect(samples / 60).toBeLessThan(2);
  });

  /** A phone held upright: the ground of the stick begins at the very edge of the glass. */
  const upright = (p: Player): void =>
    p.touch.layout(393, 852, [
      { slot: 'stick', kind: 'stick', x: 76, y: 748, w: 112, h: 112, zone: { x: 0, y: 56, w: 177, h: 796 } },
      { slot: 'lever', kind: 'springLever', x: 361, y: 702, w: 56, h: 212 },
    ]);

  it.each([[10, 0], [15, 0], [40, 0], [70, 0], [120, 0], [76, 837]] as const)('a thumb that lands near the edge (%s, %s) steers nothing yet, and reaches full to every side', (x, y) => {
    for (const [right, up, channel, full] of [[-1, 0, 'steer', -1], [1, 0, 'steer', 1], [0, 1, 'drive', 1], [0, -1, 'drive', -1]] as const) {
      const p = new Player('touch').go('jeep');
      upright(p);
      const at = { x, y: y || 700 };
      p.finger(1, at).wait(0.1);
      expect(p.frame.values).toEqual([0, 0, 0]);
      // Its picture is where it is measured from.
      expect(p.touch.grips[0]).toMatchObject({ x: at.x, y: at.y, fingerX: at.x, fingerY: at.y });
      for (let i = 0; i < 70; i++) if (at.x + right * i >= 0 && at.y - up * i <= 852) p.touch.move(1, at.x + right * i, at.y - up * i);
      p.wait(0.1);
      expect(p.value(channel)).toBe(full);
    }
  });

  it('a pedal taken low on the glass still brakes fully, and comes back at once', () => {
    const p = new Player('touch').go('jeep');
    upright(p);
    p.finger(1, { x: 361, y: 800 }).drag(1, 0, -52).wait(0.1);
    expect(p.value('drive')).toBe(-1);
    p.drag(1, 0, 26).wait(0.1);
    expect(p.value('drive')).toBeCloseTo(-0.45, 1);
  });

  it('a thumb that trembles near the edge of the glass sends under two samples a second', () => {
    const p = new Player('touch').go('jeep');
    upright(p);
    p.finger(1, { x: 15, y: 700 }).drag(1, -6, 0).wait(0.5);
    expect(samplesOf(p, 1, { x: 9, y: 700 }, 60) / 60).toBeLessThan(2);
  });

  it('a lever is dragged from where the ship has it and never jumps to the thumb', () => {
    const p = new Player('touch').go('rocket', { values: [0.7 * 65535, 0, 0, 0, 0, 0, 0, 0] });
    expect(p.value('throttle')).toBeCloseTo(0.7, 3);
    p.finger(1, { x: middle('lever').x, y: middle('lever').y + 90 }).wait(0.2);
    expect(p.value('throttle')).toBeCloseTo(0.7, 3);
    p.drag(1, 0, -45).wait(0.1);
    expect(p.value('throttle')).toBeCloseTo(0.45, 1);
  });

  it('a lever moves five times as finely with the thumb beside it', () => {
    const p = new Player('touch').go('rocket');
    p.finger(1, 'lever').drag(1, 0, 90).wait(0.1);
    const coarse = p.value('throttle');
    p.drag(1, -80, 0).wait(0.1);
    const before = p.value('throttle');
    p.drag(1, 0, 50).wait(0.1);
    expect(p.value('throttle') - before).toBeCloseTo((coarse * 50) / 90 / 5, 2);
  });

  it('the thumb at the rim runs, and goes on running once it was far beyond', () => {
    const p = new Player('touch').go('body');
    const RUN = 2;
    p.finger(1, 'stick').drag(1, 0, 30).wait(0.1);
    expect(p.value('buttons') & RUN).toBe(0);
    p.drag(1, 0, 24).wait(0.1);
    expect(p.value('buttons') & RUN).toBe(RUN);
    p.drag(1, 0, -24).wait(0.1);
    expect(p.value('buttons') & RUN).toBe(0);
    p.drag(1, 0, 80).wait(0.1).drag(1, 0, -40).wait(0.1);
    expect(p.value('buttons') & RUN).toBe(RUN);
    p.lift(1).wait(0.1);
    expect(p.frame.values.slice(0, 3)).toEqual([0, 0, 0]);
    expect(p.value('buttons')).toBe(0);
  });

  it('a held direction is chosen by press, slide and lift, or by two taps', () => {
    const p = new Player('touch').go('rocket');
    const { x, y } = middle('a');
    p.finger(1, 'a').wait(0.1).drag(1, 70, 0).wait(0.1);
    expect(p.touch.ring?.at).toBe(1);
    p.lift(1).wait(0.1);
    expect(p.fired()).toEqual(['holdMode 1']);
    p.tap('a');
    expect(p.touch.ring).not.toBeNull();
    p.tap({ x: x - 70, y });
    expect(p.fired()).toEqual(['holdMode 3']);
    expect(p.touch.ring).toBeNull();
    // Opened and left alone: the next touch elsewhere does what it came for.
    p.tap('a').finger(1, 'stick').drag(1, 40, 0).wait(0.1);
    expect(p.value('yaw')).toBeGreaterThan(0.4);
    expect(p.fired()).toEqual([]);
  });

  it('one finger that taps clicks on what lies there; two that tap together, and one the system takes away, do not', () => {
    const p = new Player('touch').go('rocket');
    const [here, there] = [{ x: 450, y: 130 }, { x: 520, y: 130 }];
    p.finger(1, here).wait(0.05).lift(1).wait(1 / 60);
    expect(p.frame.pointer).toMatchObject({ x: 450, y: 130, released: true });
    p.wait(1).finger(1, here).wait(0.02).finger(2, there).wait(0.05).lift(1).wait(1 / 60);
    expect(p.frame.pointer.released).toBe(false);
    p.lift(2).wait(1 / 60);
    expect(p.frame.pointer.released).toBe(false);
    p.wait(1).finger(1, here).wait(0.05);
    p.touch.lose(1);
    p.wait(1 / 60);
    expect(p.frame.pointer.released).toBe(false);
  });

  it('two fingers: a tap changes the view, a pinch the distance, a twist on the ball rolls', () => {
    const p = new Player('touch').go('rocket');
    p.finger(1, { x: 450, y: 130 }).finger(2, { x: 520, y: 130 }).wait(0.1).lift(1).lift(2).wait(0.05);
    expect(p.page).toEqual(['view.next']);
    p.finger(1, { x: 450, y: 130 }).finger(2, { x: 520, y: 130 }).wait(0.05);
    let zoom = 1;
    p.drag(1, -35, 0).drag(2, 35, 0).wait(1 / 60);
    zoom *= p.frame.look.zoom;
    expect(zoom).toBeCloseTo(0.5, 1);
    p.lift(1).lift(2).wait(0.5);
    p.finger(1, { x: 418, y: 260 }).wait(0.05).drag(1, 30, -10).wait(0.05).drag(1, 10, -30).wait(0.05);
    expect(p.value('roll')).toBeGreaterThan(0.5);
    p.lift(1).wait(0.05);
    expect(p.value('roll')).toBe(0);
  });

  it('steering a jeep across does not press its pedal, and the pedal has the last word over the stick', () => {
    const p = new Player('touch').go('jeep');
    p.finger(1, 'stick').drag(1, 50, 14).wait(0.1);
    expect(p.value('steer')).toBeGreaterThan(0.8);
    expect(p.value('drive')).toBe(0);
    p.drag(1, -10, 30).wait(0.1);
    expect(p.value('drive')).toBeGreaterThan(0.5);
    p.finger(2, 'lever').drag(2, 0, -100).wait(0.1);
    expect(p.value('drive')).toBe(-1);
    p.lift(2).wait(0.1);
    expect(p.value('drive')).toBeGreaterThan(0.5);
  });
});

describe('a lever that springs back', () => {
  const { x, y } = middle('lever');

  it('is pushed by where the thumb comes down, for its ends say what they do, and rests at the middle', () => {
    const p = new Player('touch').go('jeep');
    p.finger(1, { x, y: y + REACH }).wait(0.1);
    expect(p.value('drive')).toBe(-1);
    p.drag(1, 0, REACH).wait(0.1);
    expect(p.value('drive')).toBe(0);
    p.drag(1, 0, REACH / 2).wait(0.1);
    expect(p.value('drive')).toBeCloseTo(0.43, 1);
    p.lift(1).wait(0.1);
    expect(p.value('drive')).toBe(0);
  });

  it('pushes nothing by lying elsewhere all at once under the thumb, nor for who has just sat down with the thumb on it', () => {
    const p = new Player('touch').go('jeep');
    p.finger(1, 'lever').wait(0.1);
    p.touch.layout(GLASS.width, GLASS.height, [{ slot: 'lever', kind: 'springLever', x, y: y - 60, w: 56, h: 212, reach: REACH }]);
    p.wait(0.1);
    expect(p.value('drive')).toBe(0);
    p.drag(1, 0, 90).wait(0.1);
    expect(p.value('drive')).toBeGreaterThan(0.5);

    p.go('jeep').wait(0.1);
    expect(p.value('drive')).toBe(0);
    p.lift(1).finger(1, { x, y: y - REACH }).wait(0.1);
    expect(p.value('drive')).toBe(1);
  });
});

describe('keys, pad and thumb on one axis', () => {
  it('are never added: the last one moved has it, and the other gets it back when that one rests', () => {
    const p = new Player().go('rocket');
    p.hold([0.7]).wait(0.1);
    const byStick = p.value('yaw');
    expect(byStick).toBeGreaterThan(0.4);
    p.keyDown('KeyD').wait(0.1);
    expect(p.value('yaw')).toBe(1);
    p.keyUp('KeyD').wait(0.1).keyDown('KeyA').wait(0.1);
    expect(p.value('yaw')).toBe(-1);
    p.hold([0.9]).wait(0.1);
    expect(p.value('yaw')).toBeGreaterThan(0.7);
    p.hold([0.05]).wait(0.1);
    expect(p.value('yaw')).toBe(-1);
    p.keyUp('KeyA').wait(0.1);
    expect(p.value('yaw')).toBe(0);
  });

  it('both keys of an axis together are nothing', () => {
    const p = new Player().go('rocket').keyDown('KeyW', 'KeyS').wait(0.1);
    expect(p.value('pitch')).toBe(0);
    p.keyUp('KeyW').wait(0.1);
    expect(p.value('pitch')).toBe(1);
  });

  it('a wheel turned by a key takes its time to full and back', () => {
    const p = new Player().go('jeep').keyDown('KeyD').wait(0.175);
    expect(p.value('steer')).toBeGreaterThan(0.4);
    expect(p.value('steer')).toBeLessThan(0.65);
    p.wait(0.3);
    expect(p.value('steer')).toBe(1);
    p.keyUp('KeyD').wait(0.1);
    expect(p.value('steer')).toBeLessThan(0.65);
    p.wait(0.2);
    expect(p.value('steer')).toBe(0);
  });

  it('a tap shorter than a frame still jumps', () => {
    const p = new Player().go('body').keyDown('Space').keyUp('Space').wait(1 / 60);
    expect(p.value('buttons')).toBe(1);
    p.wait(0.1);
    expect(p.value('buttons')).toBe(0);
    p.person = { mode: 'float', pitch: 0 };
    p.wait(0.1).lay();
    p.finger(1, 'edge2').lift(1).wait(1 / 60);
    expect(p.value('moveZ')).toBe(-1);
    p.wait(0.1);
    expect(p.value('moveZ')).toBe(0);
  });

  it('a pad that is unplugged lets go of the stick and leaves the throttle', () => {
    const p = new Player().go('rocket').hold([0.8], 7).wait(1);
    expect(p.value('throttle')).toBeCloseTo(0.5, 1);
    const throttle = p.value('throttle');
    p.stick = null;
    p.wait(0.2);
    expect(p.value('yaw')).toBe(0);
    expect(p.value('throttle')).toBeCloseTo(throttle, 2);
  });
});

describe('an assist holds the ship', () => {
  it('a brush of the glass takes nothing from it, a clear push does, and then small ones count too', () => {
    const p = new Player('touch').go('rocket', { drivers: ['hand', 'assist', 'assist'] });
    p.finger(1, 'stick').drag(1, 12, 0).wait(1);
    expect(p.value('yaw')).toBe(0);
    p.drag(1, 25, 0).wait(0.2);
    expect(p.value('yaw')).toBeGreaterThan(0.3);
    p.drag(1, -25, 0).wait(0.2);
    expect(p.value('yaw')).toBeGreaterThan(0.02);
    p.lift(1).wait(0.2).finger(1, 'stick').drag(1, 12, 0).wait(0.5);
    expect(p.value('yaw')).toBe(0);
  });

  it('a key takes the axis at once', () => {
    const p = new Player().go('jeep', { drivers: ['plan', 'plan'] }).keyDown('KeyA').wait(0.05);
    expect(p.value('steer')).toBeLessThan(-0.05);
  });

  it('a lever the autopilot moves is taken from where it stands then', () => {
    const p = new Player('touch').go('rocket', { drivers: ['plan', 'plan', 'plan'] });
    p.place = { ...p.place!, values: [0.8 * 65535, 0, 0, 0, 0, 0, 0, 0] };
    p.wait(0.1).finger(1, 'lever').drag(1, 0, -36).wait(0.1);
    expect(p.value('throttle')).toBeCloseTo(0.6, 1);
  });
});

describe('a plan moves the throttle', () => {
  const FULL = 65535;
  const asked = (p: Player, share: number, drivers = p.place!.drivers): void => void (p.place = { ...p.place!, drivers, values: [Math.round(share * FULL), 0, 0, 0, 0, 0, 0, 0] });
  const flown = (first: 'keys' | 'pad' | 'touch' = 'keys'): Player => new Player(first).go('rocket', { drivers: ['plan', 'plan', 'plan', 'hand'] }).wait(1.1);

  it('and a player who touches nothing says nothing, however long', () => {
    const p = flown();
    const before = p.frame.values;
    let t = 0;
    p.wait(10, () => {
      asked(p, 0.6 + 0.3 * Math.sin((t += 1 / 60)));
      expect(p.frame.values).toEqual(before);
    });
    expect(p.frame.takes).toEqual([]);
  });

  it('a brush of the lever leaves it alone, a clear push takes it from where it stands', () => {
    const p = flown('touch');
    p.finger(1, 'lever').wait(1, () => asked(p, 0.8));
    p.drag(1, 0, -6).wait(0.3);
    expect(p.value('throttle')).toBe(0);
    p.drag(1, 0, -30);
    const takes: string[] = [];
    p.wait(0.2, () => takes.push(...p.frame.takes));
    expect(takes).toEqual(['power']);
    expect(p.value('throttle')).toBeCloseTo(0.6, 1);
  });

  it('a trigger takes it with a clear pull, a key at once', () => {
    const pad = flown('pad');
    asked(pad, 0.8);
    pad.wait(0.1).hold([], 6).wait(0.05);
    expect(pad.value('throttle')).toBe(0);
    pad.wait(0.2);
    expect(pad.value('throttle')).toBeCloseTo(0.68, 1);
    const keys = flown();
    asked(keys, 0.8);
    keys.wait(0.1).keyDown('KeyZ').wait(0.05);
    expect(keys.value('throttle')).toBeCloseTo(0.78, 1);
  });

  it('when it lets go the throttle stays where it left it, and what the hand has taken stays the hand\'s', () => {
    const p = flown();
    asked(p, 0.7);
    p.wait(1);
    for (const next of ['assist', 'hand'] as const) {
      asked(p, 0.7, [next, 'hand', 'hand', 'hand']);
      p.wait(0.1);
      expect(p.value('throttle')).toBeCloseTo(0.7, 3);
    }
    const q = flown();
    asked(q, 0.7);
    q.wait(1).keyDown('KeyZ').wait(0.4).keyUp('KeyZ');
    const mine = q.value('throttle');
    expect(mine).toBeCloseTo(0.5, 1);
    // The answer of the server is still that of a moment ago.
    asked(q, 0.7, ['hand', 'plan', 'plan', 'hand']);
    q.wait(1);
    expect(q.value('throttle')).toBe(mine);
  });

  it('an autopilot that is switched on takes the lever as it was, though it moves it at once', () => {
    const p = new Player().go('rocket').wait(0.1).keyDown('ShiftLeft').wait(0.6).keyUp('ShiftLeft').wait(1);
    const mine = p.value('throttle');
    expect(mine).toBeGreaterThan(0.25);
    asked(p, 0.9, ['plan', 'plan', 'plan', 'hand']);
    p.wait(1);
    expect(p.value('throttle')).toBe(mine);
  });

  it('an assist that comes and goes between two pushes does not make the lever stick', () => {
    const p = new Player('touch').go('rocket').finger(1, 'lever').wait(0.1);
    let i = 0;
    let last = p.value('throttle');
    p.wait(1.5, () => {
      const now = p.value('throttle');
      if (i > 3) expect(now - last).toBeGreaterThan(0.004);
      last = now;
      asked(p, now, [Math.floor(i++ / 10) % 2 ? 'assist' : 'hand', 'assist', 'assist', 'hand']);
      p.drag(1, 0, 1);
    });
    expect(last).toBeCloseTo(0.49, 1);
  });

  it('a lever an assist moves is left to it as well, until it is pushed', () => {
    const p = new Player('touch').go('rocket', { drivers: ['assist', 'assist', 'assist', 'hand'] }).wait(0.1);
    let t = 0;
    p.wait(5, () => {
      const put = p.place!.values[0]! / 65535;
      if (t > 1 / 60) expect(p.value('throttle')).toBeCloseTo(put, 4);
      expect(p.frame.takes).toEqual([]);
      asked(p, 0.6 + 0.3 * Math.sin((t += 1 / 60)));
    });
    asked(p, 0.8);
    p.wait(0.1).finger(1, 'lever').drag(1, 0, -5).wait(0.1);
    expect(p.frame.takes).toEqual([]);
    expect(p.value('throttle')).toBeCloseTo(0.8, 4);
    p.drag(1, 0, -13).wait(0.1);
    expect(p.value('throttle')).toBeCloseTo(0.7, 1);
  });

  it('a press for full power is a move even where the hand had left the lever at full before an assist took it back', () => {
    const p = new Player().go('rocket').wait(0.1).keyDown('KeyC').wait(0.1).keyUp('KeyC').wait(1);
    expect(p.value('throttle')).toBe(1);
    asked(p, 0.2, ['assist', 'assist', 'assist', 'hand']);
    p.wait(1);
    const before = p.value('throttle');
    p.keyDown('KeyC').wait(0.1);
    expect([before, p.value('throttle')]).toEqual([expect.closeTo(0.2, 3), 1]);
  });

  it('cutting the engine is heard even where the hand had left the throttle at 0', () => {
    const p = flown();
    asked(p, 0.7);
    p.wait(1).keyDown('KeyX').wait(1 / 60);
    expect(p.frame.takes).toEqual(['power']);
    p.keyUp('KeyX').wait(1 / 60);
    expect(p.frame.takes).toEqual([]);
  });
});

describe('the menu takes the page', () => {
  const menu = (p: Player, seconds: number, meanwhile?: () => void): Player => {
    const place = p.place;
    p.place = null;
    p.wait(seconds / 2);
    meanwhile?.();
    p.wait(seconds / 2);
    p.place = place;
    return p;
  };

  it('and the ship is let go: no turn goes on under it, the throttle stays', () => {
    const p = new Player().go('rocket').wait(1.1).keyDown('KeyS', 'ShiftLeft').wait(1);
    const throttle = p.frame.values[0];
    expect(throttle).toBeGreaterThan(30000);
    expect(p.value('pitch')).toBe(1);
    menu(p, 0.5, () => {
      expect(p.frame.values).toEqual([throttle, 0, 0, 0, 0, 0, 0, 0]);
      expect(p.hands.letGo()).toEqual(p.frame.values);
      expect(p.hands.wants('KeyS')).toBe(false);
    }).wait(0.5);
    // Held all the time: they count when they are pressed anew.
    expect(p.frame.values).toEqual([throttle, 0, 0, 0, 0, 0, 0, 0]);
    p.keyUp('KeyS').wait(0.05).keyDown('KeyS').wait(0.05);
    expect(p.value('pitch')).toBe(1);
  });

  it('a thumb and a stick that were pushed begin anew after it', () => {
    const p = new Player('touch').go('jeep').finger(1, 'stick').drag(1, 54, 0).wait(0.1);
    expect(p.value('steer')).toBeGreaterThan(0.8);
    menu(p, 0.2, () => expect(p.frame.values).toEqual([0, 0, 0])).wait(0.2);
    expect(p.value('steer')).toBe(0);
    p.drag(1, -40, 0).wait(0.1);
    expect(p.value('steer')).toBeLessThan(-0.5);
    const q = new Player('pad').go('jeep').hold([0.9]).wait(0.1);
    menu(q, 0.2, () => expect(q.frame.values).toEqual([0, 0, 0])).wait(0.2);
    expect(q.value('steer')).toBe(0);
    q.hold([]).wait(0.05).hold([0.9]).wait(0.05);
    expect(q.value('steer')).toBeGreaterThan(0.7);
  });

  it('who slides in to dock slides on after it, and can abort at once', () => {
    const p = new Player().go('rocket', { has: new Set(['abortable']) }).wait(5).tapKey('Insert');
    expect(p.frame.mode).toBe('slide');
    menu(p, 0.5).wait(0.1);
    expect(p.frame.mode).toBe('slide');
    p.keyDown('Backspace').wait(0.7);
    expect(p.fired()).toEqual(['abort']);
    p.tapKey('Space');
    expect(p.fired()).toEqual(['stage']);
  });

  it('one press before it and one after it are not the two presses of an abort', () => {
    const p = new Player().go('rocket', { has: new Set(['abortable']) }).wait(1.1).tapKey('Backspace');
    menu(p, 0.5).wait(0.1).tapKey('Backspace').wait(0.1);
    expect(p.fired()).toEqual([]);
  });

  it('a throttle that somebody else moved meanwhile is taken from there', () => {
    const p = new Player().go('rocket').hold([], 7).wait(1).hold([]).wait(0.1);
    expect(p.value('throttle')).toBeGreaterThan(0.4);
    menu(p, 0.5);
    p.place = { ...p.place!, values: [6554, 0, 0, 0, 0, 0, 0, 0] };
    p.wait(0.1);
    expect(p.value('throttle')).toBeCloseTo(0.1, 2);
  });

  it('a key of the last place that was let go in it counts at its next press', () => {
    const p = new Player().go('body').keyDown('KeyD').wait(0.2).go('rocket').wait(0.2);
    menu(p, 0.2, () => p.keyUp('KeyD')).wait(0.1);
    p.keyDown('KeyD').wait(0.1);
    expect(p.value('yaw')).toBe(1);
  });

  it('a button of the mouse still down from the menu does not turn the view', () => {
    const p = new Player().go('rocket').wait(0.1);
    p.mouse.buttons(1, false);
    p.wait(0.1);
    menu(p, 0.2);
    p.mouse.move(50, 0, 50, 0, false);
    p.wait(1 / 60);
    expect(p.frame.look.yaw).toBe(0);
    p.mouse.buttons(0, false);
    p.wait(0.05).mouse.buttons(1, false);
    p.mouse.move(90, 0, 40, 0, false);
    p.wait(1 / 60);
    expect(p.frame.look.yaw).toBeGreaterThan(0);
  });
});

describe('from one place to the next', () => {
  it('a thumb still down has its middle there, and steers once it moves', () => {
    const p = new Player('touch').go('body');
    p.finger(1, 'stick').drag(1, 0, 50).wait(0.2);
    expect(p.value('moveY')).toBeGreaterThan(0.7);
    p.go('jeep').wait(0.5);
    expect(p.frame.values).toEqual([0, 0, 0]);
    p.drag(1, 45, 0).wait(0.1);
    expect(p.value('steer')).toBeGreaterThan(0.6);
  });

  it('a key held on foot does not steer the ship; it counts after it was let go', () => {
    const p = new Player().go('body').keyDown('KeyD', 'ShiftLeft').wait(0.2);
    p.go('rocket').wait(0.5);
    expect([p.value('yaw'), p.value('throttle')]).toEqual([0, 0]);
    p.keyUp('KeyD').wait(0.05).keyDown('KeyD').wait(0.05);
    expect(p.value('yaw')).toBe(1);
  });

  it('who walks up to a jeep that stands, forward held, drives off', () => {
    const p = new Player().go('body').keyDown('KeyW', 'Space').wait(0.2).go('jeep', { atRest: true }).wait(0.4);
    expect(p.value('drive')).toBe(1);
    expect(p.value('brake')).toBe(0);
  });

  it('a trigger counts after it was let go', () => {
    const p = new Player('pad').go('body').hold([0, 0], 7).wait(0.2).go('rocket').wait(0.5);
    expect(p.value('throttle')).toBe(0);
    p.hold([]).wait(0.1).hold([], 7).wait(0.5);
    expect(p.value('throttle')).toBeGreaterThan(0.2);
  });

  it('STAGE and abort are dead for the first second, Use is not', () => {
    const p = new Player().go('rocket', { has: new Set(['abortable']) }).wait(0.5);
    p.tapKey('Space').tapKey('KeyF').keyDown('Backspace').wait(0.8).keyUp('Backspace').wait(0.1);
    expect(p.fired()).toEqual(['use']);
    p.tapKey('Space');
    expect(p.fired()).toEqual(['stage']);
  });

  it('the same thumb and keys slide the ship in the other mode, from nothing', () => {
    const p = new Player('touch').go('rocket').wait(1.1);
    p.finger(1, 'stick').drag(1, 50, 0).wait(0.1).tap('b').wait(0.05);
    p.lay();
    expect(p.frame.mode).toBe('slide');
    expect(p.page).toContain('mode.next');
    p.wait(0.2);
    expect([p.value('yaw'), p.value('slideX')]).toEqual([0, 0]);
    p.drag(1, 45, 0).wait(0.1);
    expect(p.value('yaw')).toBe(0);
    expect(p.value('slideX')).toBeGreaterThan(0.6);
    // The lever pushes now and springs back; the throttle stays where it was.
    p.finger(2, 'lever').drag(2, 0, 100).wait(0.1);
    expect([p.value('slideY'), p.value('throttle')]).toEqual([1, 0]);
    p.lift(2).wait(0.1);
    expect(p.value('slideY')).toBe(0);
    // STOP: the thumb that still pushes counts only when it pushes anew.
    p.tap('main').wait(0.2);
    expect(p.value('slideX')).toBe(0);
    p.drag(1, -40, 0).wait(0.1);
    expect(p.value('slideX')).toBeLessThan(-0.5);
  });

  it('who jumps off into weightlessness with the key held does not fly on by it', () => {
    const p = new Player().go('body').keyDown('Space', 'KeyW').wait(0.2);
    p.person = { mode: 'float', pitch: 0 };
    p.wait(0.3);
    expect(p.value('moveZ')).toBe(0);
    expect(p.value('moveY')).toBe(1);
    p.keyUp('Space').wait(0.05).keyDown('Space').wait(0.05);
    expect(p.value('moveZ')).toBe(1);
  });
});

describe('levers with stops and marks', () => {
  it('a rudder held over stops at 15 degrees until the key is pressed again', () => {
    const p = new Player().go('ship').keyDown('KeyD').wait(3);
    expect(p.value('rudder')).toBeCloseTo(0.429, 2);
    p.keyUp('KeyD').wait(0.1).keyDown('KeyD').wait(3).keyUp('KeyD').wait(1);
    expect(p.value('rudder')).toBeCloseTo(0.857, 2);
  });

  it('the bells go one mark a press, and one mark at a time under the thumb', () => {
    const p = new Player().go('ship').tapKey('KeyW').tapKey('KeyW');
    expect(p.value('bells')).toBeCloseTo(0.33, 2);
    p.tapKey('KeyX').tapKey('KeyS');
    expect(p.value('bells')).toBeCloseTo(-0.33, 2);
    p.finger(1, 'lever').drag(1, 0, 60).wait(0.1);
    expect(p.value('bells')).toBeCloseTo(0.33, 2);
  });

  it('two taps on the rudder put it amidships', () => {
    const p = new Player('touch').go('ship').finger(1, 'rudder').drag(1, 60, 0).wait(0.2).lift(1).wait(0.5);
    expect(p.value('rudder')).toBeGreaterThan(0.4);
    p.tap('rudder').tap('rudder');
    expect(p.value('rudder')).toBe(0);
  });

  it('power goes to idle and no further into reverse without a second push', () => {
    const p = new Player().go('jet', { values: [64] }).keyDown('KeyZ').wait(3);
    expect(p.value('power')).toBe(0);
    expect(p.ticks).toBe(1);
    p.keyUp('KeyZ').wait(0.1).keyDown('KeyZ').wait(1);
    expect(p.value('power')).toBeLessThan(-0.4);
    const q = new Player('touch').go('jet', { values: [64] }).finger(1, 'lever');
    q.drag(1, 0, -50).wait(0.1).drag(1, 0, -6).wait(0.1);
    expect(q.value('power')).toBe(0);
    q.drag(1, 0, -40).wait(0.1);
    expect(q.value('power')).toBeLessThan(-0.1);
  });
});

describe('looking', () => {
  const degrees = (steps: number): number => ((((steps + 32768) % 65536) - 32768) * 360) / 65536;

  it('half the width of the glass is half a turn, and no look goes past the zenith', () => {
    const p = new Player('touch').go('body').finger(1, { x: 420, y: 200 });
    for (let i = 0; i < 20; i++) p.drag(1, 10.65, 0).wait(1 / 60);
    expect(degrees(p.value('turn'))).toBeCloseTo(90, -1);
    for (let i = 0; i < 40; i++) p.drag(1, 0, 10).wait(1 / 60);
    expect(degrees(p.value('tilt'))).toBeCloseTo(85, 0);
    expect(p.frame.look).toEqual({ yaw: 0, pitch: 0, zoom: 1 });
  });

  it('a mouse the page has taken turns without a button, in a ship it moves the camera by a drag', () => {
    const p = new Player().go('body');
    expect(p.hands.wantsCapture).toBe(true);
    p.mouse.capture(true);
    p.mouse.move(0, 0, 200, 0, false);
    p.wait(1 / 60);
    expect(degrees(p.value('turn'))).toBeCloseTo((200 * 0.0025 * 180) / Math.PI, 1);
    p.mouse.capture(false);
    p.go('rocket');
    expect(p.hands.wantsCapture).toBe(false);
    p.mouse.move(100, 100, 40, 0, false);
    p.wait(1 / 60);
    expect(p.frame.look.yaw).toBe(0);
    p.mouse.buttons(1, false);
    p.mouse.move(140, 100, 40, 10, false);
    p.wait(1 / 60);
    expect(p.frame.look.yaw).toBeCloseTo(0.2, 6);
    expect(p.frame.look.pitch).toBeCloseTo(-0.05, 6);
  });

  it('arrow keys and the right stick look too, and a drag that began on a panel does not', () => {
    const p = new Player().go('rocket').keyDown('ArrowRight').wait(1 / 60);
    expect(p.frame.look.yaw).toBeGreaterThan(0);
    p.keyUp('ArrowRight').wait(0.1).hold([0, 0, 0, -1]).wait(1 / 60);
    expect(p.frame.look.pitch).toBeGreaterThan(0);
    p.hold([]).wait(1 / 60);
    p.mouse.buttons(1, true);
    p.mouse.move(10, 10, 40, 0, false);
    p.wait(1 / 60);
    expect(p.frame.look.yaw).toBe(0);
    p.mouse.move(50, 10, 40, 0, false);
    p.wait(1 / 60);
    expect(p.frame.look.yaw).toBe(0);
    // Let go over the scene it is no click there, and the next drag is the camera's again.
    p.mouse.buttons(0, false);
    p.wait(1 / 60);
    expect(p.frame.pointer).toMatchObject({ released: true, overUi: true });
    p.wait(1 / 60);
    p.mouse.buttons(1, false);
    p.mouse.move(90, 10, 40, 0, true);
    p.wait(1 / 60);
    expect(p.frame.look.yaw).toBeGreaterThan(0);
  });

  it('while the map has the pointer, its fine drag with Shift moves neither view nor throttle', () => {
    const p = new Player().go('rocket');
    p.pointerTaken = true;
    p.keyDown('ShiftLeft');
    p.mouse.buttons(1, false);
    p.mouse.move(100, 100, 50, 0, false);
    p.wait(0.5);
    expect(p.value('throttle')).toBe(0);
    expect(p.frame.look).toEqual({ yaw: 0, pitch: 0, zoom: 1 });
    expect(p.frame.pointer.buttons).toBe(1);
  });

  it('on foot the map gets the mouse back, and moving it there turns nobody', () => {
    const p = new Player().go('body').wait(0.1);
    p.mouse.capture(true);
    p.pointerTaken = true;
    p.mouse.move(0, 0, 200, 50, false);
    p.wait(1 / 60);
    expect(p.hands.wantsCapture).toBe(false);
    expect([p.value('turn'), p.value('tilt')]).toEqual([0, 0]);
    p.pointerTaken = false;
    p.wait(1 / 60);
    expect(p.hands.wantsCapture).toBe(true);
  });

  it('a watcher flies the camera with the same hands', () => {
    const p = new Player().go('watcher').keyDown('KeyD', 'ShiftLeft').wait(1);
    expect(p.frame.view['x']).toBe(1);
    expect(p.frame.view['speed']).toBeCloseTo(0.25, 1);
    expect(p.frame.values).toEqual([]);
    p.tapKey('KeyF');
    expect(p.page).toEqual(['view.focus']);
  });
});

describe('acts', () => {
  it('what must be held is held, or pressed twice', () => {
    const p = new Player().go('rocket', { has: new Set(['abortable']) }).wait(1.1);
    p.keyDown('Backspace').wait(0.3);
    expect(p.frame.holding?.act).toBe('abort');
    expect(p.frame.holding?.share).toBeCloseTo(0.5, 1);
    expect(p.fired()).toEqual([]);
    p.wait(0.4);
    expect(p.fired()).toEqual(['abort']);
    p.keyUp('Backspace').wait(5).tapKey('Backspace').wait(1);
    expect(p.fired()).toEqual([]);
    p.tapKey('Backspace');
    expect(p.fired()).toEqual(['abort']);
  });

  it('a short press of what must be held is told as the first of two, however short it was', () => {
    const p = new Player('touch').go('rocket', { has: new Set(['abortable']) }).wait(1.1);
    p.finger(1, 'd').lift(1).wait(1 / 60);
    expect([p.frame.armed, p.fired()]).toEqual(['abort', []]);
    p.wait(1 / 60);
    expect(p.frame.armed).toBeNull();
    p.finger(1, 'd').lift(1).wait(1 / 60);
    expect([p.frame.armed, p.fired()]).toEqual([null, ['abort']]);
    // Both between two frames: it is done, and there is nothing to tell.
    p.wait(5).finger(1, 'd').lift(1).finger(1, 'd').lift(1).wait(1 / 60);
    expect([p.frame.armed, p.fired()]).toEqual([null, ['abort']]);
    // Slid off, the press is taken back.
    p.wait(5).finger(1, 'd').wait(0.1).drag(1, 0, 90).lift(1).wait(1 / 60);
    expect([p.frame.armed, p.fired()]).toEqual([null, []]);
  });

  it('B on the pad cuts the engine; held it aborts, and cutting twice does not', () => {
    const p = new Player('pad').go('rocket', { has: new Set(['abortable']), values: [65535, 0, 0, 0, 0, 0, 0, 0] }).wait(1.1);
    p.hold([], 1).wait(0.1).hold([]).wait(0.2).hold([], 1).wait(0.1).hold([]).wait(0.2);
    expect(p.value('throttle')).toBe(0);
    expect(p.fired()).toEqual([]);
    p.hold([], 1).wait(0.8);
    expect(p.fired()).toEqual(['abort']);
  });

  it('B on the pad cuts the engine at once where there is nothing to abort', () => {
    const p = new Player('pad').go('rocket', { values: [65535, 0, 0, 0, 0, 0, 0, 0] }).wait(1.1).hold([], 1).wait(1 / 60);
    expect(p.value('throttle')).toBe(0);
  });

  it('Menu on the pad opens the menu; held it opens the list of everything else instead', () => {
    const p = new Player('pad').go('rocket').wait(1.1).hold([], 9).wait(0.1).hold([]).wait(0.1);
    expect(p.page).toEqual(['view.menu']);
    p.page = [];
    p.hold([], 9).wait(1).hold([]).wait(0.2);
    expect(p.page).toEqual(['view.sheet']);
  });

  it('Use is held for what the thing offered asks to be held for', () => {
    const p = new Player().go('body', { holds: { use: 0.6 } }).wait(1.1).keyDown('KeyF').wait(0.3);
    expect(p.fired()).toEqual([]);
    p.wait(0.4);
    expect(p.fired()).toEqual(['use']);
    p.place = { ...p.place!, holds: {} };
    p.keyUp('KeyF').wait(0.1).tapKey('KeyF');
    expect(p.fired()).toEqual(['use']);
  });

  it.each(['touch', 'keys'] as const)('Use held (%s) goes on while they lose the ground under their feet', (device) => {
    const p = new Player(device).go('body', { holds: { use: 0.6 } }).wait(1.1);
    if (device === 'touch') p.finger(1, 'use');
    else p.keyDown('KeyF');
    p.wait(0.3);
    p.person = { mode: 'float', pitch: 0 };
    p.wait(0.1).lay();
    p.wait(0.3);
    expect(p.fired()).toEqual(['use']);
  });

  it('a craft without legs has no key for them, and the steady key turns its help off and on', () => {
    const p = new Player().go('rocket').tapKey('KeyG');
    expect(p.fired()).toEqual([]);
    p.place = { ...p.place!, has: new Set(['gear']) };
    p.tapKey('KeyG').tapKey('KeyT');
    p.place = { ...p.place!, level: 'direct' };
    p.tapKey('KeyT').tapKey('Digit3');
    expect(p.fired()).toEqual(['gear', 'assist 0', 'assist 1', 'holdMode 2']);
  });

  it('a button of the page does what its key does', () => {
    const p = new Player().go('rocket', { has: new Set(['gear']) }).wait(1.1);
    p.hands.press('gear');
    p.hands.press('holdMode', 1);
    p.hands.press('time.faster');
    p.hands.press('set:throttle=1');
    p.wait(1 / 60);
    expect(p.fired()).toEqual(['gear', 'holdMode 1']);
    expect(p.page).toEqual(['time.faster']);
    expect(p.value('throttle')).toBe(1);
  });

  it('the strip opens the list of everything else', () => {
    const p = new Player('touch').go('rocket').tap('strip').tap('map');
    expect(p.page).toEqual(['view.sheet', 'view.map']);
  });
});
