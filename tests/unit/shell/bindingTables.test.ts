/**
 * The keys of the menu and of the way to the pad: none that the browser keeps, none bound to two actions, and one for
 * every action.
 */
import { describe, expect, it } from 'vitest';
import { contextActionOf, keysOfAction, MENU_ACTIONS, MENU_BINDINGS, TRANSIT_ACTIONS, TRANSIT_BINDINGS, validateContextTable } from '@/input/contexts';

describe('input context tables', () => {
  it('the menu table is valid: no reserved key or modifier, no conflict, every action has a key', () => {
    expect(validateContextTable(MENU_BINDINGS, MENU_ACTIONS)).toEqual([]);
  });

  it('the transit table is valid', () => {
    expect(validateContextTable(TRANSIT_BINDINGS, TRANSIT_ACTIONS)).toEqual([]);
  });

  it('a validation catches each kind of problem', () => {
    const actions = ['transit:skip', 'transit:back'] as const;
    expect(validateContextTable([{ code: 'ControlLeft', action: 'transit:skip' }, { code: 'Escape', action: 'transit:back' }], actions)).toHaveLength(1);
    expect(validateContextTable([{ code: 'Space', action: 'transit:skip' }, { code: 'Space', action: 'transit:back' }], actions)).toHaveLength(1);
    expect(validateContextTable([{ code: 'Space', action: 'transit:skip' }], actions)).toEqual(['transit:back has no key']);
  });

  it('a press with Control, Alt or Meta held is never a context action (the browser keeps its chords)', () => {
    const none = { ctrl: false, alt: false, meta: false };
    expect(contextActionOf(MENU_BINDINGS, 'KeyW', none)).toBe('menu:up');
    expect(contextActionOf(MENU_BINDINGS, 'KeyW', { ...none, ctrl: true })).toBeNull();
    expect(contextActionOf(MENU_BINDINGS, 'KeyR', { ...none, meta: true })).toBeNull();
    expect(contextActionOf(MENU_BINDINGS, 'Escape', { ...none, alt: true })).toBeNull();
    expect(contextActionOf(TRANSIT_BINDINGS, 'Space', none)).toBe('transit:skip');
    expect(contextActionOf(TRANSIT_BINDINGS, 'KeyW', none)).toBeNull();
  });

  it('menu-back and activate are reachable from more than one key (Esc is taken by the browser outside the keyboard lock)', () => {
    expect(keysOfAction(MENU_BINDINGS, 'menu:back')).toEqual(['Escape', 'Backspace']);
    expect(keysOfAction(MENU_BINDINGS, 'menu:activate').length).toBeGreaterThan(1);
    expect(keysOfAction(TRANSIT_BINDINGS, 'transit:back')).toContain('Backspace');
  });
});
