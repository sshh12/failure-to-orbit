/** The makers of a library of definitions (./build.ts): one for all who read documents by it, so a module is made once. */
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { FormDef } from '@/core/contracts/form';
import { jointPose } from '@/core/form/pose';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { channelsOf } from '../modules';
import { boxTree, setOfForm, setOfPart, surfaceIndex } from '../support/set';
import type { PartRuntime } from '../vessel/types';
import type { Makers } from './build';
import { buildCraft } from './craft';

const made = new WeakMap<DefLibrary, Makers>();
const NO_FORM: Omit<FormDef, 'solids'> = { id: 'tunnel', envelope: { min: [0, 0, 0], max: [0, 0, 0] }, joints: [], drive: [], ladders: [], doors: [], zones: [], stations: [], sockets: [], marks: [], rails: [], uses: [], panes: [], rest: {} };

export function makersFor(defs: DefLibrary): Makers {
  let m = made.get(defs);
  if (m === undefined) made.set(defs, (m = newMakers(defs)));
  return m;
}

function newMakers(defs: DefLibrary): Makers {
  const { surfaces } = defs;
  const ids = Object.keys(surfaces.classes);
  const publishedBy = (p: PartRuntime): ((channel: string) => number | undefined) => {
    const c = channelsOf(p);
    return (channel) => {
      const i = c?.names.indexOf(channel) ?? -1;
      return i < 0 ? undefined : c!.values[i];
    };
  };
  return {
    craft: (doc) => buildCraft(defs, doc),
    solid: (p) => (p.def.form ? setOfForm(p.def as PartDef & { form: FormDef }, surfaces, publishedBy(p)) : setOfPart(p, surfaceIndex(surfaces, surfaces.default))),
    joint(p, joint) {
      const out = { p: v3.zero(), q: quat.identity() };
      const j = p.def.form?.joints[joint - 1];
      return j === undefined ? out : jointPose(p.def.form!, j.id, channelsOf(p), out);
    },
    hulls: (solids, surface) => setOfForm({ form: { ...NO_FORM, solids: solids.map((points) => ({ kind: 'hull', points: [...points], surface: ids[surface] ?? surfaces.default })) } }, surfaces),
    tree: boxTree,
  };
}
