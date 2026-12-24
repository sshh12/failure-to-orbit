/** One launched, placed or restocked thing. Never changes, never reused; survives docking, anchoring, lifting and going home. */
export type CraftId = string;
/** Whatever carries crafts in flight now. Changes at every dock, split and lift. Never store it as a reference. */
export type VesselId = string;
/** Craft and part: the lasting name of a part. Two fields, so nobody has to take a string apart. */
export interface PartKey {
  craft: CraftId;
  part: string;
}
export type AccountId = string;
export type CrewId = string;
export type PersonId = string;
export type SettlementId = string;
export type PlaceId = string;
export type RosterEntryId = string;
export type GoalId = string;
/** Who acts: an account's own session (then it is the account id) or one goal (then it is the goal id). One issuer, never equal. */
export type PrincipalId = AccountId | GoalId;
/** An account or a crew: both ids come from one issuer and are never equal, so one table lookup says which. */
export type OwnerId = AccountId | CrewId;
/** Owner of what belongs to nobody in particular. No issuer makes this id. */
export const WORLD_OWNER = '#world';
