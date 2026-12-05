const secondsPerDay = 24 * 60 * 60;

export const minimumSyncRetentionSeconds = 30 * secondsPerDay;
export const replayGrantTtlMs = 7 * secondsPerDay * 1_000;
export const predecessorRetentionSeconds = minimumSyncRetentionSeconds + replayGrantTtlMs / 1_000;

// A newly issued grant can name a predecessor from the full historical window.
// Retention adds one grant lifetime so that dependency remains usable until expiry.
export function oldestReplayPredecessor(grantExpiresAt: string): string {
  return new Date(Date.parse(grantExpiresAt) - predecessorRetentionSeconds * 1_000).toISOString();
}
