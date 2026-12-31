/** Another pilot's ship on the map: it and its orbit carry the pilot's callsign, and a click makes it the target. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { PlayerCommands, PointerState } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { TargetRef } from '@/core/contracts/net';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { v3 } from '@/core/math/vec3';
import { DOUBLE_CLICK_MS } from '@/map/constants';
import { MapController } from '@/map/controller';
import { lookAtCamera } from '@/map/testing/camera';

const CSS: [number, number] = [1280, 720];
let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

const pointer = (p: Partial<PointerState>): PointerState => ({ x: 0, y: 0, dx: 0, dy: 0, buttons: 0, pressed: false, released: false, doubleClick: false, wheel: 0, shift: false, ctrl: false, alt: false, overUi: false, ...p });

/** The player's ship and MIRA's: higher and on the far side of the same plane, or at `radius` times the player's own place. */
function map(radius = -1.6) {
  const base = createFakeSim(defs, { scene: 'lowOrbit' }).snapshot();
  const me: VesselSnapshot = { ...base.vessels[0]!, helm: { ...base.vessels[0]!.helm, accountId: 'acc-BOB', callsign: 'BOB' } };
  const body = base.bodies.find((b) => b.id === me.bodyId)!;
  const speed = Math.sign(radius) / Math.sqrt(Math.abs(radius));
  const mira: VesselSnapshot = {
    ...me,
    id: 'mira-ship',
    name: 'Curlew 7',
    crafts: me.crafts.map((c) => ({ ...c, commandPart: 'capsule' })),
    helm: { ...me.helm, accountId: 'acc-MIRA', callsign: 'MIRA' },
    r: v3.scale(me.r, radius),
    v: v3.scale(me.v, speed),
    rRoot: v3.add(body.rRoot, v3.scale(me.r, radius)),
    vRoot: v3.add(body.vRoot, v3.scale(me.v, speed)),
  };
  let target: TargetRef | null = null;
  const W = base.patches.current[0]!.conic.W;
  const camera = lookAtCamera(v3.add(body.rRoot, v3.scale(W, 3e7)), body.rRoot, (50 * Math.PI) / 180, v3.normalize(me.r));
  const clock = { t: 1000 };
  const m = new MapController(defs, { now: () => clock.t });
  m.setActive(true);
  const commands = { setTarget: (ref: TargetRef | null) => ((target = ref), { ok: true }), addNode: () => null } as unknown as PlayerCommands;
  const snapshot = (): SimSnapshot => ({ ...base, vessels: [me, ...base.vessels.slice(1), mira], readouts: { ...base.readouts, target: target ? ({ ref: target, name: 'Curlew 7', closestApproaches: [] } as unknown as SimSnapshot['readouts']['target']) : null } });
  const frame = (p: Partial<PointerState>): ReturnType<MapController['update']> => {
    const s = snapshot();
    const r = m.update(s, camera, commands, pointer(p), CSS);
    m.frame(s, camera, CSS);
    return r;
  };
  frame({});
  return { m, frame, clock, target: () => target, aim: () => ((target = { kind: 'vessel', id: 'mira-ship' }), frame({})), vessel: () => m.currentScene!.vessels.find((v) => v.vesselId === 'mira-ship')!, texts: () => m.frame(snapshot(), camera, CSS)!.texts.flat().map((t) => t.text), wait: (ms: number) => ((clock.t += ms), frame({})) };
}

describe('another pilot on the map', () => {
  it('is named by callsign, and the own ship says "You"', () => {
    const r = map();
    expect(r.texts()).toContain('MIRA');
    expect(r.texts().some((t) => t.startsWith('You · '))).toBe(true);
  });

  it('is named beside the own ship, too close to tell apart, while it is the target', () => {
    const r = map(1.0005);
    expect(r.texts()).not.toContain('MIRA');
    r.aim();
    expect(r.texts()).toEqual(expect.arrayContaining(['MIRA', expect.stringMatching(/^You · /)]));
  });

  it('a target, and a ship of the crew, keep their orbits', () => {
    const r = map();
    const orbit = (): boolean => r.m.currentScene!.lines.some((l) => l.id === 'vessel:mira-ship');
    r.aim();
    expect(orbit()).toBe(true);
    const q = map();
    q.m.setCompany(new Set(['acc-MIRA']));
    q.frame({});
    expect(q.m.currentScene!.lines.some((l) => l.id === 'vessel:mira-ship')).toBe(true);
  });

  it('a click on the ship makes it the target once no second click followed; a double click only looks at it', () => {
    const r = map();
    const { x, y } = r.vessel();
    r.frame({ x, y, pressed: true, released: true });
    expect(r.target()).toBeNull();
    r.wait(DOUBLE_CLICK_MS + 1);
    expect(r.target()).toEqual({ kind: 'vessel', id: 'mira-ship' });

    const q = map();
    q.frame({ x, y, pressed: true, released: true });
    expect(q.frame({ x, y, doubleClick: true }).focus).toEqual({ vesselId: 'mira-ship' });
    q.wait(DOUBLE_CLICK_MS + 1);
    expect(q.target()).toBeNull();
  });

  it('their orbit shows under the pointer, says whose it is, and takes the click as the ship does', () => {
    const r = map();
    const orbit = (): boolean => r.m.currentScene!.lines.some((l) => l.id === 'vessel:mira-ship');
    expect(orbit()).toBe(false);
    const { x, y } = r.vessel();
    r.frame({ x, y });
    expect(orbit()).toBe(true);
    const scene = r.m.currentScene!;
    const line = scene.lines.find((l) => l.id === 'vessel:mira-ship')!;
    const i = line.start + Math.floor(line.count / 4);
    const at = { x: scene.verts.sx[i]!, y: scene.verts.sy[i]! };
    r.frame(at);
    r.clock.t += 1000;
    r.frame(at);
    expect(r.texts()).toEqual(expect.arrayContaining(['Flies Curlew 7', 'Click to target']));
    r.frame({ ...at, pressed: true, released: true });
    r.wait(DOUBLE_CLICK_MS + 1);
    expect(r.target()).toEqual({ kind: 'vessel', id: 'mira-ship' });
  });
});
