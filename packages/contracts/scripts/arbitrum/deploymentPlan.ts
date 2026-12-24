import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  keccak256,
  parseAbi,
  stringToHex,
  toHex,
  zeroAddress,
} from "viem";
import type { Abi, Address, Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";

export const CHAIN_ID = 421614;
export const NETWORK = "arbitrumSepolia";
export const RPC_URL = "https://sepolia-rollup.arbitrum.io/rpc";
export const VARIANTS = ["ERC721", "ERC1155"] as const;
export type Variant = (typeof VARIANTS)[number];
export const CONTRACTS = [
  "EventManager",
  "EventManagerV2",
  "Ticket721",
  "Ticket1155",
  "ResaleMarketplace",
  "AdmissionController",
] as const;
export type ContractName = (typeof CONTRACTS)[number];
export const ORGANIZER_ROLE = keccak256(stringToHex("ORGANIZER_ROLE"));
export const ROLE_ABI = parseAbi(["function grantRole(bytes32 role,address account)"]);
export type Family = "v1" | "v2" | "ticket" | "resale" | "admission";
export type Artifact = { abi: Abi; bytecode: Hex };
export type Artifacts = Record<ContractName, Artifact>;
export interface Step {
  id: string;
  type: "CREATE" | "GRANT";
  family: Family;
  variant: Variant;
  contract: ContractName;
  nonce: number;
  address: Address;
  /** Null means a contract creation. */
  to: Address | null;
  data: Hex;
  creationBytecodeHash: Hex;
  managerAddress?: Address;
  ticketAddress?: Address;
  deploymentKey?: Hex;
}
export interface Plan {
  administrator: Address;
  organizer: Address;
  startingNonce: number;
  startedAt: string;
  generation: Record<Exclude<Family, "v1">, string>;
  steps: Step[];
}
export function normalizeAddress(value: string | undefined, label: string): Address {
  assert(value && /^0x[0-9a-fA-F]{40}$/.test(value), `${label}: expected an Ethereum address`);
  const address = getAddress(value);
  assert.notEqual(address, zeroAddress, `${label}: zero address`);
  return address;
}
export function assertDedicatedAccounts(admin: Address, organizer: Address) {
  normalizeAddress(admin, "Administrator");
  normalizeAddress(organizer, "Organizer");
  assert.notEqual(admin.toLowerCase(), organizer.toLowerCase(), "Use a separate organizer wallet");
  // The standard Hardhat mnemonic is public. Reject its first 20 development accounts.
  const known = new Set(
    Array.from({ length: 20 }, (_, addressIndex) =>
      mnemonicToAccount("test test test test test test test test test test test junk", {
        addressIndex,
      }).address.toLowerCase(),
    ),
  );
  assert(
    !known.has(admin.toLowerCase()) && !known.has(organizer.toLowerCase()),
    "Public Hardhat development accounts are forbidden on testnet",
  );
}
export function makePlan(
  artifacts: Artifacts,
  administrator: Address,
  organizer: Address,
  startingNonce: number,
  savedKeys?: Map<string, Hex>,
): Plan {
  assert(
    Number.isSafeInteger(startingNonce) &&
      startingNonce >= 0 &&
      startingNonce <= Number.MAX_SAFE_INTEGER - 12,
    "Invalid administrator nonce",
  );
  assertDedicatedAccounts(administrator, organizer);
  for (const name of CONTRACTS) {
    const artifact = artifacts[name];
    assert(/^0x(?:[0-9a-fA-F]{2})+$/.test(artifact.bytecode), `Missing or unlinked bytecode: ${name}`);
    assert(
      artifact.abi.some((x) => x.type === "constructor"),
      `Missing constructor: ${name}`,
    );
  }
  const plan: Plan = {
    administrator,
    organizer,
    startingNonce,
    startedAt: new Date().toISOString(),
    generation: { v2: randomUUID(), ticket: randomUUID(), resale: randomUUID(), admission: randomUUID() },
    steps: [],
  };
  function add(
    family: Family,
    variant: Variant,
    contract: ContractName,
    args: readonly unknown[],
    extra: Partial<Pick<Step, "managerAddress" | "ticketAddress" | "deploymentKey">> = {},
  ) {
    const nonce = startingNonce + plan.steps.length;
    const artifact = artifacts[contract];
    const address = getContractAddress({ from: administrator, nonce: BigInt(nonce) });
    const step: Step = {
      id: `${family}:${variant}:CREATE`,
      family,
      variant,
      contract,
      type: "CREATE",
      nonce,
      address,
      to: null,
      data: encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args }),
      creationBytecodeHash: keccak256(artifact.bytecode),
      ...extra,
    };
    plan.steps.push(step);
    return step;
  }
  const managers = new Map<Variant, Step>(),
    tickets = new Map<Variant, Step>();
  for (const variant of VARIANTS) {
    const v1 = add("v1", variant, "EventManager", [administrator]);
    plan.steps.push({
      ...v1,
      id: `v1:${variant}:GRANT`,
      type: "GRANT",
      nonce: startingNonce + plan.steps.length,
      to: v1.address,
      data: encodeFunctionData({
        abi: ROLE_ABI,
        functionName: "grantRole",
        args: [ORGANIZER_ROLE, organizer],
      }),
    });
  }
  for (const variant of VARIANTS)
    managers.set(variant, add("v2", variant, "EventManagerV2", [administrator]));
  for (const variant of VARIANTS) {
    const managerAddress = managers.get(variant)!.address;
    tickets.set(
      variant,
      add(
        "ticket",
        variant,
        variant === "ERC721" ? "Ticket721" : "Ticket1155",
        [administrator, managerAddress],
        { managerAddress },
      ),
    );
  }
  for (const family of ["resale", "admission"] as const) {
    for (const variant of VARIANTS) {
      const managerAddress = managers.get(variant)!.address,
        ticketAddress = tickets.get(variant)!.address;
      const deploymentKey = savedKeys?.get(family + ":" + variant) ?? toHex(randomBytes(32));
      assert(
        /^0x[0-9a-f]{64}$/i.test(deploymentKey) && BigInt(deploymentKey) !== 0n,
        "Invalid deployment key",
      );
      add(
        family,
        variant,
        family === "resale" ? "ResaleMarketplace" : "AdmissionController",
        family === "resale" ? [administrator, ticketAddress, deploymentKey] : [ticketAddress, deploymentKey],
        { managerAddress, ticketAddress, deploymentKey },
      );
    }
  }
  assert.equal(
    new Set(plan.steps.filter((s) => s.type === "CREATE").map((s) => s.address.toLowerCase())).size,
    10,
  );
  assert.equal(
    new Set(plan.steps.flatMap((s) => (s.deploymentKey ? [s.deploymentKey.toLowerCase()] : []))).size,
    4,
    "Duplicate deployment keys",
  );
  return plan;
}

export function assertPlan(plan: Plan, artifacts: Artifacts) {
  const keys = new Map(
    plan.steps.flatMap((s) =>
      s.deploymentKey ? [[s.family + ":" + s.variant, s.deploymentKey] as const] : [],
    ),
  );
  const rebuilt = makePlan(artifacts, plan.administrator, plan.organizer, plan.startingNonce, keys);
  assert.deepEqual(
    plan.steps,
    rebuilt.steps,
    "Stored deployment plan does not match the compiled artifacts and constructor bindings",
  );
  assert.equal(new Set(Object.values(plan.generation)).size, 4, "Duplicate generation IDs");
  for (const id of Object.values(plan.generation))
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
}
