export const profiles = {
  local: {
    mode: "local",
    chainId: 31337,
    label: "Hardhat Local",
    port: 5173,
    apiPort: 3001,
    rpc: "http://127.0.0.1:8545",
    outDir: "dist",
    testnet: false,
  },
  "arbitrum-sepolia": {
    mode: "arbitrum-sepolia",
    chainId: 421614,
    label: "Arbitrum Sepolia",
    port: 5174,
    apiPort: 3002,
    rpc: "https://sepolia-rollup.arbitrum.io/rpc",
    outDir: "dist-arbitrum-sepolia",
    testnet: true,
  },
} as const;
export type FrontendNetwork = (typeof profiles)[keyof typeof profiles];
export function profileFor(mode?: string): FrontendNetwork {
  if (mode === "arbitrum-sepolia") return profiles[mode];
  if (
    mode === undefined ||
    ["development", "production", "test", "local"].includes(mode)
  )
    return profiles.local;
  throw new Error("Unsupported ProleTicket frontend mode");
}
export function matchesBackend(
  profile: FrontendNetwork,
  data: unknown,
): boolean {
  if (!data || typeof data !== "object") return false;
  const v = data as Record<string, unknown>;
  return (
    v.application === "ProleTicket" &&
    v.api === "online" &&
    v.database === "connected" &&
    v.environment === "development" &&
    v.network === profile.mode &&
    v.chainId === profile.chainId
  );
}
