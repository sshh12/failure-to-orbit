/** The variables the provisioner states (deploy/railway/provision.mjs; nothing here contacts Railway): with them, and what the image sets, each service starts as production. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { bucketFromEnv } from '../../../deploy/packs/bucket';
import { mirrorFromEnv } from '../../../deploy/packs/packList';
import { settingsFromEnv } from '../../../server/config';
import { repoRoot } from '../../../tools/sim/realWorld';

type Vars = { always: Record<string, string>; once: Record<string, string> };
interface Provision {
  gameVariables(o: { shellDomain: string; opsToken?: string; packs: object }): Vars;
  shellVariables(o: { gameDomain: string; packs: object }): Vars;
  LOBBY_EPOCH_TICK: string;
}
const load = (): Promise<Provision> => import(pathToFileURL(path.join(repoRoot, 'deploy', 'railway', 'provision.mjs')).href) as Promise<Provision>;
const packs = { bucketName: 'b', endpoint: 'https://bucket.example', region: 'auto', accessKeyId: 'id', secretAccessKey: 'secret', urlStyle: 'virtual' };
const all = (v: Vars): Record<string, string> => ({ ...v.always, ...v.once, RAILWAY_ENVIRONMENT_NAME: 'production' });

it('the game starts as production, stands on the packs, and names the shell as their mirror', async () => {
  const p = await load();
  const env = all(p.gameVariables({ shellDomain: 'shell.example', packs }));
  const s = settingsFromEnv(env);
  expect(s).toMatchObject({ epochTick: Number(p.LOBBY_EPOCH_TICK), tilesDir: null, admissionCap: 20, operatorSwitch: false });
  expect(s.trustedProxies).toHaveLength(1);
  expect(bucketFromEnv('PACKS', env)).toMatchObject({ bucket: 'b', accessKeyId: 'id' });
  expect(mirrorFromEnv(env)).toMatchObject({ base: 'https://shell.example/p/', mode: 'slices' });
});

it('an operator\'s token is a new random one unless it is given, and belongs to what a second run keeps', async () => {
  const p = await load();
  const token = (o: { opsToken?: string } = {}): string => p.gameVariables({ shellDomain: 's', packs, ...o }).once['OPS_TOKEN']!;
  expect(token().length).toBeGreaterThanOrEqual(32);
  expect(token()).not.toBe(token());
  expect(token({ opsToken: 'the-operator-has-one' })).toBe('the-operator-has-one');
});

it('the page is given secure addresses only', async () => {
  const { always } = (await load()).shellVariables({ gameDomain: 'game.example', packs });
  expect([always['ENDPOINT_GATE'], always['ENDPOINT_API'], always['ENDPOINT_PUB']]).toEqual(['wss://game.example', 'https://game.example', 'https://game.example']);
});
