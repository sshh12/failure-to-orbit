/**
 * Films a scene of the game while it is played, for real and in real time.
 *
 *   npm run stack -- --page=build -- node tools/dev/heavy.mjs --class=gpu --label=film -- npx tsx tools/film/record.ts launch
 *   npx tsx tools/film/record.ts <scene> --base=<address of the page> [--name=<recording>]
 *
 * A scene is a module under tools/film/scenes: it opens the cameras and plays, or watches what others do. The recording is
 * out/film/recordings/<name> (recording.ts): the pictures and sound of each camera, uncut, and the log. A recorder that is killed
 * loses nothing it has filmed. Then tools/film/edit.ts makes the film, and tools/film/check.ts looks at it.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { film, type Scene } from './studio';

const argv = process.argv.slice(2);
const option = (name: string): string | undefined => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const scene = argv.find((a) => !a.startsWith('--')) ?? '';
const base = option('base') ?? process.env.STACK_URL;
if (!/^[a-z0-9-]+$/.test(scene) || !base) {
  console.error('usage: npx tsx tools/film/record.ts <scene> --base=<address of the page> [--name=<recording>]');
  process.exit(2);
}
const name = option('name') ?? scene;
const { default: play } = (await import(pathToFileURL(path.join(import.meta.dirname, 'scenes', `${scene}.ts`)).href)) as { default: Scene };
await film(play, { base, name, dir: path.resolve('out', 'film', 'recordings', name) });
process.exit(0);
