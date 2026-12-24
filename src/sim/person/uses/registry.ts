import type { FormDef } from '@/core/contracts/form';
import type { Pose } from '@/core/contracts/frames';
import type { AccountId, CraftId, PartKey } from '@/core/contracts/ids';
import type { Person, PersonBody, PersonHold, PersonRules, UseVerb } from '@/core/contracts/person';
import type { SettlementDeed } from '@/core/contracts/settlement';
import type { Access } from '@/core/contracts/assembly';
import type { Vec3 } from '@/core/math/vec3';

/** A form within reach: a part of a craft, of a settlement or of a world thing at home. The same for all three. */
export interface NearForm {
  key: PartKey;
  /** The craft whose rights count. */
  craft: CraftId;
  form: FormDef;
  /** Part axes in the person's frame; what a joint carries is moved by `joint`. */
  pose: Pose;
}

export interface OfferSink {
  /** `at`: where a hand takes it, in the person's frame. `say` and `hold`: other than the verb's own. What is out of reach is dropped here. */
  add(use: UseKind, key: PartKey, item: string, label: string, at: Vec3, say?: string, hold?: number): void;
}

/** What a use sees and may do. The client makes one from what it predicts, the server from what is so. */
export interface UseContext {
  person: Person;
  rules: PersonRules;
  tick: number;
  /** In the person's frame. */
  eye: Vec3;
  look: Vec3;
  near: readonly NearForm[];
  joint(key: PartKey, joint: string): { q: number; moving: boolean };
  /** Pa in a zone; '' = outdoors. */
  pressure(key: PartKey, zone: string): number;
  /** Who sits or lies there. */
  taken(key: PartKey, station: string): AccountId | null;
  mayUse(craft: CraftId, act: keyof Access): boolean;
  /** All a use may change, so that prediction, journal and directory see one list. */
  do: {
    path(to: PersonHold): void;
    joint(key: PartKey, joint: string, to: number | string): void;
    act(key: PartKey, module: string, order: string, value?: number): void;
    body(b: Partial<PersonBody>): void;
    settlement(deed: SettlementDeed): void;
  };
  server: boolean;
}

export interface UseKind extends UseVerb {
  /** Things of this verb near the person. */
  offers(c: UseContext, out: OfferSink): void;
  /** Judged at the act's tick on the server and before the press on the client. Null = go, else one sentence. */
  check(c: UseContext, key: PartKey, item: string): string | null;
  run(c: UseContext, key: PartKey, item: string): void;
}
