/** The scenes of tests/render/liteScenes.ts on a page's canvas, with the ground, the maps and the models the game has. */
import { definitionsAhead } from '@/app/defsAhead';
import { resolveDelivery } from '@/app/delivery';
import { loadDefs } from '@/core/defs/loader';
import { acquireGpu } from '@/core/gpu/device';
import { readPack, type Pack } from '@/core/packs';
import { createLiteRenderer, LITE_PIPELINES } from '@/render/lite';
import { createLiteCraft } from '@/render/lite/craft';
import { packLooks } from '@/render/shared/looks';
import { createTileSource } from '@/terrain/tileSource';
import { createTerrainProvider } from '@/terrain';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { PEOPLE_SCENES } from '../../render/litePeople';
import { sceneOf, type Scene, type SceneId, type SceneState } from '../../render/liteScenes';

export interface Drawn {
  draws: number;
  triangles: number;
  /** The most of a frame while the camera flies in and out. */
  most: { draws: number; triangles: number; ground: number };
  tiles: number;
  memoryMB: number;
  pipelines: number;
  /** Script of a frame, milliseconds: half of all frames, and one in twenty. */
  script: [number, number];
  notShown: number;
}

export interface DrawnPeople {
  /** The most of a frame in a few seconds. */
  draws: number;
  triangles: number;
  people: number;
  /** Where the chest of everybody but oneself is in the picture, shares of its width and height, and how much of its height is a metre there; `shade`: where on the ground its shadow falls, of who stands on it. */
  at: { id: string; x: number; y: number; metre: number; shade: { x: number; y: number } | null }[];
}

/** `packs`: name -> address of the packs looks come from; null: they are made on the page. */
export async function open(packs: Record<string, string> | null): Promise<{ draw(id: SceneId, state?: SceneState): Promise<Drawn>; people(name: keyof typeof PEOPLE_SCENES): Promise<DrawnPeople>; empty(): Promise<void>; said: string[] }> {
  const said: string[] = [];
  const frame = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve));
  document.body.innerHTML = '<canvas style="position:fixed;inset:0;width:100vw;height:100vh"></canvas>';
  const canvas = document.querySelector('canvas')!;
  const [width, height] = [Math.round(canvas.clientWidth * devicePixelRatio), Math.round(canvas.clientHeight * devicePixelRatio)];
  Object.assign(canvas, { width, height });
  const defs = await loadDefs(definitionsAhead('/defs'));
  const delivery = await resolveDelivery({ fetch: window.fetch.bind(window), pageUrl: location.href, askEndpoints: false });
  const gpu = await acquireGpu({ want: 'lite', onError: (m) => said.push(m) });
  const r = await createLiteRenderer(canvas, gpu, defs, { onError: (m) => said.push(m), tileSource: delivery.spec, makeSource: createTileSource, readerReady: delivery.begin() });
  await r.warm();
  r.resize(width, height);
  const opened = new Map<string, Promise<Pack | null>>();
  const fetched = (of: string): Promise<Pack | null> => {
    let p = opened.get(of);
    if (!p) opened.set(of, (p = packs![of] ? fetch(packs![of]!).then(async (a) => (a.ok ? readPack(await a.arrayBuffer()) : null)) : Promise.resolve(null)));
    return p;
  };
  let onFoot = false;
  const craft = createLiteCraft(r, defs, { groundHeight: (bodyId, dir) => (onFoot && terrain.bodyLoaded(bodyId) ? terrain.heightAt(bodyId, dir) : null), painter: { pages: ['flight', 'orbit', 'systems'], paint: () => undefined }, ...(packs ? { looks: packLooks(fetched) } : {}) });
  for (const f of [craft.vessels, craft.site, craft.effects]) await r.addFeature(f);
  const terrain = await createTerrainProvider(defs, createTileSource(delivery.spec), { preload: [] });
  /** The scene on the ground that is there: where it asks for a height the terrain is read first. */
  const standing = async (id: SceneId, state?: SceneState): Promise<Scene> => {
    let at: { bodyId: string; dir: Vec3 } | null = null;
    sceneOf(defs, id, (bodyId, dir) => {
      at = { bodyId, dir };
      return 0;
    });
    const place = at as { bodyId: string; dir: Vec3 } | null;
    if (!place) return sceneOf(defs, id);
    await terrain.loadBody(place.bodyId, id);
    await terrain.loadDisc(place.bodyId, place.dir, 500, id, 'stable');
    return sceneOf(defs, id, (bodyId, dir) => terrain.heightAt(bodyId, dir), state);
  };
  let last: Scene | null = null;
  return {
    said,
    async people(name) {
      const { scene: id, state, with: live } = PEOPLE_SCENES[name];
      const scene = await standing(id, state);
      onFoot = true;
      const at = (t: number): Scene => live(defs, { ...scene, snapshot: { ...scene.snapshot, ut: scene.snapshot.ut + t } }, t, (bodyId, dir) => terrain.heightAt(bodyId, dir));
      const out: DrawnPeople = { draws: 0, triangles: 0, people: 0, at: [] };
      const { stats } = craft.vessels;
      const many = at(0).snapshot.people!.length;
      for (let calm = 0, i = 0; calm < 60 && i < 3000; i++) {
        await frame();
        r.render(at(0).snapshot, at(0).camera, [], 1 / 60);
        calm = r.isIdle() && stats.people >= many ? calm + 1 : 0;
      }
      for (let i = 0; i <= 200; i++) {
        await frame();
        last = at(i / 60);
        r.render(last.snapshot, last.camera, [], 1 / 60);
        out.draws = Math.max(out.draws, r.meshes.draws);
        out.triangles = Math.max(out.triangles, r.meshes.triangles);
      }
      out.people = stats.people;
      const { camera, snapshot } = last!, tan = Math.tan(camera.fovY / 2);
      const star = snapshot.bodies.find((b) => b.id === snapshot.starId)!;
      for (const { id: person, own, mode, poseRoot, frame: on } of snapshot.people!) {
        if (own) continue;
        const up = quat.rotate(poseRoot.q, v3.unitZ()), high = mode === 'station' || mode === 'float' ? 0.3 : 1.25;
        const inPicture = (p: Vec3): { x: number; y: number; metre: number } => {
          const seen = quat.rotateInv(camera.qViewToRoot, v3.sub(p, camera.positionRoot)), metre = 1 / (-seen.z * tan * 2);
          return { x: 0.5 + (seen.x * metre * height) / width, y: 0.5 - seen.y * metre, metre };
        };
        const chest = v3.addScaled(poseRoot.p, up, high), light = v3.normalize(v3.sub(star.rRoot, chest)), rises = v3.dot(light, up);
        out.at.push({ id: person, ...inPicture(chest), shade: on.kind === 'body' && rises > 0.1 ? inPicture(v3.addScaled(chest, light, -high / rises)) : null });
      }
      return out;
    },
    /** The last of those pictures without anybody. */
    async empty() {
      const { camera, snapshot } = last!;
      for (let i = 0; i < 3; i++) {
        await frame();
        r.render({ ...snapshot, people: [] }, camera, [], 1 / 60);
      }
    },
    async draw(id, state) {
      const scene = await standing(id, state);
      onFoot = false;
      for (let calm = 0, i = 0; calm < 60 && i < 3000; i++) {
        await frame();
        r.render(scene.snapshot, scene.camera, [], 1 / 60);
        calm = r.isIdle() ? calm + 1 : 0;
      }
      if (!r.isIdle()) said.push(`${id}: not all of it came: ${r.busy().join()}`);
      const times: number[] = [];
      for (let i = 0; i < 90; i++) {
        await frame();
        const t = performance.now();
        r.render(scene.snapshot, scene.camera, [], 1 / 60);
        times.push(performance.now() - t);
      }
      times.sort((a, b) => a - b);
      const [draws, triangles, tiles] = [r.meshes.draws, r.meshes.triangles, r.groundStats.drawn];
      const most = { draws: 0, triangles: 0, ground: 0 };
      const { camera } = scene;
      const ahead = quat.rotate(camera.qViewToRoot, { x: 0, y: 0, z: -1 });
      const way = { pad: 90, orbit: 20, moon: 14, forty: 260, town: 30, window: 0, doors: 12, deck: 12, bridge: 20, hangar: 60 }[id];
      for (let i = 0; i < 360; i++) {
        await frame();
        r.render(scene.snapshot, { ...camera, positionRoot: v3.addScaled(camera.positionRoot, ahead, (way * (1 - Math.cos((i / 180) * Math.PI))) / 2) }, [], 1 / 60);
        const { vessels, site } = craft;
        most.draws = Math.max(most.draws, r.meshes.draws);
        most.triangles = Math.max(most.triangles, r.meshes.triangles);
        most.ground = Math.max(most.ground, r.meshes.triangles - vessels.stats.triangles - vessels.stats.shadowTriangles - site.stats.triangles - site.stats.shadowTriangles);
      }
      // The eye is used to where it is again.
      for (let i = 0; i < 20; i++) {
        await frame();
        r.render(scene.snapshot, camera, [], 1);
      }
      return { draws, triangles, most, tiles, memoryMB: Math.round(r.memory.bytes / 1048576), pipelines: LITE_PIPELINES.length, script: [times[45]!, times[85]!], notShown: craft.vessels.stats.notShown };
    },
  };
}
