/** One launched, placed or restocked thing. Never changes, never reused; survives docking, anchoring, lifting and going home. */
export type CraftId = string;
/** Whatever carries crafts in flight now. Changes at every dock, split and lift. Never store it as a reference. */
export type VesselId = string;
/** Craft and part: the lasting name of a part. Two fields, so nobody has to take a string apart. */
export interface PartKey {
  craft: CraftId;
  part: string;
}
/** Tells the type checker what a string names. Any plain string fits; the id of one kind does not fit where another is asked. */
type IdOf<K extends string> = string & { readonly [named]?: K };
declare const named: unique symbol;
export type AccountId = IdOf<'account'>;
export type CrewId = string;
export type PersonId = string;
export type SettlementId = string;
export type PlaceId = string;
export type RosterEntryId = string;
export type GoalId = string;
/**
 * Who acts: an account's own session (then it is the account id) or one goal (then it is the goal id). One issuer, never equal.
 * What is done and where goes by the principal; what is allowed, owned and owed goes by its account (`Principal.account`).
 */
export type PrincipalId = IdOf<'principal'>;
/** An account or a crew: both ids come from one issuer and are never equal, so one table lookup says which. */
export type OwnerId = AccountId | CrewId;
/** Owner of what belongs to nobody in particular. No issuer makes this id. */
export const WORLD_OWNER = '#world';
