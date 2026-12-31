/**
 * The page's entry (index.html: `<script type="module" src="/src/gate/boot.ts" data-fto-gate>`): start the
 * capability gate, which loads the program the page names only after a pass. In a build this module is
 * compiled into the page itself (tools/server/gatePlugin.ts).
 */
import { startGate } from './index';
import { wakeServer } from './wake';

wakeServer();
void startGate();
