import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';

/**
 * A NARROW LINK, 6 kB/s with a burst of 24 kB/s: what the budget's rules (order, loan, burst, backlog) are held to.
 * The rules' own rate is wide enough that a wreck rarely makes the sender choose, so a case about choosing states it.
 */
export const NARROW = { bytesPerSecond: 6000, burstBytesPerSecond: 24_000 } as const;
export const NARROW_LIMITS = { downstreamBytesPerSecond: NARROW.bytesPerSecond, downstreamBurstBytesPerSecond: NARROW.burstBytesPerSecond } as const;
export const NARROW_RULES: UniverseRules = { ...DEFAULT_UNIVERSE_RULES, limits: { ...DEFAULT_UNIVERSE_RULES.limits, ...NARROW_LIMITS } };
