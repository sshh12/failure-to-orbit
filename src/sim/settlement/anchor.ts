/**
 * FROM VESSEL TO SETTLEMENT AND BACK. A craft that is anchored leaves its vessel and becomes a module at the very place it stood; a
 * module that is lifted is a vessel again, asleep at the very place it stood. The craft keeps its id both ways.
 */
import type { CraftDoc, LinkDoc, SettlementModule } from '@/core/contracts/settlement';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { defaultControlPart, emptyVessel } from '../vessel/assemble';
import { originOf, parseSoloId, rootedOf, rootPiece, setRooted } from '../vessel/ident';
import { computeMassProps } from '../vessel/massProps';
import { settleStored } from '../vessel/structure';
import type { PartRuntime, Vessel } from '../vessel/types';
import type { Makers } from './build';
import { holdOn, standsAt } from '../support/hold';

/** The document of one craft of a vessel. */
export type DocumentOf = (vessel: Vessel, craft: number) => CraftDoc;

/** Craft `craft` of a vessel at rest on a body, as a module that stands where it stands. */
export function moduleOf(vessel: Vessel, craft: number, documentOf: DocumentOf, make: Makers): SettlementModule {
  const at = standsAt(vessel);
  if (at === null) throw new Error(`"${vessel.id}" is not at rest on the ground`);
  const doc = documentOf(vessel, craft);
  const root = vessel.parts.find((p) => p.craft === craft && p.instanceId === doc.root) ?? lostRoot(vessel, craft, doc, make);
  // (The first part's place is the hold's to the bit: turning by nothing would cost the last digit.)
  const there = root.pos.x === 0 && root.pos.y === 0 && root.pos.z === 0 && root.rot.w === 1;
  const p = there ? at.p : v3.add(at.p, quat.rotate(at.q, root.pos));
  const q = there ? at.q : quat.normalize(quat.mul(at.q, root.rot));
  return { ...doc, p: v3.toTuple(p), q: quat.toTuple(q), slot: null };
}

/** Where the root part of a craft that has lost it would be, by one that is left. */
function lostRoot(vessel: Vessel, craft: number, doc: CraftDoc, make: Makers): Pick<PartRuntime, 'pos' | 'rot'> {
  const left = vessel.parts.find((p) => p.craft === craft)!;
  const whole = make.craft(doc).parts.find((p) => p.instanceId === left.instanceId);
  if (whole === undefined) throw new Error(`the document of "${doc.craft}" does not hold its part "${left.instanceId}"`);
  const rot = quat.normalize(quat.mul(left.rot, quat.conj(whole.rot)));
  return { rot, pos: v3.sub(left.pos, quat.rotate(rot, whole.pos)) };
}

/** Every craft of the vessel as a module, and what joins them. */
export function modulesOf(vessel: Vessel, documentOf: DocumentOf, make: Makers): { modules: SettlementModule[]; links: LinkDoc[] } {
  const key = (i: number): LinkDoc['a'] => ({ craft: vessel.crafts[vessel.parts[i]!.craft]!.craftId, part: vessel.parts[i]!.instanceId });
  return {
    modules: vessel.crafts.map((_, i) => moduleOf(vessel, i, documentOf, make)),
    links: vessel.links.map((l) => ({ a: key(l.a), b: key(l.b), roll: l.roll, join: l.join, gap: l.gap })),
  };
}

/**
 * The module as a vessel of its own, asleep where it stands on `body`; whoever takes it up puts it on a clock. Its vessel id is a new one:
 * the count of its root part goes up as at every division, so no id is ever borne twice.
 */
export function vesselOf(module: SettlementModule, body: string, make: Makers): Vessel {
  const { parts, craft: record } = make.craft(module);
  const craft = { ...record };
  const first = parts[0];
  if (first === undefined) throw new Error(`nothing is left of "${module.craft}"`);
  const root = parts.find((p) => p.instanceId === craft.root) ?? first;
  const vessel = emptyVessel(craft.craftId, craft.name, craft);
  const back = quat.conj(first.rot);
  const there = first.pos.x === 0 && first.pos.y === 0 && first.pos.z === 0 && first.rot.w === 1;
  vessel.parts = parts.map((p) => ({ ...p, craft: 0, ...(there ? {} : { pos: quat.rotate(back, v3.sub(p.pos, first.pos)), rot: quat.normalize(quat.mul(back, p.rot)) }) }));
  const p = v3.fromTuple(module.p);
  const q = quat.fromTuple(module.q);
  vessel.hold = holdOn('asleep', { kind: 'body', body }, there ? p : v3.add(p, quat.rotate(q, first.pos)), there ? q : quat.normalize(quat.mul(q, first.rot)));
  vessel.surface = 'landed';

  const own = vessel.parts[parts.indexOf(root)]!;
  const origin = originOf(vessel, own);
  const borne = craft.solo === undefined ? null : parseSoloId(craft.solo);
  if (borne !== null && borne.craft === origin.craft && borne.name === origin.name) setRooted(craft, own, Math.max(borne.count, rootedOf(vessel, own)));
  const next = rootPiece(craft, own);
  craft.solo = next.solo;
  setRooted(craft, own, next.rooted);
  vessel.id = next.solo;

  vessel.helm.controlPart = defaultControlPart(vessel, 0);
  settleStored(vessel);
  computeMassProps(vessel);
  return vessel;
}
