/**
 * WHAT A VERB OF THE USE BUTTON IS, and what it may read and change. Both sides offer from the same state; the server judges the press
 * again. What only the server can say (a seat, a door) is told by it and never shown before.
 */
import type { Access } from '@/core/contracts/assembly';
import type { FormDef, PartChannels } from '@/core/contracts/form';
import type { Pose } from '@/core/contracts/frames';
import type { AccountId, CraftId, PartKey } from '@/core/contracts/ids';
import type { DriveModuleDef } from '@/core/contracts/machines';
import type { Person, PersonHold, PersonRules, UseVerb } from '@/core/contracts/person';
import type { Vec3 } from '@/core/math/vec3';

/** Why a way is none. What is behind a wall is not offered at all. */
export const IN_THE_WAY = 'Something is in the way';
export const TOO_FAR = 'Too far away';
export const NOT_THEIRS = 'Its owner lets nobody else do that';

/** A form within reach: a part of a craft, of a settlement or of a world thing at home. The same for all three. */
export interface NearForm {
  key: PartKey;
  /** The craft whose rights count. */
  craft: CraftId;
  /** What the part is called. */
  name: string;
  form: FormDef;
  /** Where its joints stand. */
  channels: PartChannels | null;
  /** Part axes in the person's frame. */
  pose: Pose;
}

/** A joint that something moves: where it stands, and where it was last sent. */
export interface Driven {
  def: DriveModuleDef;
  q: number;
  to: number;
  shut: number;
  open: number;
}

export interface OfferSink {
  /** `at`: where a hand takes it, in the person's frame. What is out of reach is dropped here. `other`: what is not the verb's own. */
  add(use: UseKind, near: NearForm, item: string, label: string, at: Vec3, other?: { say?: string; hold?: number; reach?: number }): void;
}

/** What a use sees and may do. A replica makes one from what it predicts, the server from what is so. */
export interface UseContext {
  readonly person: Person;
  readonly rules: PersonRules;
  /** In the person's frame. */
  readonly eye: Vec3;
  readonly look: Vec3;
  readonly near: readonly NearForm[];
  /** Pa of the air outside. */
  readonly outside: number;
  /** What they are in goes so fast over the ground, m/s. */
  readonly speed: number;
  /** Null: nothing moves that joint. */
  drive(key: PartKey, joint: string): Driven | null;
  /** Nothing solid is between the eye and a place of the person's frame. */
  clear(at: Vec3): boolean;
  /** Who sits or lies there, or is on their way there. */
  taken(key: PartKey, station: string): AccountId | null;
  mayUse(craft: CraftId, act: keyof Access): boolean;
  /** Why there is no way into a station, or out of the one they hold; null = there is one. */
  readonly way: { into(key: PartKey, station: string): string | null; out(): string | null };
  /**
   * Vehicles that lie on their side: whether one has to be set upright, why it cannot be now, and doing it. Null where nothing turns
   * them.
   */
  readonly upset: { is(key: PartKey): boolean; why(key: PartKey): string | null; right(key: PartKey): void } | null;
  /** All a use may change, so that prediction, journal and directory see one list. */
  readonly do: {
    /** By the way `way` found. */
    sit(key: PartKey, station: string): void;
    leave(): void;
    /** Onto a timed line of a ladder, which may be on a joint. */
    path(to: PersonHold, on?: string): void;
    /** Hands on a ladder or a rail, `s` metres along it. */
    hold(key: PartKey, item: string, s: number, on?: string): void;
    letGo(): void;
    /** `to`: a position, or one of the drive by its name. Null, or why it does not go: a lift with too much on it. */
    joint(key: PartKey, joint: string, to: number | string): string | null;
  };
}

export interface UseKind extends UseVerb {
  /** A hand has to get to it: what is behind something solid is not offered. */
  readonly touch?: boolean;
  /** Things of this verb near the person. */
  offers(c: UseContext, out: OfferSink): void;
  /** Judged at the act's tick on the server and before the press on the client. Null = go, else one sentence. */
  check(c: UseContext, key: PartKey, item: string): string | null;
  /** Done; a sentence where it turned out not to be possible after all. */
  run(c: UseContext, key: PartKey, item: string): string | null | void;
  /** Who has it, where only one can. */
  by?(c: UseContext, key: PartKey, item: string): AccountId | null;
}
