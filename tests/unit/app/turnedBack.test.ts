/** A launch the player goes back from while it waits above its pad: the seat it had is let go, whatever the menu does next. */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { MenuDeps } from '@/app/menu';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SpawnRequest } from '@/core/contracts/session';
import type { ShellIntent } from '@/shell';
import { createLocalSession } from '@/session';
import { flatTerrain, loadLibrary } from '../session/fixtures';

/** The menu's host is the real one; of the shell (a page of its own) only its intents are played. */
const shell = vi.hoisted(() => ({ intent: null as ((i: unknown) => void) | null }));
vi.mock('@/shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createShell: (deps: { intent(i: unknown): void }) => {
    shell.intent = deps.intent;
    return { transitStatus() {}, left() {}, handOver() {}, update() {}, flightEnded() {}, flyAgain() {}, openFlightMenu() {}, dispose() {}, hooks: () => ({}), machine: { state: () => ({ main: 'hub' }) } };
  },
}));

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
  vi.stubGlobal('window', { innerWidth: 1600, innerHeight: 900 });
});

const free = { x0: 600, y0: 100, x1: 1600, y1: 800 };

/** A shared launch seated and still waiting for the ground under its pad; then the player goes back and does `next`. */
async function goneBack(next: (intent: (i: ShellIntent) => void, request: SpawnRequest) => void): Promise<{ seatsLeft: number; errors: string[] }> {
  const { createMenuHost } = await import('@/app/menu');
  const sim = createLocalSession(defs, 'local-universe', { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }) });
  await sim.ready;
  let seatsLeft = 0;
  const errors: string[] = [];
  const host = createMenuHost({
    canvas: {},
    uiRoot: {},
    defs,
    gpu: { device: { createBuffer: () => ({ destroy() {} }), queue: { writeBuffer() {} } } },
    lobby: sim,
    practice: sim,
    identity: null,
    takeBack() {},
    takeSeat() {},
    seated: () => true,
    leaveSeat: () => void seatsLeft++,
    terrain: () => null,
    renderer: () => ({ exposureInfo: () => ({ ev100: 14, targetEv100: 14 }), setUiScrim() {}, uiScrim: null }),
    input: { context: 'menu', setContext() {}, fullscreen: false },
    boot: () => ({}),
    settings: {},
    cards: {},
    reportError: (m: string) => errors.push(m),
    gates: () => ({ ground: false, models: true }),
    stageArrival: () => ({ vesselsWaiting: 0, partsBuilding: 0, siteBuilding: 0, heightsAsked: 0, heightsAnswered: 0, mapsUnseen: 0, seaIn: true }),
    viewGround: () => ({ wanted: 0, resident: 0, settled: [true], scalesShown: 0, scalesNeeded: 0 }),
    flightCamera: () => null,
    handOver() {},
    autopilotFromPad() {},
    leaveFlight() {},
  } as unknown as MenuDeps);
  const intent = shell.intent as (i: ShellIntent) => void;
  const frames = (seconds: number): void => {
    for (let t = 0; t < seconds; t += 1 / 30) {
      sim.advance(1 / 30);
      host.frame(sim.snapshot(), 1 / 30, 33);
    }
  };
  const scenario = defs.scenarios['lunar-direct']!;
  const site = scenario.site!;
  const request = { vehicleId: scenario.vehicle, site, pad: defs.sites[site]!.pads.find((p) => p.class === 'heavy')!.id, slot: { kind: 'live' }, name: 'Kite' } as SpawnRequest;
  host.viewSettled();
  frames(1);
  intent({ kind: 'transit', request, practice: false, again: false } as ShellIntent);
  const seat = await sim.universe.spawn(request);
  if (!seat.ok) throw new Error(seat.reason);
  intent({ kind: 'spawnAcknowledged', vesselId: seat.vesselId });
  frames(20);
  intent({ kind: 'riseBack', reason: 'back' });
  next(intent, request);
  frames(6);
  sim.dispose();
  return { seatsLeft, errors };
}

describe('going back from a launch that waits above its pad', () => {
  it('lets the seat go when the pad list is drawn at once, as the menu does', async () => {
    expect(await goneBack((intent, r) => intent({ kind: 'frame', screen: 'deploy/pad', subject: 'site', vehicleId: r.vehicleId, siteId: r.site, padId: null, exploded: false, quiet: false, free } as unknown as ShellIntent))).toEqual({ seatsLeft: 1, errors: [] });
  });

  it('lets the seat go before a Practice flight that is started while the view still rises', async () => {
    expect(await goneBack((intent, request) => intent({ kind: 'transit', request, practice: true, again: false } as ShellIntent))).toEqual({ seatsLeft: 1, errors: [] });
  });
});
