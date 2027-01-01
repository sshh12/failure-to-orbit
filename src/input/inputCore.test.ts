import { beforeAll, describe, expect, it } from 'vitest';
import type { ControlProfile } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import { profileOf } from '@/core/defs/controls';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import type { HandPlace } from './hands';
import { createInputCore, type FlightInputFrame, type InputCore } from './inputCore';
import { joinScheme, type Scheme } from './schemes';

const NO_MODS = { shift: false, ctrl: false, alt: false, meta: false };
const FRAME = 1 / 60;

let defs: DefLibrary;
let schemes: Record<string, Scheme>;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  schemes = Object.fromEntries(Object.entries(defs.schemes!).map(([id, s]) => [id, joinScheme(s, defs.schemes!['common']!)]));
});

/** Somebody who has been at a place for a while. */
class AtPage {
  readonly core: InputCore;
  private t = 0;
  private number = 0;
  private place!: HandPlace;

  constructor(profile: string) {
    this.core = createInputCore(schemes['rocket']!);
    this.go(profile);
    this.wait(1.1);
  }

  go(id: string): void {
    const profile: ControlProfile = profileOf(defs, id);
    const groups = new Set(profile.channels.map((c) => c.group)).size;
    this.place = { number: ++this.number, profile, scheme: schemes[profile.scheme]!, values: profile.channels.map(() => 0), drivers: new Array<'hand'>(groups).fill('hand'), level: '', atRest: false, has: new Set() };
  }

  planned(): void {
    this.place = { ...this.place, drivers: this.place.drivers.map(() => 'plan') };
  }

  frame(menu = false): FlightInputFrame {
    return this.core.sample((this.t += FRAME), { place: menu ? null : this.place, person: null });
  }

  wait(seconds: number): FlightInputFrame {
    let f = this.frame();
    for (let t = FRAME; t < seconds; t += FRAME) f = this.frame();
    return f;
  }

  down(code: string): boolean {
    return this.core.keyboard.down(code, false, NO_MODS);
  }

  up(code: string): boolean {
    return this.core.keyboard.up(code);
  }
}

describe('a ship under the hands', () => {
  it('is pitched by its keys, and both of an axis together are nothing', () => {
    const p = new AtPage('rocket');
    p.down('KeyW');
    expect(p.wait(0.5).axes.pitch).toBe(-1);
    p.down('KeyS');
    expect(p.wait(0.5).axes.pitch).toBe(0);
    p.up('KeyW');
    p.up('KeyS');
    expect(p.wait(0.5).axes.pitch).toBe(0);
  });

  it('opens its throttle for as long as the key is down and keeps it there', () => {
    const p = new AtPage('rocket');
    p.down('ShiftLeft');
    p.wait(0.5);
    p.up('ShiftLeft');
    const at = p.frame().lever!;
    expect(at).toBeGreaterThan(0.1);
    expect(p.wait(1).lever).toBeCloseTo(at, 2);
  });

  it('fires a press once, whatever the keyboard repeats', () => {
    const p = new AtPage('rocket');
    p.down('KeyR');
    p.core.keyboard.down('KeyR', true, NO_MODS);
    expect([...p.frame().pressed]).toEqual(['toggleRcs']);
    expect(p.frame().pressed.size).toBe(0);
  });

  it('takes the lever back from a pilot of the page by moving it, and not by cutting it, which may be held back', () => {
    const p = new AtPage('rocket');
    p.planned();
    expect(p.wait(0.5).grabs).toBe(false);
    p.down('KeyX');
    const cut = p.frame();
    expect([cut.grabs, [...cut.pressed]]).toEqual([false, ['throttleCut']]);
    const q = new AtPage('rocket');
    q.planned();
    q.wait(0.5);
    q.down('ShiftLeft');
    expect([1, 2, 3, 4].some(() => q.frame().grabs)).toBe(true);
  });

  it('asks a pilot of the page for the lever with every press of its key, and once however long it is held', () => {
    const p = new AtPage('rocket');
    p.planned();
    p.wait(0.5);
    const grabs = (): number => {
      p.down('KeyZ');
      const held = Array.from({ length: 20 }, () => p.frame().grabs);
      p.up('KeyZ');
      for (let i = 0; i < 5; i++) p.frame();
      return held.filter(Boolean).length;
    };
    expect([grabs(), grabs()]).toEqual([1, 1]);
  });
});

describe('another place under the hands', () => {
  it('gives the ship\'s controls nothing, and the keys their other names', () => {
    const p = new AtPage('rocket');
    expect(p.core.names.key('stage')).toBe('Space');
    p.go('body');
    p.wait(1);
    p.down('KeyW');
    p.down('Space');
    const f = p.wait(0.2);
    expect([f.lever, f.axes.pitch, f.pressed.size]).toEqual([null, 0, 0]);
    expect(f.hands.values.some((v) => v !== 0)).toBe(true);
    expect(p.core.names.key('stage')).toBeNull();
    expect(p.core.names.key('ui:use')).toBe('F');
  });

  it('while the menu is open nothing is flown, and the words stay the place\'s', () => {
    const p = new AtPage('rocket');
    p.core.setShut(true);
    expect(p.down('KeyW')).toBe(false);
    const f = p.frame(true);
    expect([f.lever, f.axes.pitch]).toEqual([null, 0]);
    expect(p.core.names.key('stage')).toBe('Space');
  });

  it('a button on the page does what it says at the next frame, once', () => {
    const p = new AtPage('rocket');
    p.core.trigger('sas:retrograde');
    p.core.trigger('ui:keyHelp');
    const f = p.frame();
    expect([[...f.pressed], [...f.ui]]).toEqual([['sas:retrograde'], ['ui:keyHelp']]);
    expect(p.frame().pressed.size).toBe(0);
  });
});
