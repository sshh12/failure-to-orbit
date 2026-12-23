/**
 * The capability gate's classification tables (frontend-ux 14): fake navigator.gpu objects
 * lacking what the full renderer needs get the lite one; a browser that never answers ends in `deviceFailed`
 * (review finding 2); mobile and iPadOS fixtures get the lite one and a 2-in-1 without its keyboard does not
 * (finding 16); every vendor and architecture name of Dawn's GPU list has its class (finding 5); the key of
 * the stored settings is the adapter alone (finding 4); the gate's copies of the device module's tables are
 * equal to them; the report is the contract's CapabilityReport; the block page's copy per operating system.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CapabilityReport } from '@/core/contracts/net';
import { classifyAdapter, MIN_LIMITS, REQUIRED_FEATURES } from '@/core/gpu/device';
import { GATE_TIMEOUT_MS, runGate, type GateAdapter, type GateEnv } from '@/gate/checks';
import { copyFor, dualGpuStep, loadFailedCopy, safeUrl } from '@/gate/page';
import { adapterKeyOf, browserOf, contextOf, GATE_MIN_LIMITS, GATE_REQUIRED_FEATURES, gateClassify, isMobile, needsKeyboard, osOf, type GateOs, type GateReport, type MobileSignals } from '@/gate/report';

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const CROS_UA = 'Mozilla/5.0 (X11; CrOS x86_64 16181.61.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const desktop: MobileSignals = { userAgent: DESKTOP_UA, uaDataMobile: false, platform: 'Win32', maxTouchPoints: 0, coarsePointer: false, anyFinePointer: true };
const BRANDS = [
  { brand: 'Google Chrome', version: '142' },
  { brand: 'Chromium', version: '142' },
  { brand: 'Not_A Brand', version: '24' },
];

/** A fake adapter of the reference machine, with features or limits taken away. */
function fakeAdapter(o: { without?: string[]; limits?: Record<string, number>; fallback?: boolean; deviceFails?: boolean; vendor?: string; architecture?: string } = {}): GateAdapter & { devices: number; destroyed: number } {
  const features = new Set(['float32-filterable', 'depth-clip-control', 'texture-compression-bc', 'timestamp-query', 'shader-f16'].filter((f) => !(o.without ?? []).includes(f)));
  const limits: Record<string, number> = { ...MIN_LIMITS, maxTextureDimension2D: 16384, ...o.limits } as Record<string, number>;
  const a = {
    devices: 0,
    destroyed: 0,
    features: { has: (n: string) => features.has(n), forEach: (cb: (n: string) => void) => features.forEach((f) => cb(f)) },
    limits,
    info: { vendor: o.vendor ?? 'nvidia', architecture: o.architecture ?? 'blackwell', description: '', isFallbackAdapter: o.fallback ?? false },
    async requestDevice() {
      if (o.deviceFails) throw new Error('out of memory');
      a.devices++;
      return { destroy: () => void a.destroyed++ };
    },
  };
  return a;
}

function env(adapter: GateAdapter | null | 'none', patch: Partial<GateEnv> = {}): GateEnv {
  return {
    mobile: desktop,
    gpu: adapter === 'none' ? undefined : { requestAdapter: async () => adapter },
    brands: BRANDS,
    windowCss: [2560, 1305],
    screenCss: [2560, 1440],
    dpr: 1,
    secureContext: true,
    apis: { offscreenCanvas: true, worker: true, indexedDb: true, webSocket: true, audio: true },
    ...patch,
  };
}

describe('gate checks, in order', () => {
  it('passes on the reference adapter and destroys the device it made', async () => {
    const a = fakeAdapter();
    const r = await runGate(env(a));
    expect(r.report.pass).toBe(true);
    expect(r.report.reason).toBeNull();
    expect(r.report.adapterClass).toBe('discrete');
    expect(r.report.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(r.report.displayPx).toEqual([2560, 1440]);
    expect([a.devices, a.destroyed]).toEqual([1, 1]);
    expect(r.warnings).toEqual([]);
  });
  it('no WebGPU, no adapter, a fallback adapter, a device that fails', async () => {
    expect((await runGate(env('none'))).report.reason).toBe('noWebGpu');
    expect((await runGate(env(null))).report.reason).toBe('noAdapter');
    expect((await runGate(env(fakeAdapter({ fallback: true })))).report.reason).toBe('fallbackAdapter');
    const failing = await runGate(env(fakeAdapter({ deviceFails: true })));
    expect(failing.report.reason).toBe('deviceFailed');
    expect(failing.report.reasonText).toContain('out of memory');
  });
  it('a fallback flag on the adapter itself (older Chrome) blocks too; an adapter without info passes as unknown', async () => {
    const old = fakeAdapter();
    const onAdapter = { ...old, info: { vendor: 'nvidia', architecture: 'blackwell' }, isFallbackAdapter: true };
    expect((await runGate(env(onAdapter))).report.reason).toBe('fallbackAdapter');
    const bare = { features: old.features, limits: old.limits, requestDevice: () => old.requestDevice() };
    const r = await runGate(env(bare));
    expect([r.report.pass, r.report.adapterClass, r.report.vendor]).toEqual([true, 'unknown', '']);
  });
  it('a limit the browser does not name is not judged, as in acquireGpu', async () => {
    const a = fakeAdapter();
    const r = await runGate(env({ ...a, limits: {}, requestDevice: () => a.requestDevice() }));
    expect(r.report.pass).toBe(true);
    expect(r.report.limits).toEqual({});
  });
  it('the reference adapter gets the full renderer', async () => {
    const r = await runGate(env(fakeAdapter()));
    expect([r.report.tier, r.report.lacks]).toEqual(['full', []]);
  });
  it.each(GATE_REQUIRED_FEATURES.map((f) => [f]))('an adapter without %s passes with the lite renderer', async (feature) => {
    const r = await runGate(env(fakeAdapter({ without: [feature] })));
    expect([r.report.pass, r.report.tier, r.report.lacks]).toEqual([true, 'lite', [feature]]);
  });
  it.each(Object.entries(GATE_MIN_LIMITS))('an adapter with %s below %d passes with the lite renderer', async (name, need) => {
    const r = await runGate(env(fakeAdapter({ limits: { [name]: need / 2 } })));
    expect([r.report.pass, r.report.tier, r.report.lacks]).toEqual([true, 'lite', [name]]);
  });
  it('compressed textures of the desktop, filtered 32-bit floats and gigabyte buffers are nobody\'s requirement', async () => {
    const r = await runGate(env(fakeAdapter({ without: ['texture-compression-bc', 'float32-filterable'], limits: { maxBufferSize: 2 ** 28, maxStorageBufferBindingSize: 2 ** 27 } })));
    expect(r.report.tier).toBe('full');
  });
  it('the support APIs block, audio only warns, and so do a small window and an untested browser', async () => {
    for (const k of ['offscreenCanvas', 'worker', 'indexedDb', 'webSocket'] as const) {
      const r = await runGate(env(fakeAdapter(), { apis: { offscreenCanvas: true, worker: true, indexedDb: true, webSocket: true, audio: true, [k]: false } }));
      expect(r.report.reason).toBe('missingApi');
    }
    const quiet = await runGate(env(fakeAdapter(), { apis: { offscreenCanvas: true, worker: true, indexedDb: true, webSocket: true, audio: false }, windowCss: [900, 500], brands: [{ brand: 'Brave', version: '142' }] }));
    expect(quiet.report.pass).toBe(true);
    expect(quiet.report.untestedBrowser).toBe(true);
    expect(quiet.warnings).toHaveLength(3);
  });
  it('a phone passes with the lite renderer, whatever its adapter has, and is not told about its small window', async () => {
    const r = await runGate(env(fakeAdapter(), { mobile: { ...desktop, uaDataMobile: true }, windowCss: [844, 390] }));
    expect([r.report.pass, r.report.tier, r.report.lacks]).toEqual([true, 'lite', ['mobile']]);
    expect(r.warnings).toEqual([]);
  });
  it('an adapter of the compatibility mode only is asked for and passes with the lite renderer, on a device with no demands', async () => {
    const asked: unknown[] = [];
    const wanted: { requiredFeatures?: string[]; requiredLimits?: object }[] = [];
    const small = fakeAdapter({ without: ['float32-filterable', 'depth-clip-control', 'texture-compression-bc'], limits: { maxTextureDimension2D: 4096 } });
    const gpu = {
      requestAdapter: async (o?: { featureLevel?: string }) => {
        asked.push(o?.featureLevel);
        return o?.featureLevel === 'compatibility' ? { ...small, requestDevice: (d?: object) => (wanted.push(d ?? {}), small.requestDevice()) } : null;
      },
    };
    const r = await runGate(env(null, { mobile: { ...desktop, uaDataMobile: true }, gpu }));
    expect([r.report.pass, r.report.tier]).toEqual([true, 'lite']);
    expect(asked).toEqual([undefined, 'compatibility']);
    expect(wanted).toEqual([expect.objectContaining({ requiredFeatures: [], requiredLimits: {} })]);
  });
  it('a computer with an adapter of the compatibility mode only gets the lite renderer, whatever that adapter has', async () => {
    const strong = fakeAdapter();
    const r = await runGate(env(null, { gpu: { requestAdapter: async (o?: { featureLevel?: string }) => (o?.featureLevel === 'compatibility' ? strong : null) } }));
    expect([r.report.pass, r.report.tier, r.report.lacks]).toEqual([true, 'lite', ['core']]);
  });
  it('no WebGPU on an insecure page says so', async () => {
    const r = await runGate(env('none', { secureContext: false }));
    expect([r.report.reason, r.insecure]).toEqual(['noWebGpu', true]);
    expect(r.report.reasonText).toMatch(/insecure connection/);
  });
});

describe('the gate never waits for good (review finding 2)', () => {
  /** The reviewer's adapter: everything the game needs, and a device request that never settles. */
  const hanging = (): GateAdapter => ({ ...fakeAdapter(), requestDevice: () => new Promise(() => {}) });
  it('states a timeout of about 8 s', () => expect(GATE_TIMEOUT_MS).toBe(8000));
  it('a requestAdapter that never settles ends in deviceFailed after the timeout', async () => {
    const t0 = Date.now();
    const r = await runGate(env(null, { gpu: { requestAdapter: () => new Promise(() => {}) }, timeoutMs: 40 }));
    expect(r.report.pass).toBe(false);
    expect(r.report.reason).toBe('deviceFailed');
    expect(r.report.reasonText).toMatch(/did not answer the request for a graphics adapter within 0 seconds|within 0\.0 seconds|within 0 seconds/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('a requestDevice that never settles ends in deviceFailed after the timeout, with the adapter in the report', async () => {
    const r = await runGate(env(hanging(), { timeoutMs: 40 }));
    expect(r.report.reason).toBe('deviceFailed');
    expect(r.report.reasonText).toMatch(/was not created within/);
    expect([r.report.vendor, r.report.architecture]).toEqual(['nvidia', 'blackwell']);
  });
  it('the timer the gate arms is the stated one, and a device that arrives after it is destroyed', async () => {
    const armed: number[] = [];
    let fire: (() => void) | null = null;
    let deliver: ((d: { destroy(): void }) => void) | null = null;
    let destroyed = 0;
    const a: GateAdapter = { ...fakeAdapter(), requestDevice: () => new Promise((resolve) => (deliver = resolve)) };
    const pending = runGate(
      env(a, {
        setTimer: (fn, ms) => {
          armed.push(ms);
          fire = fn;
        },
      }),
    );
    // The adapter arrives at once; the device does not: let the gate reach requestDevice, then fire its timer.
    await new Promise((r) => setTimeout(r, 10));
    expect(armed).toEqual([GATE_TIMEOUT_MS, GATE_TIMEOUT_MS]);
    fire!();
    const r = await pending;
    expect(r.report.reason).toBe('deviceFailed');
    expect(r.report.reasonText).toContain('8 seconds');
    deliver!({ destroy: () => void destroyed++ });
    await new Promise((r) => setTimeout(r, 10));
    expect(destroyed).toBe(1);
  });
});

describe('the mobile rule', () => {
  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36';
  const ANDROID_TABLET = 'Mozilla/5.0 (Linux; Android 14; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  const IPADOS = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
  it.each([
    ['client hint', { ...desktop, uaDataMobile: true }],
    ['Android phone', { ...desktop, userAgent: ANDROID, uaDataMobile: undefined, platform: 'Linux armv81' }],
    ['Android tablet', { ...desktop, userAgent: ANDROID_TABLET, uaDataMobile: false, platform: 'Linux armv81' }],
    ['iPhone', { ...desktop, userAgent: IPHONE, uaDataMobile: undefined, platform: 'iPhone', maxTouchPoints: 5 }],
    ['iPadOS with a desktop user agent', { ...desktop, userAgent: IPADOS, uaDataMobile: undefined, platform: 'MacIntel', maxTouchPoints: 5 }],
    ['iPadOS with a trackpad attached', { ...desktop, userAgent: IPADOS, uaDataMobile: undefined, platform: 'MacIntel', maxTouchPoints: 5, anyFinePointer: true }],
    ['Android in desktop-site mode, touch only', { ...desktop, userAgent: LINUX_UA, uaDataMobile: false, platform: 'Linux armv81', maxTouchPoints: 5, coarsePointer: true, anyFinePointer: false }],
    ['a touch-only device of no known desktop system', { ...desktop, userAgent: 'Mozilla/5.0 (Unknown) Gecko', platform: '', coarsePointer: true, anyFinePointer: false }],
  ] as [string, MobileSignals][])('%s is mobile', (_name, s) => expect(isMobile(s)).toBe(true));
  it('a desktop, a Mac without a touch screen and a touch laptop with a mouse are not', () => {
    expect(isMobile(desktop)).toBe(false);
    expect(isMobile({ ...desktop, userAgent: IPADOS, platform: 'MacIntel', maxTouchPoints: 0, uaDataMobile: undefined })).toBe(false);
    expect(isMobile({ ...desktop, maxTouchPoints: 10, coarsePointer: true, anyFinePointer: true })).toBe(false);
    expect(needsKeyboard({ ...desktop, maxTouchPoints: 10, coarsePointer: true, anyFinePointer: true })).toBe(false);
  });
  it('a Windows 2-in-1 with its keyboard detached and a Chromebook in tablet mode are computers without a keyboard, not phones (finding 16)', async () => {
    const twoInOne: MobileSignals = { ...desktop, maxTouchPoints: 10, coarsePointer: true, anyFinePointer: false };
    const chromebook: MobileSignals = { ...desktop, userAgent: CROS_UA, platform: 'Linux x86_64', maxTouchPoints: 10, coarsePointer: true, anyFinePointer: false };
    for (const s of [twoInOne, chromebook]) {
      expect(isMobile(s)).toBe(false);
      expect(needsKeyboard(s)).toBe(true);
    }
    const r = await runGate(env(fakeAdapter(), { mobile: twoInOne }));
    expect(r.report.pass).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/keyboard and a mouse/);
  });
});

describe('the adapter class (review finding 5)', () => {
  const dawn = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'dawn-gpu-names.json'), 'utf8')) as { revision: string; vendors: Record<string, string[]> };
  /** The class of every vendor and architecture name of Dawn's list at the fixture's revision. */
  const expected = (vendor: string, architecture: string): GateReport['adapterClass'] => {
    if (vendor === 'nvidia') return 'discrete';
    if (vendor === 'amd') return 'unknown';
    if (vendor === 'intel') return architecture === 'gen-12hp' || architecture === 'xe-2hpg' ? 'discrete' : 'integrated';
    return 'integrated';
  };
  const names = Object.entries(dawn.vendors).flatMap(([vendor, archs]) => (archs.length > 0 ? archs : ['']).map((a) => [vendor, a] as const));
  it('the fixture is the pinned revision and holds the names the table is written for', () => {
    expect(dawn.revision).toBe('cf74b1adf2d96d8ce833aad3313f1c5356397c26');
    expect(dawn.vendors['intel']).toEqual(['gen-7', 'gen-8', 'gen-9', 'gen-11', 'gen-12lp', 'gen-12hp', 'xe-lpg', 'xe-2lpg', 'xe-2hpg', 'xe-3lpg', 'xe-3lpg-xs']);
    expect(names.length).toBeGreaterThan(50);
  });
  it.each(names)('%s / %s (a name of Dawn) has its class, in the gate and in acquireGpu alike', (vendor, architecture) => {
    const cls = expected(vendor, architecture);
    expect(gateClassify(vendor, architecture, '')).toBe(cls);
    expect(classifyAdapter({ vendor, architecture, description: '' })).toBe(cls);
  });
  it('the Arc A-series (gen-12hp) and B-series (xe-2hpg) are discrete, whatever the hyphens', () => {
    for (const arch of ['gen-12hp', 'gen-12-hp', 'gen12hp', 'xe-2hpg', 'xe2-hpg', 'xe-2-hpg']) {
      expect(gateClassify('intel', arch, ''), arch).toBe('discrete');
      expect(classifyAdapter({ vendor: 'intel', architecture: arch, description: '' }), arch).toBe('discrete');
    }
  });
  const OTHERS: [vendor: string, architecture: string, description: string, cls: GateReport['adapterClass']][] = [
    ['intel', '', '', 'unknown'],
    ['intel', 'xe-4hpg', '', 'unknown'],
    ['intel', 'something-new', '', 'unknown'],
    ['intel', '', 'Intel(R) Arc(TM) A770 Graphics', 'discrete'],
    ['intel', '', 'Intel(R) UHD Graphics 770', 'integrated'],
    ['amd', 'rdna-3', 'AMD Radeon(TM) Graphics', 'integrated'],
    ['amd', 'rdna-3', 'AMD Radeon RX 7900 XTX', 'discrete'],
    ['apple', 'metal-3', '', 'integrated'],
    ['', '', '', 'unknown'],
  ];
  it.each(OTHERS)('%s / %s / "%s" is %s, in the gate and in acquireGpu alike', (vendor, architecture, description, cls) => {
    expect(gateClassify(vendor, architecture, description)).toBe(cls);
    expect(classifyAdapter({ vendor, architecture, description })).toBe(cls);
  });
  it('an Intel architecture the table does not know is never integrated by default', () => {
    for (const arch of ['', 'xe-4hpg', 'celestial', 'gen-13', 'something-new']) expect(gateClassify('intel', arch, '')).toBe('unknown');
  });
});

describe('the keys of the stored settings (review finding 4)', () => {
  const report = async (patch: Partial<GateEnv>, brands = BRANDS): Promise<GateReport> => (await runGate(env(fakeAdapter(), { brands, ...patch }))).report;
  it('one adapter has one key: maximised, full screen, snapped, zoomed, the next browser version, another browser', async () => {
    const ref = await report({ windowCss: [2560, 1305] });
    const cases: [string, Partial<GateEnv>, { brand: string; version: string }[]?][] = [
      ['F11 full screen', { windowCss: [2560, 1440] }],
      ['bookmarks bar shown', { windowCss: [2560, 1272] }],
      ['window snapped to half', { windowCss: [1280, 1305] }],
      ['page zoom 110 %', { windowCss: [2327, 1186], screenCss: [2327, 1309], dpr: 1.1 }],
      ['page zoom 90 %', { windowCss: [2844, 1450], screenCss: [2844, 1600], dpr: 0.9 }],
      ['the next browser version', {}, [{ brand: 'Google Chrome', version: '143' }]],
      ['the same machine in Edge', {}, [{ brand: 'Microsoft Edge', version: '142' }]],
      ['another display', { screenCss: [3840, 2160] }],
    ];
    for (const [name, patch, brands] of cases) expect((await report(patch, brands)).fingerprint, name).toBe(ref.fingerprint);
  });
  it('the gate hands on the adapter traits beside the key: equal for one adapter, different where a limit or a listed feature differs (review 2, finding 5)', async () => {
    const traits = async (a: GateAdapter): Promise<string> => (await runGate(env(a))).traits;
    const ref = await traits(fakeAdapter());
    expect(ref).toMatch(/^[0-9a-f]{16}$/);
    expect(await traits(fakeAdapter())).toBe(ref);
    // The key is the same for all of these; the traits are not.
    expect(await traits(fakeAdapter({ limits: { maxBufferSize: 2 ** 31 } }))).not.toBe(ref);
    expect(await traits(fakeAdapter({ limits: { maxTextureDimension2D: 8192 } }))).not.toBe(ref);
    expect((await runGate(env(fakeAdapter({ limits: { maxBufferSize: 2 ** 31 } })))).report.fingerprint).toBe((await runGate(env(fakeAdapter()))).report.fingerprint);
    // A blocked visitor without an adapter has none, and the report itself does not carry them (they stay on the device).
    const none = await runGate(env('none'));
    expect(none.traits).toBe('');
    expect(Object.keys((await runGate(env(fakeAdapter()))).report)).not.toContain('traits');
  });
  it('another adapter has another key', () => {
    const base = { vendor: 'nvidia', architecture: 'blackwell' };
    const k = adapterKeyOf(base);
    expect(adapterKeyOf({ ...base, device: '', description: '' })).toBe(k);
    expect(adapterKeyOf({ vendor: 'NVIDIA', architecture: 'Blackwell' })).toBe(k);
    expect(adapterKeyOf({ ...base, architecture: 'lovelace' })).not.toBe(k);
    expect(adapterKeyOf({ vendor: 'intel', architecture: 'xe-lpg' })).not.toBe(k);
    expect(adapterKeyOf({ ...base, description: 'NVIDIA GeForce RTX 5090' })).not.toBe(k);
  });
  it('the calibration context is the browser major and the display, not the window or the zoom', async () => {
    const ref = contextOf(await report({}));
    expect(ref).toEqual({ browser: 'Chrome 142', displayBucket: 44 });
    expect(contextOf(await report({ windowCss: [1280, 700] }))).toEqual(ref);
    // PAGE ZOOM AS CHROMIUM REPORTS IT (review 2, finding 6): the screen keeps its CSS size, the ratio is
    // multiplied by the zoom, the window's CSS size is divided by it. The values are those read in Chrome
    // itself by tests/browser/gate/zoom.spec.ts (a profile whose default zoom level is set: the hand-off
    // says how), on a 2560 x 1440 screen at an operating-system scale of 1.
    // WAS: buckets 44, 45, 46, 43, 42 for the ratios 1.1, 1.25, 1.5, 0.9, 0.75 ("the display changed").
    for (const zoom of [1.1, 1.25, 1.5, 0.9, 0.75, 2, 0.5]) {
      const r = await report({ windowCss: [Math.round(2560 / zoom), Math.round(1305 / zoom)], screenCss: [2560, 1440], dpr: zoom });
      expect(contextOf(r), `zoom ${zoom}`).toEqual(ref);
      expect(r.displayPx).toEqual([Math.round(2560 * zoom), Math.round(1440 * zoom)]);
    }
    // THE VALUES AS READ IN CHROME (run11 of the third fix round, tests/browser/gate/zoom.spec.ts,
    // out/capability-settings/zoom.json): new-headless Chrome's screen is 800 x 600 at every zoom, the ratio is
    // exactly the zoom, the window's outer size stays 1600 x 900 and its inner width goes 1578, 1435, 1262,
    // 1052, 1753, 2104. The bucket there: 38 at every zoom (the screen times the ratio gave 38, 38, 39, 40, 37, 36).
    const inChrome: [number, [number, number]][] = [
      [1, [1578, 802]],
      [1.1, [1435, 729]],
      [1.25, [1262, 642]],
      [1.5, [1052, 535]],
      [0.9, [1753, 891]],
      [0.75, [2104, 1069]],
    ];
    for (const [zoom, inner] of inChrome) expect(contextOf(await report({ windowCss: inner, screenCss: [800, 600], dpr: zoom })).displayBucket, `Chrome at ${zoom}`).toBe(38);
    // The operating system's scale changes the screen's CSS size and the ratio together: 4K at 150 % is a
    // 2560 x 1440 screen to the page, at 200 % a 1920 x 1080 one, zoomed or not.
    expect(contextOf(await report({ screenCss: [2560, 1440], dpr: 1.5 }))).toEqual(ref);
    expect(contextOf(await report({ screenCss: [1920, 1080], dpr: 2 * 1.25 })).displayBucket).toBe(42);
    expect(contextOf(await report({}, [{ brand: 'Google Chrome', version: '143' }])).browser).toBe('Chrome 143');
    expect(contextOf(await report({ screenCss: [3840, 2160] })).displayBucket).toBe(46);
    expect(contextOf(await report({ screenCss: [1920, 1080] })).displayBucket).toBe(42);
  });
});

describe('the gate copies of the device tables and the report', () => {
  it('requires the same features and limits as acquireGpu', () => {
    expect([...GATE_REQUIRED_FEATURES]).toEqual(REQUIRED_FEATURES);
    expect(GATE_MIN_LIMITS).toEqual(MIN_LIMITS);
  });
  it('is the contract CapabilityReport', async () => {
    const r = await runGate(env(fakeAdapter()));
    const asContract: CapabilityReport = r.report;
    expect(asContract.pass).toBe(true);
  });
  it('the browser family', () => {
    expect(browserOf([{ brand: 'Microsoft Edge', version: '142' }, { brand: 'Chromium', version: '142' }], '')).toEqual({ browser: 'Edge 142', untested: false });
    expect(browserOf(undefined, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0')).toEqual({ browser: 'Firefox 140', untested: true });
  });
});

describe("the block page's copy (review finding 16)", () => {
  const report = (o: Partial<GateReport> = {}): GateReport => ({ pass: false, reason: 'noAdapter', reasonText: 'x', tier: null, lacks: [], vendor: '', architecture: '', adapterClass: 'unknown', features: [], limits: {}, browser: 'Chrome 142', untestedBrowser: false, mobile: false, displayPx: [2560, 1440], dpr: 1, refreshHz: null, fingerprint: '', ...o });
  const text = (c: { headline: string; body: string; steps: string[] }): string => [c.headline, c.body, ...c.steps].join(' ');
  it('names the operating system from the user agent and the platform', () => {
    expect(osOf(DESKTOP_UA, 'Win32')).toBe('windows');
    expect(osOf(MAC_UA, 'MacIntel')).toBe('mac');
    expect(osOf(LINUX_UA, 'Linux x86_64')).toBe('linux');
    expect(osOf(CROS_UA, 'Linux x86_64')).toBe('chromeos');
    expect(osOf('', '')).toBe('other');
  });
  it('the two-graphics-chips step is the system own: Windows Settings only on Windows', () => {
    expect(dualGpuStep('windows')).toMatch(/Windows Settings/);
    expect(dualGpuStep('mac')).toMatch(/System Settings > Battery/);
    expect(dualGpuStep('linux')).toMatch(/DRI_PRIME/);
    expect(dualGpuStep('chromeos')).toBeNull();
    for (const os of ['mac', 'linux', 'chromeos', 'other'] as GateOs[]) {
      for (const reason of ['noAdapter', 'fallbackAdapter', 'deviceFailed'] as const) expect(text(copyFor(reason, report({ reason }), { os, insecure: false })), `${reason} on ${os}`).not.toMatch(/Windows Settings/);
    }
    expect(text(copyFor('noAdapter', report(), { os: 'windows', insecure: false }))).toMatch(/Windows Settings/);
  });
  it('no WebGPU: Linux gets the flags, an insecure page gets https, an untested browser gets Chrome, and nobody else "update Chrome" alone', () => {
    const linux = text(copyFor('noWebGpu', report({ reason: 'noWebGpu' }), { os: 'linux', insecure: false }));
    expect(linux).toMatch(/enable-unsafe-webgpu/);
    expect(linux).not.toMatch(/Update Chrome or Edge to the latest version/);
    const insecure = copyFor('noWebGpu', report({ reason: 'noWebGpu' }), { os: 'windows', insecure: true });
    expect(insecure.headline).toMatch(/secure connection/);
    expect(text(insecure)).toMatch(/https:\/\//);
    expect(text(copyFor('noWebGpu', report({ reason: 'noWebGpu', browser: 'Firefox 140', untestedBrowser: true }), { os: 'windows', insecure: false }))).toMatch(/Use an up-to-date desktop Chrome or Edge/);
    expect(text(copyFor('noWebGpu', report({ reason: 'noWebGpu' }), { os: 'windows', insecure: false }))).toMatch(/graphics acceleration/);
  });
  it('a phone without WebGPU is told to update its system, and that a computer runs the game', () => {
    const c = text(copyFor('noWebGpu', report({ reason: 'noWebGpu', mobile: true, browser: 'Safari 18' }), { os: 'other', insecure: false }));
    expect(c).toMatch(/iOS/);
    expect(c).toMatch(/computer/);
    expect(c).not.toMatch(/chrome:\/\//);
  });
  it('the safe-mode address keeps the query and the fragment, and is not added twice', () => {
    expect(safeUrl('https://x.test/')).toBe('https://x.test/?safe=1');
    expect(safeUrl('https://x.test/?a=1#h')).toBe('https://x.test/?a=1&safe=1#h');
    expect(safeUrl('https://x.test/?safe=1')).toBe('https://x.test/?safe=1');
    expect(text(copyFor('deviceFailed', report({ reason: 'deviceFailed' }), { os: 'windows', insecure: false }))).toMatch(/Safe mode/);
    expect(loadFailedCopy('x did not load').headline).toMatch(/could not be loaded/);
  });
});
