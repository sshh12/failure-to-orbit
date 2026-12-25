/** The glass of any scheme on an empty page, for the seats no flight of the game has yet. */
import { definitionsAhead } from '@/app/defsAhead';
import { profileOf } from '@/core/defs/controls';
import { loadDefs } from '@/core/defs/loader';
import { CONDITIONS } from '@/input/hands';
import { glassOf, joinScheme } from '@/input/schemes';
import { createGlass, createHolding } from '@/ui';

/** Draws what a person with this profile has under their thumbs in a mode, on the whole page. */
export async function mount(id: string, mode: string): Promise<void> {
  const defs = await loadDefs(definitionsAhead('/defs'));
  const scheme = joinScheme(defs.schemes![profileOf(defs, id).scheme]!, defs.schemes!['common']!);
  document.body.replaceChildren();
  const host = document.body.appendChild(document.createElement('div'));
  host.style.cssText = 'position:fixed;inset:0;background:linear-gradient(#27415e,#8a7a5c)';
  const holding = createHolding(host);
  holding.look();
  const glass = createGlass();
  host.append(glass.root);
  glass.lay(glassOf(scheme.modes.find((m) => m.id === mode)!, new Set(CONDITIONS)), holding.now!.screen, null);
  glass.setVisible(true);
  glass.setBare(true);
  glass.draw({ grips: [], pushes: {}, levers: {}, on: new Set(), lead: null, holding: null, ring: null });
}
