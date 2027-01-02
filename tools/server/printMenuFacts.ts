/** Prints the menu's table of ships and places (menuFacts.ts) of the repository it is started in. The image's build runs it: it leans on src, data/defs and deploy/place-packs.json only. */
import { fsDefSource } from '../../src/core/defs/fsSource';
import { loadDefs } from '../../src/core/defs/loader';
import { menuFacts } from './menuFacts';

process.stdout.write(JSON.stringify(menuFacts(await loadDefs(fsDefSource()))));
