/**
 * The corpus of vessel blobs: each entry is a scene of ../codecScenes.ts or ./fleetScenes.ts as the codec wrote it,
 * `<scene>.v<version>.bin`, listed in corpus.json with the state hash of the vessel it was written from.
 * ../codec.test.ts decodes every entry and compares the hash, so a change of the layout or of the hash that did not
 * raise the version is caught.
 *
 * This script adds the blobs that are missing; it never rewrites one of the present version. Blobs of another version
 * are dropped: a build reads one version. Before the list is written every blob is decoded and must give the hash of
 * its scene, so the list cannot be brought into agreement with a decode that went wrong.
 *
 *   npx tsx tests/unit/sim-vessel/corpus/record.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODEC_VERSION, contentHash, decodeVessel, encodeVessel, libraryResolver, stateHash } from '@/sim/vessel';
import { buildScene, SCENE_NAMES } from '../codecScenes';
import { buildFleetScene, FLEET_SCENE_NAMES } from './fleetScenes';
import { loadLibrary } from '../helpers';

export interface CorpusEntry {
  file: string;
  scene: string;
  version: number;
  /** Library hash in the blob's header, bytes of the blob, and the state hash of the vessel that was written. */
  defsHash: string;
  bytes: number;
  parts: number;
  stateHash: string;
}

const dir = path.dirname(fileURLToPath(import.meta.url));
const listFile = path.join(dir, 'corpus.json');
const defs = await loadLibrary();
// The codec scenes of ../codecScenes.ts and the fleet's (./fleetScenes.ts: every vehicle of the fleet).
const ALL_SCENES: readonly string[] = [...SCENE_NAMES, ...FLEET_SCENE_NAMES];
const sceneOf = (name: string): { vessel: ReturnType<typeof buildScene>['vessel'] } => ((SCENE_NAMES as readonly string[]).includes(name) ? buildScene(defs, name as (typeof SCENE_NAMES)[number]) : buildFleetScene(defs, name));
const refs = libraryResolver(defs);
const defsHash = contentHash({ parts: defs.parts, vehicles: defs.vehicles });
const recorded: CorpusEntry[] = fs.existsSync(listFile) ? (JSON.parse(fs.readFileSync(listFile, 'utf8')) as CorpusEntry[]) : [];
for (const e of recorded) if (e.version !== CODEC_VERSION) fs.rmSync(path.join(dir, e.file), { force: true });
const list = recorded.filter((e) => e.version === CODEC_VERSION);
for (const scene of ALL_SCENES) {
  const file = `${scene}.v${CODEC_VERSION}.bin`;
  if (list.some((e) => e.file === file)) {
    console.log(`${file}: in the corpus, left alone`);
    continue;
  }
  const s = sceneOf(scene);
  const bytes = encodeVessel(s.vessel, { defsHash, refs });
  fs.writeFileSync(path.join(dir, file), bytes);
  list.push({ file, scene, version: CODEC_VERSION, defsHash, bytes: bytes.length, parts: s.vessel.parts.length, stateHash: stateHash(s.vessel) });
  console.log(`${file}: ${bytes.length} bytes, ${s.vessel.parts.length} parts, state ${stateHash(s.vessel)}`);
}
// Re-derive the hashes under the present hash definition, holding every blob to the scene it was written from.
const sceneHash = new Map<string, string>();
for (const scene of ALL_SCENES) sceneHash.set(scene, stateHash(sceneOf(scene).vessel));
for (const e of list) {
  const want = sceneHash.get(e.scene);
  if (want === undefined) throw new Error(`${e.file}: scene "${e.scene}" is not built any more`);
  const { vessel } = decodeVessel(new Uint8Array(fs.readFileSync(path.join(dir, e.file))), { resolver: refs });
  const got = stateHash(vessel);
  if (got !== want) throw new Error(`${e.file}: decodes to ${got}, its scene is ${want}: the blob no longer decodes to the state it was written from`);
  e.stateHash = want;
}
fs.writeFileSync(listFile, `${JSON.stringify(list, null, 1)}\n`);
