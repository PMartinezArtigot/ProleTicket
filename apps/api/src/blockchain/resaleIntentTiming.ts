// The public testnet can require several RPC cooldown intervals. Only listing
// registration gets a larger window; cancellation and local Hardhat retain 120s.
export type ResaleIntentPurpose = "standard" | "listing";
export const INTENT_LIFETIME = 120n;
export const TESTNET_LISTING_INTENT_LIFETIME = 600n;
export function resaleIntentLifetime(testnet: boolean, purpose: ResaleIntentPurpose) {
  return testnet && purpose === "listing" ? TESTNET_LISTING_INTENT_LIFETIME : INTENT_LIFETIME;
}
export function resaleDeadlineFor(dbTime: bigint, limit: bigint, testnet: boolean, purpose: ResaleIntentPurpose) {
  const max = dbTime + resaleIntentLifetime(testnet, purpose);
  return max < limit ? max : limit;
}
export function resaleDeadlineValid(deadline: bigint, chainTime: bigint, dbTime: bigint, limit: bigint, testnet: boolean, purpose: ResaleIntentPurpose) {
  return deadline > chainTime && deadline > dbTime && deadline <= limit &&
    deadline <= dbTime + resaleIntentLifetime(testnet, purpose);
}
