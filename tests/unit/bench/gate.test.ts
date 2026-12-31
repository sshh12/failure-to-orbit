/**
 * What the capability gate makes of a device: what the full renderer needs gives the full one, less than that, a phone and an
 * adapter in software the lite one, and a browser that gives nothing or never answers a sentence that helps; every vendor and
 * architecture name of Dawn's GPU list has its class; the key of the stored settings is the adapter alone; the gate's copies of the
 * device module's tables are equal to them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CapabilityReport } from '@/core/contracts/net';
import { classifyAdapter, MIN_LIMITS, REQUIRED_FEATURES } from '@/core/gpu/device';
import { GATE_TIMEOUT_MS, runGate, type GateAdapter, type GateEnv } from '@/gate/checks';
import { loadFailedCopy } from '@/gate/page';
import { adapterKeyOf, browserOf, contextOf, GATE_MIN_LIMITS, GATE_REQUIRED_FEATURES, gateClassify, isMobile, type GateReport, type MobileSignals } from '@/gate/report';

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const CROS_UA = 'Mozilla/5.0 (X11; CrOS x86_64 16181.61.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const desktop: MobileSignals = { userAgent: DESKTOP_UA, uaDataMobile: false, platform: 'Win32', maxTouchPoints: 0, coarsePointer: false, anyFinePointer: true };
const BRANDS = [
  { brand: 'Google Chrome', version: '142' },
  { brand: 'Chromium', version: '142' },
  { brand: 'Not_A Brand', version: '24' },
];

/** A fake adapter of the reference machine, with features or limits taken away. */
function fakeAdapter(o: { without?: string[]; limits?: Record<string, number>; fallback?: boolean; vendor?: string; architecture?: string } = {}): GateAdapter {
  const features = new Set(['float32-filterable', 'depth-clip-control', 'texture-compression-bc', 'timestamp-query', 'shader-f16'].filter((f) => !(o.without ?? []).includes(f)));
  return {
    features: { has: (n: string) => features.has(n), forEach: (cb: (n: string) => void) => features.forEach((f) => cb(f)) },
    limits: { ...MIN_LIMITS, maxTextureDimension2D: 16384, ...o.limits } as Record<string, number>,
    info: { vendor: o.vendor ?? 'nvidia', architecture: o.architecture ?? 'blackwell', description: '', isFallbackAdapter: o.fallback ?? false },
  };
}

const APIS = { offscreenCanvas: true, worker: true, storage: true, webSocket: true, audio: true };
const PHONE: MobileSignals = { ...desktop, uaDataMobile: true };

function env(adapter: GateAdapter | null | 'none', patch: Partial<GateEnv> = {}): GateEnv {
  return {
    mobile: desktop,
    gpu: adapter === 'none' ? undefined : { requestAdapter: async () => adapter },
    brands: BRANDS,
    screenCss: [2560, 1440],
    dpr: 1,
    secureContext: true,
    apis: APIS,
    safe: false,
    ...patch,
  };
}

describe('what a device can draw', () => {
  it('everything, with the reference adapter', async () => {
    const r = await runGate(env(fakeAdapter()));
    expect(r.report).toMatchObject({ result: 'full', reason: null, reasonText: null, lacks: [], adapterClass: 'discrete', displayPx: [2560, 1440] });
    expect(r.report.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(r.warnings).toEqual([]);
  });
  it.each(GATE_REQUIRED_FEATURES.map((f) => [f]))('the simple picture without %s', async (feature) => {
    expect((await runGate(env(fakeAdapter({ without: [feature] })))).report).toMatchObject({ result: 'lite', lacks: [feature] });
  });
  it.each(Object.entries(GATE_MIN_LIMITS))('the simple picture with %s below %d', async (name, need) => {
    expect((await runGate(env(fakeAdapter({ limits: { [name]: need / 2 } })))).report).toMatchObject({ result: 'lite', lacks: [name] });
  });
  it('compressed textures of the desktop, filtered 32-bit floats and gigabyte buffers are nobody\'s requirement', async () => {
    const r = await runGate(env(fakeAdapter({ without: ['texture-compression-bc', 'float32-filterable'], limits: { maxBufferSize: 2 ** 28, maxStorageBufferBindingSize: 2 ** 27 } })));
    expect(r.report.result).toBe('full');
  });
  it('a limit the browser does not name is not judged; an adapter without a name is of no known class', async () => {
    const { features } = fakeAdapter();
    expect((await runGate(env({ features, limits: {} }))).report).toMatchObject({ result: 'full', limits: {}, adapterClass: 'unknown', vendor: '' });
  });
  it('the simple picture on a phone, whatever its adapter has, and no word about its size or its keyboard', async () => {
    const r = await runGate(env(fakeAdapter(), { mobile: PHONE }));
    expect(r.report).toMatchObject({ result: 'lite', lacks: ['mobile'] });
    expect(r.warnings).toEqual([]);
  });
  it('the simple picture on an adapter of the compatibility mode, which is asked for when there is no other', async () => {
    const asked: unknown[] = [];
    const gpu = { requestAdapter: async (o?: { featureLevel?: string }) => (asked.push(o?.featureLevel), o?.featureLevel === 'compatibility' ? fakeAdapter() : null) };
    expect((await runGate(env(null, { gpu }))).report).toMatchObject({ result: 'lite', lacks: ['core'] });
    expect(asked).toEqual([undefined, 'compatibility']);
  });
  it('the simple picture without a graphics card, with a word on what would help', async () => {
    const old = { ...fakeAdapter(), info: { vendor: 'nvidia', architecture: 'blackwell' }, isFallbackAdapter: true };
    for (const a of [fakeAdapter({ fallback: true }), old]) {
      const r = await runGate(env(a));
      expect(r.report).toMatchObject({ result: 'lite', lacks: ['software'] });
      expect(r.warnings.join(' ')).toMatch(/graphics acceleration/);
    }
  });
  it('the simple picture where the address asks for the safe start', async () => {
    expect((await runGate(env(fakeAdapter(), { safe: true }))).report.result).toBe('lite');
  });
  it('a browser that keeps nothing, has no socket or no sound is told so and plays', async () => {
    for (const k of ['storage', 'webSocket', 'audio'] as const) {
      const r = await runGate(env(fakeAdapter(), { apis: { ...APIS, [k]: false } }));
      expect([r.report.result, r.warnings.length]).toEqual(['full', 1]);
    }
  });
});

describe('a device that can draw nothing says why', () => {
  const why = async (e: GateEnv): Promise<string> => {
    const { report } = await runGate(e);
    expect(report.result).toBe('none');
    return `${report.reason}: ${report.reasonText}`;
  };
  it('a browser that is too old, and one that has WebGPU switched off', async () => {
    expect(await why(env('none', { brands: undefined, mobile: { ...PHONE, userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605 Version/18.0 Safari/604.1' } }))).toMatch(/noWebGpu.*Chrome 121 or Safari 26/);
    expect(await why(env('none', { brands: undefined, mobile: { ...desktop, userAgent: 'Mozilla/5.0 (Windows NT 10.0) Gecko/20100101 Firefox/140.0' } }))).toMatch(/Chrome 121 or Safari 26/);
    expect(await why(env('none'))).toMatch(/noWebGpu.*graphics acceleration/);
  });
  it('a page over http', async () => expect(await why(env('none', { secureContext: false }))).toMatch(/insecure.*https/));
  it('no adapter, and one that is refused', async () => {
    expect(await why(env(null))).toMatch(/noAdapter.*graphics card/);
    expect(await why(env(null, { gpu: { requestAdapter: () => Promise.reject(new Error('no')) } }))).toMatch(/noAdapter/);
  });
  it('no workers that draw', async () => expect(await why(env(fakeAdapter(), { apis: { ...APIS, offscreenCanvas: false } }))).toMatch(/missingApi.*OffscreenCanvas/));
  it('a browser that never answers, after eight seconds', async () => {
    const armed: number[] = [];
    let fire!: () => void;
    const said = why(env(null, { gpu: { requestAdapter: () => new Promise(() => undefined) }, setTimer: (fn, ms) => (armed.push(ms), (fire = fn)) }));
    expect(armed).toEqual([GATE_TIMEOUT_MS]);
    expect(GATE_TIMEOUT_MS).toBe(8000);
    fire();
    expect(await said).toMatch(/noAnswer.*8 seconds/);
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
  });
  it('a Windows 2-in-1 with its keyboard detached and a Chromebook in tablet mode are computers, not phones, and nobody is sent for a keyboard', async () => {
    const twoInOne: MobileSignals = { ...desktop, maxTouchPoints: 10, coarsePointer: true, anyFinePointer: false };
    const chromebook: MobileSignals = { ...desktop, userAgent: CROS_UA, platform: 'Linux x86_64', maxTouchPoints: 10, coarsePointer: true, anyFinePointer: false };
    for (const s of [twoInOne, chromebook]) expect(isMobile(s)).toBe(false);
    const r = await runGate(env(fakeAdapter(), { mobile: twoInOne }));
    expect(r.report.result).toBe('full');
    expect(r.warnings).toEqual([]);
  });
});

describe('the adapter class', () => {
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

describe('the keys of the stored settings', () => {
  const report = async (patch: Partial<GateEnv>, brands = BRANDS): Promise<GateReport> => (await runGate(env(fakeAdapter(), { brands, ...patch }))).report;
  it('one adapter has one key: zoomed, on another display, in the next browser version, in another browser', async () => {
    const ref = await report({});
    const cases: [string, Partial<GateEnv>, { brand: string; version: string }[]?][] = [
      ['page zoom 110 %', { screenCss: [2327, 1309], dpr: 1.1 }],
      ['page zoom 90 %', { screenCss: [2844, 1600], dpr: 0.9 }],
      ['the next browser version', {}, [{ brand: 'Google Chrome', version: '143' }]],
      ['the same machine in Edge', {}, [{ brand: 'Microsoft Edge', version: '142' }]],
      ['another display', { screenCss: [3840, 2160] }],
    ];
    for (const [name, patch, brands] of cases) expect((await report(patch, brands)).fingerprint, name).toBe(ref.fingerprint);
  });
  it('the gate hands on the adapter traits beside the key: equal for one adapter, different where a limit or a listed feature differs', async () => {
    const traits = async (a: GateAdapter): Promise<string> => (await runGate(env(a))).traits;
    const ref = await traits(fakeAdapter());
    expect(ref).toMatch(/^[0-9a-f]{16}$/);
    expect(await traits(fakeAdapter())).toBe(ref);
    // The key is the same for all of these; the traits are not.
    expect(await traits(fakeAdapter({ limits: { maxBufferSize: 2 ** 31 } }))).not.toBe(ref);
    expect(await traits(fakeAdapter({ limits: { maxTextureDimension2D: 8192 } }))).not.toBe(ref);
    expect((await runGate(env(fakeAdapter({ limits: { maxBufferSize: 2 ** 31 } })))).report.fingerprint).toBe((await runGate(env(fakeAdapter()))).report.fingerprint);
    // A device without an adapter has none, and the report itself does not carry them (they stay on the device).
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
  it('the calibration context is the browser major and the display, not the zoom', async () => {
    const ref = contextOf(await report({}));
    expect(ref).toEqual({ browser: 'Chrome 142', displayBucket: 44 });
    // Page zoom as Chromium reports it (tests/browser/gate/zoom.spec.ts): the screen keeps its CSS size, the ratio is
    // multiplied by the zoom.
    for (const zoom of [1.1, 1.25, 1.5, 0.9, 0.75, 2, 0.5]) {
      const r = await report({ screenCss: [2560, 1440], dpr: zoom });
      expect(contextOf(r), `zoom ${zoom}`).toEqual(ref);
      expect(r.displayPx).toEqual([Math.round(2560 * zoom), Math.round(1440 * zoom)]);
      expect(contextOf(await report({ screenCss: [800, 600], dpr: zoom })).displayBucket, `Chrome without a window at ${zoom}`).toBe(38);
    }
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
    const asContract: CapabilityReport = (await runGate(env(fakeAdapter()))).report;
    expect(asContract.result).toBe('full');
  });
  it('the browser family', () => {
    expect(browserOf([{ brand: 'Microsoft Edge', version: '142' }, { brand: 'Chromium', version: '142' }], '')).toBe('Edge 142');
    expect(browserOf(undefined, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0')).toBe('Firefox 140');
  });
  it('a program that does not arrive says so, and what else is wrong with the device', async () => {
    const bare = (await runGate(env('none', { secureContext: false }))).report;
    expect(loadFailedCopy(bare, 'main.js did not load')).toMatchObject({ headline: expect.stringMatching(/could not be loaded/), body: expect.stringMatching(/main\.js.*https/) });
  });
});
