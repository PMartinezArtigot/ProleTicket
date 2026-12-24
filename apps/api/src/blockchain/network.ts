import "dotenv/config";
import { getAddress, zeroAddress } from "viem";
import type { Address, Hex } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { arbitrumSepolia, hardhat } from "viem/chains";
import type { Pool, PoolClient } from "pg";

const localAccounts = {
  admin: getAddress("0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"),
  minter: getAddress("0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"),
  relayer: getAddress("0x976ea74026e726554db657fa54763abd0c3a0aa9"),
  settler: getAddress("0x14dc79964da2c08b23698b3d3cc7ca32193d9955"),
};
export type SupportedChainId = 31337 | 421614;
const localRpc = "http://127.0.0.1:8545";
const testnetRpc = "https://sepolia-rollup.arbitrum.io/rpc";
const testnetDB = "proleticket_arbitrum_sepolia";
const adminFields = {
  admin: "PT_DEPLOY_ADMIN_ADDRESS",
  minter: "PT_MINTER_ADDRESS",
  relayer: "PT_RESALE_RELAYER_ADDRESS",
  settler: "PT_RESALE_SETTLER_ADDRESS",
} as const;
type Role = keyof typeof adminFields;
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function address(value: string | undefined, field: string): Address {
  check(
    value && /^0x[0-9a-fA-F]{40}$/.test(value),
    `${field}: public wallet required`,
  );
  const result = getAddress(value.toLowerCase());
  check(result !== zeroAddress, `${field}: zero wallet forbidden`);
  return result;
}
export function readNetwork(env: NodeJS.ProcessEnv = process.env) {
  const mode = env.PT_NETWORK ?? "local";
  check(mode === "local" || mode === "arbitrum-sepolia", "Unknown PT_NETWORK");
  const testnet = mode === "arbitrum-sepolia";
  if (!testnet) {
    check(
      !env.LOCAL_RPC_URL || env.LOCAL_RPC_URL === localRpc,
      "Local RPC must be loopback Hardhat",
    );
    check(
      env.PGDATABASE !== testnetDB,
      "Local mode cannot connect to the testnet database",
    );
    return {
      mode,
      testnet,
      chainId: 31337 as SupportedChainId,
      chain: hardhat,
      manifestNetwork: "localhost" as const,
      manifestRPC: localRpc,
      rpc: localRpc,
      logRpc: localRpc,
      writeRpc: localRpc,
      database: "proleticket",
      accounts: localAccounts,
      artifactDir: "artifacts",
    };
  }
  check(
    env.PT_TESTNET_ENABLED === "YES" &&
      env.NODE_ENV === "development" &&
      env.MOCK_PAYMENTS_ONLY === "true",
    "Testnet requires explicit opt-in and mock development payments",
  );
  check(
    env.PGHOST === "127.0.0.1" &&
      env.PGDATABASE === testnetDB &&
      !env.PGSERVICE &&
      (!env.PGPORT || env.PGPORT === "5432"),
    "Testnet requires its own loopback PostgreSQL database",
  );
  check(
    !env.EVENT_MANAGER_MANIFEST_PATH &&
      !env.EVENT_MANAGER_V2_MANIFEST_PATH &&
      !env.TICKET_PASSES_MANIFEST_PATH,
    "Testnet uses only its isolated manifest directory",
  );
  const rpc = env.ARBITRUM_SEPOLIA_RPC_URL ?? testnetRpc;
  const logRpc = env.ARBITRUM_SEPOLIA_LOG_RPC_URL ?? rpc;
  const writeRpc = env.ARBITRUM_SEPOLIA_WRITE_RPC_URL ?? rpc;
  // Endpoint configuration may contain API keys. Never log the URLs.
  for (const endpoint of [rpc, logRpc, writeRpc]) {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new Error("Invalid testnet RPC");
    }
    check(
      url.protocol === "https:" && !url.username && !url.password && !url.hash,
      "Testnet RPC must be HTTPS without URL credentials or fragment",
    );
  }
  const accounts = Object.fromEntries(
    Object.entries(adminFields).map(([role, key]) => [
      role,
      address(env[key], key),
    ]),
  ) as typeof localAccounts;
  const known = new Set(
    Array.from({ length: 20 }, (_, addressIndex) =>
      mnemonicToAccount(
        "test test test test test test test test test test test junk",
        { addressIndex },
      ).address.toLowerCase(),
    ),
  );
  const all = Object.values(accounts).map((a) => a.toLowerCase());
  check(
    new Set(all).size === all.length && !all.some((a) => known.has(a)),
    "Use four distinct dedicated testnet wallets; public Hardhat accounts forbidden",
  );
  return {
    mode,
    testnet,
    chainId: 421614 as SupportedChainId,
    chain: arbitrumSepolia,
    manifestNetwork: "arbitrumSepolia" as const,
    manifestRPC: testnetRpc,
    rpc,
    logRpc,
    writeRpc,
    database: testnetDB,
    accounts,
    artifactDir: ".arbitrum/artifacts",
  };
}
export const network = readNetwork();
export const CHAIN_ID = network.chainId;
export function isWorkerEnvironment(env: NodeJS.ProcessEnv = process.env) {
  return (
    env.NODE_ENV === "development" &&
    env.PGHOST === "127.0.0.1" &&
    env.PGDATABASE === network.database &&
    !env.PGSERVICE &&
    (!network.testnet ||
      (env.PT_TESTNET_ENABLED === "YES" && env.MOCK_PAYMENTS_ONLY === "true"))
  );
}
export function assertWorkerEnvironment() {
  check(
    isWorkerEnvironment(),
    "Expected selected ProleTicket development database and explicit network opt-in",
  );
}
export function requireBroadcast() {
  if (network.testnet)
    check(
      process.env.PT_TESTNET_BROADCAST === "YES",
      "Explicit testnet broadcast opt-in required",
    );
}
export function signerAccount(
  role: Role,
  key: string | undefined,
  label: string,
) {
  check(
    key && /^0x[0-9a-fA-F]{64}$/.test(key),
    `${label}: dedicated private key required`,
  );
  const account = privateKeyToAccount(key as Hex);
  check(
    account.address.toLowerCase() === network.accounts[role].toLowerCase(),
    `${label}: key/address mismatch`,
  );
  return account;
}
// API and worker entrypoints check the actual server, not just environment variables.
export async function assertRuntimeDatabase(db: Pool | PoolClient) {
  const r = await db.query<{ name: string; host: string }>(
    "SELECT current_database() AS name, host(inet_server_addr()) AS host",
  );
  check(
    r.rows[0]?.name === network.database && r.rows[0]?.host === "127.0.0.1",
    "Unexpected database or server",
  );
  if (network.testnet) {
    const marker = await db.query<{ chain_id: number }>(
      "SELECT chain_id FROM proleticket_network WHERE singleton",
    );
    check(
      marker.rows.length === 1 && marker.rows[0].chain_id === CHAIN_ID,
      "Apply testnet schema migration 025 first",
    );
  }
}
export function safeNetworkError(error: unknown) {
  if (!network.testnet)
    return (error instanceof Error ? error.message : String(error)).slice(
      0,
      1000,
    );
  // Inspect errors locally, but report only fixed classifications. Provider
  // messages may contain URL API keys, signed transaction bytes or credentials.
  for (let current: unknown = error, depth = 0; current && depth < 8; depth++) {
    if (typeof current !== "object") break;
    const e = current as Record<string, unknown>;
    const detail = [e.message, e.details, e.shortMessage]
      .filter((v): v is string => typeof v === "string")
      .join(" ");
    if (e.code === "28P01")
      return "Testnet PostgreSQL authentication failed (28P01)";
    if (e.code === "42P01")
      return "Testnet PostgreSQL schema incomplete (42P01)";
    if (e.code === "3D000")
      return "Testnet PostgreSQL database missing (3D000)";
    if (
      /block range|blocks per request|limited to a \d+ block|exceed.{0,30}block.{0,15}range/i.test(
        detail,
      )
    )
      return "Testnet RPC log block-range limit exceeded; check ARBITRUM_SEPOLIA_LOG_RPC_URL";
    if (
      /missing trie|historical state|state is not available|archive data|pruned/i.test(
        detail,
      )
    )
      return "Testnet RPC historical state unavailable; check archive RPC";
    if (
      e.status === 429 ||
      e.code === 429 ||
      /rate limit|too many requests|compute units per second/i.test(detail)
    )
      return "Testnet RPC rate limit exceeded; retry after a short pause";
    if (e.name === "TimeoutError" || /timed out|request timeout/i.test(detail))
      return "Testnet RPC or database request timed out";
    current = e.cause;
  }
  // viem BaseError includes request bodies, raw signed transactions and URLs.
  if (!(error instanceof Error) || error.name !== "Error")
    return "Testnet RPC or database operation failed";
  const message = error.message;
  return /https?:|0x[0-9a-f]{65,}|postgres:|password|private key\s*[:=]/i.test(
    message,
  )
    ? "Testnet operation failed; inspect public transaction evidence"
    : message.slice(0, 240);
}
