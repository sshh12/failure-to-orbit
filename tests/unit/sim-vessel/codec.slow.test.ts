/**
 * The vessel codec (docs/ARCHITECTURE.md 7.2; MIGRATION_V2 step 3.4): exact round trips in every regime
 * with a bit-identical continuation, sizes, the corpus of earlier versions, definitions that changed since
 * a blob was written (the migration registry), unknown and misfitting blocks, embedded designs, assemblies,
 * and the cheap copy for a rollback ring.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import {
  captureVessel,
  CODEC_VERSION,
  computeMassProps,
  decodeVessel,
  dockMerge,
  encodeVessel,
  endedRecordsOf,
  fitResources,
  identStated,
  insertModule,
  libraryResolver,
  MigrationRegistry,
  partFingerprint,
  readHeader,
  restoreVessel,
  stateHash,
  structureOf,
  vehicleHash,
  VesselDecodeError,
  type Vessel,
} from '@/sim/vessel';
import type { CorpusEntry } from './corpus/record';
import { buildScene, flyOn, SCENE_NAMES, type Scene } from './codecScenes';
import { dockingLibrary, ferry, mate, partIndex } from './dockingFixtures';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { assembleVessel, cloneVessel, stepVessel } from '@/sim/vessel';
import { vesselLeaves } from '@/sim/vessel/leaves';
import { controls, DT, loadLibrary, makeEnv, STANDARD_DENSITY, VEHICLE } from './helpers';

const corpusDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'corpus');
let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const encode = (v: Vessel, lib: DefLibrary = defs): Uint8Array => encodeVessel(v, { defsHash: 'test-library', refs: libraryResolver(lib) });
const decode = (bytes: Uint8Array, lib: DefLibrary = defs) => decodeVessel(bytes, { resolver: libraryResolver(lib) });
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const bitsOf = (v: Vessel): number[] => [v.r.x, v.r.y, v.r.z, v.v.x, v.v.y, v.v.z, v.q.x, v.q.y, v.q.z, v.q.w, v.w.x, v.w.y, v.w.z, v.mp.mass];

describe('round trip', () => {
  it('every regime: equal state hash at load, identical bytes on re-encoding, a bit-identical continuation for 6,000 steps', () => {
    const sizes: string[] = [];
    for (const name of SCENE_NAMES) {
      const scene: Scene = buildScene(defs, name);
      const original = scene.vessel;
      const parts = original.parts.length;
      const bytes = encode(original);
      const { vessel: loaded, report } = decode(bytes);
      expect(report).toEqual({ version: CODEC_VERSION, defsHash: 'test-library', unknownBlocks: [], migrated: [], vehicleChanged: [], endedDropped: [] });
      expect(stateHash(loaded), name).toBe(stateHash(original));
      expect(sameBytes(encode(loaded), bytes), name).toBe(true);
      // The structure cache is not in the blob and holds no state: it is rebuilt and tied to the carried state - the vessel's
      // where it has one; a vessel that has none (not stepped since its part set was made: 'coasting-welded') is given none by
      // the build, a read (contact-docking builder 24), and the structure holds a fresh block of its own until a step.
      expect(loaded.struct).toBeNull();
      const built = structureOf(loaded);
      if (original.carried !== null) expect(built.carried, name).toBe(loaded.carried);
      else {
        expect(loaded.carried, name).toBeNull();
        expect(sameBytes(encode(loaded), bytes), `${name}: the build wrote no byte`).toBe(true);
      }
      const envA = scene.env();
      const envB = scene.env();
      const shedA = flyOn(scene, original, envA, 6000);
      const shedB = flyOn(scene, loaded, envB, 6000);
      expect(shedB, name).toBe(shedA);
      expect(bitsOf(loaded).every((x, i) => Object.is(x, bitsOf(original)[i])), `${name}: position, velocity, attitude, rate and mass after 6,000 steps`).toBe(true);
      expect(stateHash(loaded), `${name}: state hash after 6,000 steps`).toBe(stateHash(original));
      sizes.push(`${name}: ${bytes.length} B for ${parts} parts`);
    }
    console.log(`codec sizes (version ${CODEC_VERSION}): ${sizes.join('; ')}`);
  });

  it('the 38-part stack is under 9 kB', () => {
    const scene = buildScene(defs, 'stack-ascent');
    expect(scene.vessel.parts).toHaveLength(38);
    expect(encode(scene.vessel).length).toBeLessThan(9000);
  });

  it('every float64 comes back bit for bit: NaN, the infinities, the sign of zero, the smallest and the largest', () => {
    const v = buildScene(defs, 'coasting').vessel;
    const odd = [NaN, Infinity, -Infinity, -0, 0, 5e-324, -5e-324, Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE, 1 / 3, -1e-310, 2 ** 53, -(2 ** 53) + 1, 199, 200, -1, 32767, -32768, 32768, 0.1, 16777217];
    // Planted in fields of every encoding the codec uses: raw vectors, tagged scalars, part arrays, module state.
    odd.forEach((x, i) => {
      const part = v.parts[i % v.parts.length]!;
      part.temps[0] = x;
      v.restTimer = x;
      v.r.x = x;
      v.aero.heatFlux = x;
      part.stress = x;
      if (part.resources.length > 0) part.resources[0] = x;
      const loaded = decode(encode(v)).vessel;
      const back = loaded.parts[i % v.parts.length]!;
      for (const [a, b] of [
        [back.temps[0], x],
        [loaded.restTimer, x],
        [loaded.r.x, x],
        [loaded.aero.heatFlux, x],
        [back.stress, x],
        [back.resources.length > 0 ? back.resources[0] : x, x],
      ] as const) {
        expect(Object.is(a, b), `${String(x)} came back as ${String(a)}`).toBe(true);
      }
    });
    // In module state too (the self-describing form).
    const engine = v.parts.find((p) => p.modules.some((m) => m.type === 'engine'))!;
    const m = engine.modules.find((x) => x.type === 'engine')!;
    if (m.type !== 'engine') throw new Error('no engine');
    m.thrust = -0;
    m.pressureRatio = Infinity;
    m.ignitionAge = NaN;
    const back = decode(encode(v)).vessel.parts.find((p) => p.instanceId === engine.instanceId)!.modules.find((x) => x.type === 'engine')!;
    if (back.type !== 'engine') throw new Error('no engine');
    expect(Object.is(back.thrust, -0)).toBe(true);
    expect(back.pressureRatio).toBe(Infinity);
    expect(Number.isNaN(back.ignitionAge)).toBe(true);
  });

  it('the state hash does not depend on the library hash of the header', () => {
    const v = buildScene(defs, 'coasting').vessel;
    const a = encodeVessel(v, { defsHash: 'library-one' });
    const b = encodeVessel(v, { defsHash: 'another-library' });
    expect(readHeader(a).defsHash).toBe('library-one');
    expect(readHeader(b).defsHash).toBe('another-library');
    expect(sameBytes(a.subarray(readHeader(a).bodyAt), b.subarray(readHeader(b).bodyAt))).toBe(true);
    // And it tells any difference of state: one bit of one tank.
    const before = stateHash(v);
    const tank = v.parts.find((p) => p.resources.length > 0)!;
    tank.resources[0] = tank.resources[0]! * (1 + 2 ** -52);
    expect(stateHash(v)).not.toBe(before);
  });
});

describe('the corpus of earlier blobs', () => {
  it('every blob in the corpus decodes to the state it was written from, whatever version wrote it', () => {
    const list = JSON.parse(fs.readFileSync(path.join(corpusDir, 'corpus.json'), 'utf8')) as CorpusEntry[];
    const versions = new Set(list.map((e) => e.version));
    // The corpus holds the version before the current one and the current one.
    expect(versions.has(CODEC_VERSION - 1)).toBe(true);
    expect(versions.has(CODEC_VERSION)).toBe(true);
    for (const e of list) {
      const bytes = new Uint8Array(fs.readFileSync(path.join(corpusDir, e.file)));
      expect(bytes.length, e.file).toBe(e.bytes);
      const { vessel, report } = decode(bytes);
      expect(report.version, e.file).toBe(e.version);
      expect(report.defsHash, e.file).toBe(e.defsHash);
      expect(report.migrated, `${e.file}: a part definition changed since this blob was written; the change needs an entry in src/sim/vessel/migrations`).toEqual([]);
      expect(vessel.parts.length, e.file).toBe(e.parts);
      expect(stateHash(vessel), e.file).toBe(e.stateHash);
    }
  });

  it('a blob written by the version before flies on exactly as the vessel it was written from', () => {
    const scene = buildScene(defs, 'lander-touchdown-60');
    const old = new Uint8Array(fs.readFileSync(path.join(corpusDir, `lander-touchdown-60.v${CODEC_VERSION - 1}.bin`)));
    expect(readHeader(old).version).toBe(CODEC_VERSION - 1);
    const { vessel: loaded } = decode(old);
    expect(stateHash(loaded)).toBe(stateHash(scene.vessel));
    // The friction anchors of the feet on the slope came through the old layout.
    expect(loaded.carried!.probes.filter((p) => p.hasAnchor).length).toBeGreaterThan(0);
    expect(loaded.carried).toEqual(scene.vessel.carried);
    flyOn(scene, scene.vessel, scene.env(), 6000);
    flyOn(scene, loaded, scene.env(), 6000);
    expect(stateHash(loaded)).toBe(stateHash(scene.vessel));
  });

  it('a version this build does not read is refused by name', () => {
    const bytes = encode(buildScene(defs, 'coasting').vessel);
    const future = bytes.slice();
    future[4] = 77;
    expect(() => decode(future)).toThrow(/codec version 77 is not one this build reads/);
    expect(() => decode(bytes.slice(0, 3))).toThrow(VesselDecodeError);
    const noMagic = bytes.slice();
    noMagic[0] = 0;
    expect(() => decode(noMagic)).toThrow(/not a vessel blob/);
    expect(() => decode(bytes.slice(0, bytes.length - 40))).toThrow(/the data ends inside a value/);
  });
});

describe('definitions that changed since the blob was written', () => {
  /** The library with the descent stage's first tank made smaller and a light added to the capsule. */
  function changedLibrary(): { lib: DefLibrary; stage: PartDef; capsule: PartDef } {
    const oldStage = defs.parts['heron-descent-stage']!;
    const oldCapsule = defs.parts['kestrel-capsule']!;
    const stage: PartDef = { ...oldStage, resources: oldStage.resources!.map((r, k) => (k === 0 ? { ...r, capacity: 1000 } : r)) };
    const light = oldCapsule.modules.find((m) => m.type === 'light')!;
    const capsule: PartDef = { ...oldCapsule, modules: [...oldCapsule.modules, light] };
    return { lib: { ...defs, parts: { ...defs.parts, [stage.id]: stage, [capsule.id]: capsule } }, stage, capsule };
  }

  it('a tank resized and a module added decode through the registry: amounts clamped, the new module neutral, mass recomputed', () => {
    const scene = buildScene(defs, 'lander-touchdown-150');
    const original = scene.vessel;
    const bytes = encode(original);
    const { lib, stage, capsule } = changedLibrary();
    const oldStage = defs.parts['heron-descent-stage']!;
    const oldCapsule = defs.parts['kestrel-capsule']!;
    expect(partFingerprint(stage)).not.toBe(partFingerprint(oldStage));
    expect(partFingerprint(capsule)).not.toBe(partFingerprint(oldCapsule));

    // Without an entry in the registry the blob is refused, naming the part and both fingerprints.
    expect(() => decode(bytes, lib)).toThrow(new RegExp(`definition "(heron-descent-stage|kestrel-capsule)" was [0-9a-f]{16} when this was written and is [0-9a-f]{16} now`));
    try {
      decode(bytes, lib);
    } catch (e) {
      expect(e).toBeInstanceOf(VesselDecodeError);
      expect((e as VesselDecodeError).problem).toBe('fingerprint');
    }

    const migrations = new MigrationRegistry([
      { defId: stage.id, from: partFingerprint(oldStage), to: partFingerprint(stage), describe: 'first tank resized to 1,000 kg', migrate: (saved, def) => fitResources(saved, def) },
      { defId: capsule.id, from: partFingerprint(oldCapsule), to: partFingerprint(capsule), describe: 'a second light added', migrate: (saved, def) => insertModule(saved, def, def.modules.length - 1) },
    ]);
    const { vessel: loaded, report } = decodeVessel(bytes, { resolver: libraryResolver(lib), migrations });
    expect(report.migrated.map((m) => [m.part, m.defId, m.steps])).toEqual([
      ['capsule', 'kestrel-capsule', ['a second light added']],
      ['descent-stage', 'heron-descent-stage', ['first tank resized to 1,000 kg']],
    ]);
    const was = original.parts.find((p) => p.instanceId === 'descent-stage')!;
    const now = loaded.parts.find((p) => p.instanceId === 'descent-stage')!;
    expect(was.resources[0]).toBeGreaterThan(1000);
    expect(now.resources[0]).toBe(1000);
    expect(now.resources.slice(1)).toEqual(was.resources.slice(1));
    expect(now.def).toBe(stage);
    const cap = loaded.parts.find((p) => p.instanceId === 'capsule')!;
    expect(cap.modules).toHaveLength(oldCapsule.modules.length + 1);
    expect(cap.modules[cap.modules.length - 1]).toEqual({ type: 'light', on: false });
    expect(cap.modules.slice(0, -1)).toEqual(original.parts.find((p) => p.instanceId === 'capsule')!.modules);
    // Mass properties are those of the migrated vessel, not the saved ones.
    const mass = loaded.mp.mass;
    expect(mass).toBeLessThan(original.mp.mass - 100);
    computeMassProps(loaded);
    expect(loaded.mp.mass).toBe(mass);
    // Everything else is the saved state, and the vessel flies on.
    expect(loaded.r).toEqual(original.r);
    expect(loaded.q).toEqual(original.q);
    expect(loaded.hold).toBe(original.hold);
    flyOn(scene, loaded, scene.env(), 600);
    expect(loaded.destroyed).toBe(false);
    expect(Number.isFinite(loaded.r.x + loaded.v.x + loaded.q.w)).toBe(true);
  });

  it('a chain of two migrations is run in order; a gap in the chain is a refusal', () => {
    const scene = buildScene(defs, 'coasting');
    const bytes = encode(scene.vessel);
    const old = defs.parts['heron-ascent-stage']!;
    const mid: PartDef = { ...old, resources: old.resources!.map((r, k) => (k === 0 ? { ...r, capacity: 5000 } : r)) };
    const last: PartDef = { ...old, resources: old.resources!.map((r, k) => (k === 0 ? { ...r, capacity: 300 } : r)) };
    const lib: DefLibrary = { ...defs, parts: { ...defs.parts, [last.id]: last } };
    const steps = [
      { defId: old.id, from: partFingerprint(old), to: partFingerprint(mid), describe: 'tank to 5,000 kg', migrate: fitResources },
      { defId: old.id, from: partFingerprint(mid), to: partFingerprint(last), describe: 'tank to 300 kg', migrate: fitResources },
    ];
    const { vessel, report } = decodeVessel(bytes, { resolver: libraryResolver(lib), migrations: new MigrationRegistry(steps) });
    expect(report.migrated[0]!.steps).toEqual(['tank to 5,000 kg', 'tank to 300 kg']);
    expect(vessel.parts.find((p) => p.def === last)!.resources[0]).toBe(300);
    expect(() => decodeVessel(bytes, { resolver: libraryResolver(lib), migrations: new MigrationRegistry([steps[0]!]) })).toThrow(/holds no way from one to the other/);
    expect(() => new MigrationRegistry([steps[0]!, { ...steps[1]!, from: steps[0]!.from }])).toThrow(/two migrations/);
  });

  it('a part or a vehicle the resolver does not know is refused by name; a vehicle whose content changed is reported', () => {
    const scene = buildScene(defs, 'coasting');
    const bytes = encode(scene.vessel);
    const { [scene.vessel.parts[0]!.def.id]: _gone, ...parts } = defs.parts;
    expect(() => decode(bytes, { ...defs, parts })).toThrow(/part definition "kestrel-capsule" is not known/);
    const { [scene.vessel.crafts[0]!.vehicleId]: _vehicle, ...vehicles } = defs.vehicles;
    expect(() => decode(bytes, { ...defs, vehicles })).toThrow(/vehicle "meridian-lunar" \(content [0-9a-f]{16}\) is not known/);
    // A vehicle is its SIMULATION PROJECTION: one whose stage does something else is another vehicle and is reported...
    const vehicle = defs.vehicles['meridian-lunar']!;
    const restaged = { ...vehicle, stages: vehicle.stages.map((st, i) => (i === 0 ? { ...st, actions: st.actions.slice(1) } : st)) };
    const { report } = decode(bytes, { ...defs, vehicles: { ...defs.vehicles, 'meridian-lunar': restaged } });
    expect(report.vehicleChanged).toHaveLength(1);
    expect(report.vehicleChanged[0]).toMatchObject({ craftId: 'meridian-lunar', vehicleId: 'meridian-lunar' });
    // ... and one that is only called differently is the same vehicle (see "presentation fields are free").
    const renamed = { ...vehicle, name: 'Meridian (renamed)' };
    expect(decode(bytes, { ...defs, vehicles: { ...defs.vehicles, 'meridian-lunar': renamed } }).report.vehicleChanged).toEqual([]);
  });
});

describe('presentation fields are free (codec version 4)', () => {
  /** The library with every presentation field of every vehicle and of every part's modules changed. */
  function restyled(lib: DefLibrary): DefLibrary {
    const vehicles: DefLibrary['vehicles'] = {};
    for (const [id, v] of Object.entries(lib.vehicles)) {
      const seats = Object.values(lib.parts).flatMap((p) => p.modules.flatMap((m) => (m.type === 'command' ? m.seats.map((x) => x.id) : [])));
      vehicles[id] = {
        ...v,
        name: `${v.name} (renamed)`,
        cockpit: v.cockpit === null ? null : `${v.cockpit}-other`,
        cameras: { ...(v.cameras.cockpit ? { cockpit: { part: v.cameras.cockpit.part, seat: seats.find((x) => x !== v.cameras.cockpit!.seat) ?? v.cameras.cockpit.seat } } : {}), chase: { defaultDistance: 1, minDistance: 0.5, maxDistance: 2 } },
        stageGroups: v.stageGroups.map((g) => ({ id: g.id, label: `${g.label}!` })),
        stages: v.stages.map((st) => ({ ...st, label: `${st.label}!`, icon: 'other' })),
        crew: v.crew.map((c) => ({ seat: c.seat, name: `${c.name} Jr.` })),
      };
    }
    const parts: DefLibrary['parts'] = {};
    for (const [id, p] of Object.entries(lib.parts)) {
      parts[id] = {
        ...p,
        modules: p.modules.map((m) => {
          if (m.type === 'engine') return { ...m, plume: `${m.plume}-other`, sound: `${m.sound}-other` };
          if (m.type === 'command') return { ...m, cockpit: 'another-cabin', sensorCamera: { pos: [1, 2, 3], lookDir: [0, 0, 1], upDir: [0, 1, 0] }, seats: m.seats.map((x) => ({ ...x, lookDir: [0, 0, -1], upDir: [1, 0, 0] })) };
          return m;
        }),
      };
    }
    return { ...lib, vehicles, parts };
  }

  it('the same flight under a restyled library has the same state hash, in every regime', () => {
    const other = restyled(defs);
    // The restyled library differs in every one of those fields, and in no fingerprint or vehicle hash.
    expect(other.vehicles[VEHICLE]!.name).not.toBe(defs.vehicles[VEHICLE]!.name);
    for (const id of Object.keys(defs.parts)) expect(partFingerprint(other.parts[id]!), id).toBe(partFingerprint(defs.parts[id]!));
    for (const id of Object.keys(defs.vehicles)) expect(vehicleHash(other.vehicles[id]!), id).toBe(vehicleHash(defs.vehicles[id]!));
    for (const name of SCENE_NAMES) {
      expect(stateHash(buildScene(other, name).vessel), name).toBe(stateHash(buildScene(defs, name).vessel));
    }
  });

  it('a blob written under the library as it was reads under the restyled one without a migration and without a changed vehicle; the snapshot says what the definitions say now', () => {
    const other = restyled(defs);
    for (const name of SCENE_NAMES) {
      const scene = buildScene(defs, name);
      const { vessel, report } = decode(encode(scene.vessel), other);
      expect(report.migrated, name).toEqual([]);
      expect(report.vehicleChanged, name).toEqual([]);
      expect(stateHash(vessel), name).toBe(stateHash(scene.vessel));
      // What a command part holds of the definitions is read from them: the cockpit and the crew's names of the restyled library.
      for (const p of vessel.parts) {
        if (!p.command) continue;
        const md = p.def.modules[p.command.module]!;
        expect(md.type).toBe('command');
        expect(p.command.cockpit, `${name} ${p.instanceId}`).toBe('another-cabin');
        for (const c of p.command.crew) expect(c.name.endsWith(' Jr.'), `${name} ${p.instanceId} ${c.seat}`).toBe(true);
      }
    }
  });

  it('every blob of the corpus, whatever version wrote it, reads under the restyled library to the state it was written from', () => {
    const other = restyled(defs);
    const list = JSON.parse(fs.readFileSync(path.join(corpusDir, 'corpus.json'), 'utf8')) as CorpusEntry[];
    for (const e of list) {
      const { vessel, report } = decode(new Uint8Array(fs.readFileSync(path.join(corpusDir, e.file))), other);
      expect(report.migrated, e.file).toEqual([]);
      expect(report.vehicleChanged, e.file).toEqual([]);
      expect(stateHash(vessel), e.file).toBe(e.stateHash);
    }
  });

  it('a name is carried by the blob and is not in the hash', () => {
    const scene = buildScene(defs, 'coasting');
    const before = stateHash(scene.vessel);
    const plain = encode(scene.vessel);
    scene.vessel.name = 'Halcyon';
    scene.vessel.crafts[0]!.name = 'Halcyon One';
    expect(stateHash(scene.vessel)).toBe(before);
    const named = encode(scene.vessel);
    expect(sameBytes(named, plain)).toBe(false);
    const { vessel } = decode(named);
    expect(vessel.name).toBe('Halcyon');
    expect(vessel.crafts[0]!.name).toBe('Halcyon One');
    expect(stateHash(vessel)).toBe(before);
  });

  it('a simulated field is not free: another seat position, another thrust, another stage action is another fingerprint or vehicle', () => {
    const capsule = defs.parts['kestrel-capsule']!;
    const moved = { ...capsule, modules: capsule.modules.map((m) => (m.type === 'command' ? { ...m, seats: m.seats.map((x, i) => (i === 0 ? { ...x, pos: [x.pos[0] + 0.01, x.pos[1], x.pos[2]] as [number, number, number] } : x)) } : m)) };
    expect(partFingerprint(moved)).not.toBe(partFingerprint(capsule));
    const engine = Object.values(defs.parts).find((p) => p.modules.some((m) => m.type === 'engine'))!;
    const stronger = { ...engine, modules: engine.modules.map((m) => (m.type === 'engine' ? { ...m, thrustVac: m.thrustVac * 1.01 } : m)) };
    expect(partFingerprint(stronger)).not.toBe(partFingerprint(engine));
    const vehicle = defs.vehicles[VEHICLE]!;
    expect(vehicleHash({ ...vehicle, crew: vehicle.crew.slice(1) })).not.toBe(vehicleHash(vehicle));
    expect(vehicleHash({ ...vehicle, abort: [] })).not.toBe(vehicleHash({ ...vehicle, abort: [{ kind: 'cutParachute', parts: [] }] }));
  });

  it('a blob of the version before, written now, reads back: the fingerprints of the old kind are recognised without the recorded table', () => {
    // A part that has no entry in the table (a definition made after the step) under its own name.
    const capsule = defs.parts['kestrel-capsule']!;
    const lib: DefLibrary = { ...defs, parts: { ...defs.parts, 'kestrel-capsule': { ...capsule, dryMass: capsule.dryMass + 1 } } };
    const scene = buildScene(lib, 'coasting');
    const old = encodeVessel(scene.vessel, { defsHash: 't', refs: libraryResolver(lib), version: CODEC_VERSION - 1 });
    expect(readHeader(old).version).toBe(CODEC_VERSION - 1);
    const { vessel, report } = decode(old, lib);
    expect(report.migrated).toEqual([]);
    expect(report.vehicleChanged).toEqual([]);
    expect(stateHash(vessel)).toBe(stateHash(scene.vessel));
    expect(vessel.name).toBe(scene.vessel.name);
  });
});

describe('the identity (codec version 6; src/sim/vessel/ident.ts, request contact-docking-14)', () => {
  /** A vessel without the identity it states (every field its place says). */
  const bare = (v: Vessel): Vessel => {
    const w = cloneVessel(v);
    for (const p of w.parts) {
      delete p.originCraft;
      delete p.originName;
      delete p.rooted;
    }
    for (const c of w.crafts) delete c.solo;
    return w;
  };
  const at = (v: Vessel, version: number): Uint8Array => encodeVessel(v, { defsHash: 'test-library', refs: libraryResolver(defs), version });
  /** The blob with a block of tag `tag` added before the end of the body (after LABELS: a block's place is not read). */
  function withBlock(bytes: Uint8Array, tag: number, payload: number[]): Uint8Array {
    const out = new Uint8Array(bytes.length + 2 + payload.length);
    out.set(bytes.subarray(0, bytes.length - 1));
    out.set([tag, payload.length, ...payload, 0], bytes.length - 1);
    return out;
  }

  it('a vessel that states nothing is version 4 to the byte but for the version in the header (version 5 the same), and so is its state hash: the IDENT block is written only when there is something to state', () => {
    for (const name of SCENE_NAMES.filter((n) => n !== 'coasting-ended' && n !== 'coasting-welded')) {
      const v = buildScene(defs, name).vessel;
      expect(identStated(v), name).toBe(false);
      const [six, five, four] = [6, 5, 4].map((k) => at(v, k));
      expect([readHeader(six!).version, readHeader(five!).version, readHeader(four!).version]).toEqual([6, 5, 4]);
      for (const old of [five!, four!]) {
        expect(six!.length, name).toBe(old.length);
        expect(sameBytes(six!.subarray(6), old.subarray(6)), name).toBe(true);
      }
    }
  });

  it('counts: stated in version 6 (in the state hash) and read back; written in version 5 as the ENDED records they were, which read back to the same counts; version 4 refuses them', () => {
    const v = buildScene(defs, 'coasting-ended').vessel;
    expect(v.parts.filter((p) => p.rooted !== undefined).map((p) => `${p.instanceId}:${p.rooted}`)).toEqual(expect.arrayContaining(['apex-cover:3']));
    expect(endedRecordsOf(v).map((e) => `${e.root} through ${e.through}`)).toHaveLength(2);
    const bytes = encode(v);
    const back = decode(bytes).vessel;
    expect(back.parts.map((p) => p.rooted ?? null)).toEqual(v.parts.map((p) => p.rooted ?? null));
    expect(sameBytes(encode(back), bytes)).toBe(true);
    expect(stateHash(v)).not.toBe(stateHash(bare(v)));
    expect(bytes.length).toBeGreaterThan(encode(bare(v)).length);
    const five = decode(at(v, 5));
    expect(five.report.endedDropped).toEqual([]);
    expect(stateHash(five.vessel)).toBe(stateHash(v));
    expect(() => at(v, 4)).toThrow(/states the count of part/);
    // The blob of version 5 in the corpus, written by d4ae7194's export with the scene's ENDED records, reads to these counts.
    const old = decode(new Uint8Array(fs.readFileSync(path.join(corpusDir, 'coasting-ended.v5.bin'))));
    expect(old.report.endedDropped).toEqual([]);
    expect(stateHash(old.vessel)).toBe(stateHash(v));
  });

  it('an origin and a solo id: stated in version 6 and read back, leaf for leaf; refused by versions 5 and 4 (which cannot state them)', () => {
    const v = buildScene(defs, 'coasting').vessel;
    const p = v.parts.find((x) => x.parent >= 0)!;
    p.originCraft = 'beta';
    p.originName = p.instanceId;
    p.rooted = 2;
    const bytes = encode(v);
    const back = decode(bytes).vessel;
    const q = back.parts[v.parts.indexOf(p)]!;
    expect([q.originCraft, q.originName, q.rooted]).toEqual(['beta', p.instanceId, 2]);
    const [a, b] = [[] as number[], [] as number[]];
    expect(vesselLeaves(back, a)).toBe(vesselLeaves(v, b));
    expect(a).toEqual(b);
    for (const k of [5, 4]) expect(() => at(v, k)).toThrow(/states the origin of part/);
    // A craft's solo id that is not its own vessel's: refused by version 5.
    const s = buildScene(defs, 'coasting').vessel;
    s.crafts[0]!.solo = 'other~thing~3';
    expect(decode(encode(s)).vessel.crafts[0]!.solo).toBe('other~thing~3');
    expect(() => at(s, 5)).toThrow(/states the solo id/);
  });

  it('a piece of another launch cut off a weld (the scene `coasting-welded`) states its root part\'s origin and count and its craft\'s solo id, and reads back to them; no version before 6 writes it', () => {
    const v = buildScene(defs, 'coasting-welded').vessel;
    expect([v.id, v.crafts[0]!.craftId, v.crafts[0]!.solo]).toEqual(['meridian-lunar-2~apex-cover~2', 'meridian-lunar.meridian-lunar-2@apex-cover@2', 'meridian-lunar-2~apex-cover~2']);
    expect(v.parts.map((p) => [p.instanceId, p.originCraft, p.originName, p.rooted])).toEqual([['apex-cover+2', 'meridian-lunar-2', 'apex-cover', 2]]);
    const back = decode(encode(v)).vessel;
    expect([back.id, back.crafts[0]!.solo, back.parts[0]!.originCraft, back.parts[0]!.originName, back.parts[0]!.rooted]).toEqual([v.id, v.crafts[0]!.solo, 'meridian-lunar-2', 'apex-cover', 2]);
    expect(stateHash(back)).toBe(stateHash(v));
    for (const k of [5, 4]) expect(() => at(v, k)).toThrow(/states the origin/);
  });

  it('the block is held to its rule: a block that states nothing, an index out of range or out of order, a default stated, are refused; an ENDED block in a blob of version 6 is refused', () => {
    const v = buildScene(defs, 'coasting').vessel;
    const bytes = encode(v);
    expect(identStated(v)).toBe(false);
    for (const payload of [
      [0, 0],
      [1, 99, 0, 0],
      [0, 1, 99, 2, 1],
      [0, 2, 1, 2, 5, 1, 2, 5],
      [0, 1, 1, 2, 0],
      [0, 1, 1, 7, 1],
    ]) expect(() => decode(withBlock(bytes, 9, payload)), JSON.stringify(payload)).toThrow(VesselDecodeError);
    expect(() => decode(withBlock(bytes, 8, [0]))).toThrow(/holds an ENDED block/);
  });
});

describe('blocks', () => {
  /** The blob with a block of tag 99 added before the end of the body. */
  function withExtraBlock(bytes: Uint8Array, payload: number[]): Uint8Array {
    expect(bytes[bytes.length - 1]).toBe(0);
    const out = new Uint8Array(bytes.length + 2 + payload.length);
    out.set(bytes.subarray(0, bytes.length - 1));
    out.set([99, payload.length, ...payload, 0], bytes.length - 1);
    return out;
  }

  it('a block this build does not know is reported and skipped, not mis-read', () => {
    const v = buildScene(defs, 'lander-touchdown-60').vessel;
    const bytes = encode(v);
    const { vessel, report } = decode(withExtraBlock(bytes, [1, 2, 3, 4, 5, 6, 7]));
    expect(report.unknownBlocks).toEqual([99]);
    expect(stateHash(vessel)).toBe(stateHash(v));
  });

  it('a module block that does not fit the definition is an error naming the part and the module', () => {
    const v = buildScene(defs, 'coasting').vessel;
    const bytes = encode(v);
    // The same blob read against a capsule whose first two modules changed places (same fingerprint would be
    // a new one in a real change; here the registry is told the layouts are the same, so the block check must catch it).
    const old = defs.parts['kestrel-capsule']!;
    const swapped: PartDef = { ...old, modules: [old.modules[1]!, old.modules[0]!, ...old.modules.slice(2)] };
    const lib: DefLibrary = { ...defs, parts: { ...defs.parts, [old.id]: swapped } };
    const lie = new MigrationRegistry([{ defId: old.id, from: partFingerprint(old), to: partFingerprint(swapped), describe: 'claims nothing moved', migrate: (saved) => saved }]);
    expect(() => decodeVessel(bytes, { resolver: libraryResolver(lib), migrations: lie })).toThrow(/part "capsule" \(kestrel-capsule\): the block of module 0 is a "command" state that does not fit the definition's "heatShield" module/);
  });
});

describe('embedded designs and assemblies', () => {
  it('a design that is not in the library travels inside the blob', () => {
    const custom = dockingLibrary(defs);
    const v = ferry(custom, 'ferry-x');
    v.r = { x: 0, y: 6771000, z: 0 };
    v.v = { x: 7670, y: 0, z: 0 };
    // The reader has the parts (the port included) but not the vehicle.
    const reader: DefLibrary = { ...defs, parts: custom.parts };
    expect(reader.vehicles['test-ferry']).toBeUndefined();
    const bytes = encodeVessel(v, { defsHash: 'h', refs: libraryResolver(reader) });
    const { vessel: loaded, report } = decodeVessel(bytes, { resolver: libraryResolver(reader) });
    expect(report.vehicleChanged).toEqual([]);
    expect(loaded.crafts[0]!.vehicle).not.toBe(v.crafts[0]!.vehicle);
    expect(loaded.crafts[0]!.vehicle).toEqual(custom.vehicles['test-ferry']);
    expect(stateHash(loaded, libraryResolver(reader))).toBe(stateHash(v, libraryResolver(reader)));
    // A library that has the design writes a reference instead: a smaller blob.
    expect(encodeVessel(v, { defsHash: 'h', refs: libraryResolver(custom) }).length).toBeLessThan(bytes.length - 500);
    // The embedded craft stages as the original does.
    expect(loaded.crafts[0]!.vehicle.stages.map((s) => s.label)).toEqual(['Engine', 'Service module']);
  });

  it('an assembly round-trips: craft, owners, links, the helm, per-craft stage state', () => {
    const lib = dockingLibrary(defs);
    const a = ferry(lib, 'ferry-a');
    const b = ferry(lib, 'ferry-b');
    a.r = { x: 0, y: 6771000, z: 0 };
    mate(a, partIndex(a, 'ferry-a/port'), b, partIndex(b, 'ferry-b/port'), 0.3);
    a.v = b.v = { x: 7670, y: 0, z: 0 };
    dockMerge(a, b, partIndex(a, 'ferry-a/port'), partIndex(b, 'ferry-b/port'), 4321);
    a.crafts[1]!.nextStage = 1;
    a.crafts[1]!.policy = { lendAttitude: false, lendEngines: true, lendPropellant: false, helm: ['acct-1', 'acct-2'] };
    // (Who is at the helm is the island's: the vessel's helm is where it is flown from - review 4's finding N4.)
    a.helm = { craft: 1, controlPart: partIndex(a, 'ferry-b/capsule') };
    const bytes = encodeVessel(a, { defsHash: 'h', refs: libraryResolver(lib) });
    const { vessel: loaded } = decodeVessel(bytes, { resolver: libraryResolver(lib) });
    expect(loaded.id).toBe('a~ferry-a~4321');
    expect(loaded.crafts.map((c) => [c.craftId, c.ownerId, c.joinedTick, c.nextStage])).toEqual([
      ['ferry-a', 'owner-of-ferry-a', 0, 0],
      ['ferry-b', 'owner-of-ferry-b', 4321, 1],
    ]);
    expect(loaded.crafts[1]!.policy).toEqual(a.crafts[1]!.policy);
    expect(loaded.links).toEqual(a.links);
    expect(loaded.helm).toEqual(a.helm);
    expect(loaded.parts.map((p) => [p.instanceId, p.craft, p.parent])).toEqual(a.parts.map((p) => [p.instanceId, p.craft, p.parent]));
    expect(stateHash(loaded)).toBe(stateHash(a));
  });
});

describe('the cheap copy for a rollback ring', () => {
  it('a capture put back gives the flight that followed it again, bit for bit, without rebuilding the structure', () => {
    for (const name of ['lander-touchdown-60', 'capsule-peak-heating', 'stack-ascent'] as const) {
      const scene = buildScene(defs, name);
      const v = scene.vessel;
      const capture = captureVessel(v);
      const at = stateHash(v);
      const struct = structureOf(v);
      flyOn(scene, v, scene.env(), 300);
      const later = stateHash(v);
      expect(later).not.toBe(at);
      restoreVessel(v, capture);
      expect(stateHash(v), name).toBe(at);
      expect(v.struct, `${name}: the structure cache is kept`).toBe(struct);
      flyOn(scene, v, scene.env(), 300);
      expect(stateHash(v), name).toBe(later);
      // The capture is not consumed.
      restoreVessel(v, capture);
      expect(stateHash(v), name).toBe(at);
    }
  });

  it('a capture from before a staging brings the dropped parts back', () => {
    const scene = buildScene(defs, 'stack-mid-staging');
    const v = scene.vessel;
    const capture = captureVessel(v);
    const at = stateHash(v);
    const parts = v.parts.length;
    const shed = flyOn(scene, v, scene.env(), 600);
    expect(shed).toBeGreaterThan(0);
    expect(v.parts.length).toBeLessThan(parts);
    const later = stateHash(v);
    restoreVessel(v, capture);
    expect(v.parts).toHaveLength(parts);
    expect(stateHash(v)).toBe(at);
    flyOn(scene, v, scene.env(), 600);
    expect(stateHash(v)).toBe(later);
  });
});

describe('a capture and the structure cache', () => {
  /** A capsule entering steeply enough to lose its crew to the g dose. */
  function steepEntry(angleDeg: number): { v: Vessel; env: ReturnType<typeof makeEnv> } {
    const env = makeEnv({ densityTable: STANDARD_DENSITY });
    const v = assembleVessel(defs, VEHICLE, { stagesAlreadyFired: 8 });
    const gamma = -angleDeg * DEG;
    v.r = { x: 0, y: env.radius + 100000, z: 0 };
    v.v = { x: 11000 * Math.cos(gamma), y: 11000 * Math.sin(gamma), z: 0 };
    v.q = quat.fromTo({ x: 0, y: 1, z: 0 }, v3.neg(v3.normalize(v.v)));
    return { v, env };
  }
  const step = (v: Vessel, env: ReturnType<typeof makeEnv>, n: number): void => {
    for (let i = 0; i < n && !v.destroyed; i++) {
      stepVessel(v, env, controls(), DT);
      env.advance(DT);
    }
  };

  it('a capture from before the crew was lost: the cache built since describes a vessel without crew and is dropped', () => {
    const report: string[] = [];
    for (const angle of [9, 15, 25]) {
      const { v, env } = steepEntry(angle);
      // Fly to a dose of 12 g s: the crew is alive, the limit is 15.
      let guard = 0;
      while (v.gDose < 12 && guard++ < 20000) step(v, env, 1);
      expect(v.crewAlive, `${angle} deg`).toBe(true);
      expect(v.gDose).toBeGreaterThanOrEqual(12);
      const capture = captureVessel(v);
      const copy = cloneVessel(v);
      const envCopy = makeEnv({ densityTable: STANDARD_DENSITY });
      envCopy.advance(env.ut - envCopy.ut);
      const under = structureOf(v);
      expect(under.crew).toBe(3);
      // On: the crew is lost, and the structure is rebuilt for a vessel without crew.
      let toLoss = 0;
      while (v.crewAlive && toLoss < 2000) {
        step(v, env, 1);
        toLoss++;
      }
      expect(v.crewAlive).toBe(false);
      step(v, env, 5);
      expect(structureOf(v).crew).toBe(0);
      expect(v.struct).not.toBe(under);
      // Back: the crew is alive, and the structure the vessel flies with says so.
      const after = toLoss + 5;
      restoreVessel(v, capture);
      env.advance(-after * DT);
      expect(v.crewAlive).toBe(true);
      expect(v.struct, 'a structure built after the capture is not kept').toBeNull();
      expect(structureOf(v).crew).toBe(3);
      // The flight from the capture is the flight of an independent copy of that state: the dose goes on
      // accumulating, the crew is lost at the same step, the end state is the same.
      const N = after + 240;
      step(v, env, N);
      step(copy, envCopy, N);
      expect(v.crewAlive).toBe(false);
      expect(v.gDose).toBe(copy.gDose);
      expect(stateHash(v), `${angle} deg`).toBe(stateHash(copy));
      report.push(`${angle} deg: crew lost ${toLoss} steps after the capture, dose ${v.gDose.toFixed(1)} g s`);
    }
    console.log(`restore across a crew loss: ${report.join('; ')}`);
  });

  it('the cache the capture was taken under is kept; one that was only invalidated since is rebuilt', () => {
    const scene = buildScene(defs, 'capsule-peak-heating');
    const v = scene.vessel;
    const under = structureOf(v);
    const capture = captureVessel(v);
    flyOn(scene, v, scene.env(), 50);
    restoreVessel(v, capture);
    expect(v.struct).toBe(under);
    // A capture taken while the vessel had no cache keeps none.
    v.struct = null;
    const bare = captureVessel(v);
    structureOf(v);
    restoreVessel(v, bare);
    expect(v.struct).toBeNull();
  });
});

describe('what a blob may not say', () => {
  const coasting = (): Vessel => buildScene(defs, 'coasting').vessel;

  it('a member of an enumeration this build does not have is refused, not read as a neutral value', () => {
    const hold = coasting();
    (hold as { hold: unknown }).hold = 'tethered';
    expect(() => decode(encode(hold))).toThrow(/unknown hold 255/);
    const surface = coasting();
    (surface as { surface: unknown }).surface = 'adrift';
    expect(() => decode(encode(surface))).toThrow(/unknown surface state 255/);
    const sas = coasting();
    (sas.sas as { mode: unknown }).mode = 'dance';
    expect(() => decode(encode(sas))).toThrow(/unknown SAS mode "dance"/);
    for (const bad of [hold, surface, sas]) {
      try {
        decode(encode(bad));
      } catch (e) {
        expect(e).toBeInstanceOf(VesselDecodeError);
        expect((e as VesselDecodeError).problem).toBe('format');
      }
    }
  });

  it('a parent that is not a part of the vessel, is the part itself, belongs to another craft or closes a loop is refused', () => {
    const outside = coasting();
    outside.parts[2]!.parent = 99;
    expect(() => decode(encode(outside))).toThrow(/its parent index 99 is not a part of the vessel/);
    const self = coasting();
    self.parts[2]!.parent = 2;
    expect(() => decode(encode(self))).toThrow(/its parent index 2 is not a part of the vessel/);
    const loop = coasting();
    loop.parts[1]!.parent = 2;
    loop.parts[2]!.parent = 1;
    expect(() => decode(encode(loop))).toThrow(/its parents form a loop/);
    // Craft are joined by links: a parent pointer into another craft is not a tree edge.
    const lib = dockingLibrary(defs);
    const a = ferry(lib, 'ferry-a');
    const b = ferry(lib, 'ferry-b');
    mate(a, partIndex(a, 'ferry-a/port'), b, partIndex(b, 'ferry-b/port'));
    computeMassProps(a);
    computeMassProps(b);
    dockMerge(a, b, partIndex(a, 'ferry-a/port'), partIndex(b, 'ferry-b/port'), 10);
    a.parts[partIndex(a, 'ferry-b/capsule')]!.parent = partIndex(a, 'ferry-a/port');
    expect(() => decode(encode(a, lib), lib)).toThrow(/its parent belongs to another craft/);
  });

  it('an embedded design is held to what the simulation reads of a vehicle before anything is built from it', () => {
    const lib = dockingLibrary(defs);
    const embed = (change: (design: Record<string, unknown>) => void): Uint8Array => {
      const v = ferry(lib, 'ferry-a');
      const design = JSON.parse(JSON.stringify(v.crafts[0]!.vehicle)) as Record<string, unknown>;
      change(design);
      v.crafts[0]!.vehicle = design as unknown as Vessel['crafts'][number]['vehicle'];
      // Written under a library that does not have the design: it travels in the blob.
      return encode(v, lib);
    };
    const decodeIn = (bytes: Uint8Array) => decode(bytes, lib);
    // Unchanged, it decodes: the design is read from the blob, not looked up.
    expect(decodeIn(embed(() => undefined)).vessel.crafts[0]!.vehicle.id).toBe('test-ferry');
    const parts = (d: Record<string, unknown>) => d['parts'] as Record<string, unknown>[];
    expect(() => decodeIn(embed((d) => (parts(d)[3]!['parent'] = 'nowhere')))).toThrow(/craft "ferry-a": the embedded design has a part "tank" whose parent "nowhere" it does not have/);
    expect(() => decodeIn(embed((d) => (parts(d)[1]!['parent'] = null)))).toThrow(/has 2 root parts/);
    expect(() => decodeIn(embed((d) => (parts(d)[2]!['id'] = 'capsule')))).toThrow(/has two parts "capsule"/);
    expect(() => decodeIn(embed((d) => (d['stageGroups'] = [{ id: 'capsule', label: 'x' }])))).toThrow(/in a stage group it does not list/);
    expect(() => decodeIn(embed((d) => (d['stages'] = [{ label: 'x' }])))).toThrow(/needs stages with actions/);
    expect(() => decodeIn(embed((d) => (d['cameras'] = {})))).toThrow(/needs cameras\.chase with its three distances/);
    expect(() => decodeIn(embed((d) => (d['parts'] = [])))).toThrow(/has no parts/);
    try {
      decodeIn(embed((d) => (d['cameras'] = {})));
    } catch (e) {
      expect((e as VesselDecodeError).problem).toBe('vehicle');
    }
  });

  it('the bytes do not depend on the order in which the fields of a state object were set', () => {
    const v = coasting();
    const shuffled = cloneVessel(v);
    for (const p of shuffled.parts) {
      p.modules = p.modules.map((m) => Object.fromEntries(Object.entries(m).reverse()) as typeof m);
      if (p.command) p.command = Object.fromEntries(Object.entries(p.command).reverse()) as unknown as typeof p.command;
    }
    expect(sameBytes(encode(v), encode(shuffled))).toBe(true);
    expect(stateHash(shuffled)).toBe(stateHash(v));
    // Version 2 wrote the keys in the order of the object, so there the same state had two encodings.
    const old = (x: Vessel): Uint8Array => encodeVessel(x, { defsHash: 't', refs: libraryResolver(defs), version: 2 });
    expect(sameBytes(old(v), old(shuffled))).toBe(false);
  });

  it('a piece written before pieces were craft becomes a craft of its own on load', () => {
    // The stack mid-staging sheds its first stage; written in version 2, the piece carried its parent's craft id.
    const scene = buildScene(defs, 'stack-mid-staging');
    const v = scene.vessel;
    const spawned: Vessel[] = [];
    const env = scene.env();
    for (let i = 0; i < 600 && spawned.length === 0; i++) {
      spawned.push(...stepVessel(v, env, controls({ throttle: 1 }), DT).spawned);
      env.advance(DT);
    }
    expect(spawned.length).toBeGreaterThan(0);
    const piece = spawned[0]!;
    const now = piece.crafts[0]!;
    expect(now.parent).toBe(v.crafts[0]!.craftId);
    // As version 2 had it: the parent's id, no lineage.
    const before = cloneVessel(piece);
    before.crafts[0]!.craftId = now.parent!;
    const blob = encodeVessel(before, { defsHash: 't', refs: libraryResolver(defs), version: 2 });
    const { vessel: loaded } = decode(blob);
    expect([loaded.crafts[0]!.craftId, loaded.crafts[0]!.parent, loaded.crafts[0]!.root]).toEqual([now.craftId, now.parent, now.root]);
    expect(loaded.id).toBe(piece.id);
    expect(stateHash(loaded)).toBe(stateHash(piece));
  });
});
