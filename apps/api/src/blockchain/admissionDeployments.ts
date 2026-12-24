import { network } from "./network.js";
import { CHAIN_ID } from "./network.js";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { encodeAbiParameters, getAddress, keccak256, parseAbi, toHex, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import { publicClient } from "./client.js";
import { ensure, same } from "./deploymentsV2.js";
import { assertVersionSnapshots } from "./deploymentRegistry.js";
import type { VerifiedTicketRegistry } from "./ticketDeploymentRegistry.js";

export const manifestPath = new URL(
  `../../../../deployments/${network.mode}/admission-controllers.json`,
  import.meta.url,
);
const artifactPath = new URL(
  `../../../../packages/contracts/${network.artifactDir}/contracts/AdmissionController.sol/AdmissionController.json`,
  import.meta.url,
);
export const ADMIN = network.accounts.admin;
export const admissionRole = keccak256(toHex("ADMISSION_ROLE"));
export const roleAbi = parseAbi([
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function grantRole(bytes32 role, address account)",
  "event RoleGranted(bytes32 indexed role,address indexed account,address indexed sender)",
]);
const readAbi = parseAbi([
  "function ticket() view returns (address)",
  "function manager() view returns (address)",
  "function deploymentKey() view returns (bytes32)",
  "function MAX_CREDENTIAL_LIFETIME() view returns (uint256)",
  "function eip712Domain() view returns (bytes1 fields,string name,string version,uint256 chainId,address verifyingContract,bytes32 salt,uint256[] extensions)",
]);

const addr = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((x) => getAddress(x.toLowerCase()))
  .refine((x) => x !== zeroAddress);
const hash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .transform((x) => x.toLowerCase() as Hex)
  .refine((x) => x !== zeroHash);
const uuid = z
  .string()
  .uuid()
  .transform((x) => x.toLowerCase());
const positive = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine((x) => /^[1-9][0-9]{0,18}$/.test(x) && BigInt(x) <= 9223372036854775807n);
const recordSchema = z
  .object({
    variant: z.enum(["ERC721", "ERC1155"]),
    address: addr,
    deploymentKey: hash,
    ticketAddress: addr,
    ticketDeploymentTransactionHash: hash,
    managerAddress: addr,
    deploymentTransactionHash: hash,
    deploymentBlockNumber: positive,
    deploymentBlockHash: hash,
    deploymentGasUsed: positive,
    runtimeBytecodeHash: hash,
  })
  .strict();
const schema = z
  .object({
    schemaVersion: z.literal(1),
    controllerVersion: z.literal(1),
    kind: z.literal("AdmissionControllers"),
    status: z.literal("READY"),
    network: z.literal(network.manifestNetwork),
    chainId: z.literal(CHAIN_ID),
    genesisBlockHash: hash,
    deploymentId: uuid,
    ticketDeploymentId: uuid,
    administrator: addr,
    creationBytecodeHash: hash,
    deployments: z.array(recordSchema).length(2),
    inFlight: z.null(),
  })
  .strict();
export type AdmissionManifest = z.infer<typeof schema>;
export type ControllerEntry = z.infer<typeof recordSchema>;
export interface VerifiedControllers {
  parent: VerifiedTicketRegistry;
  manifest: AdmissionManifest;
}

export async function creationCode(): Promise<Hex> {
  const artifact = JSON.parse(await readFile(artifactPath, "utf8"));
  ensure(
    artifact.contractName === "AdmissionController" &&
      typeof artifact.bytecode === "string" &&
      /^0x([0-9a-fA-F]{2})+$/.test(artifact.bytecode),
    "Build the AdmissionController artifact first",
  );
  return artifact.bytecode as Hex;
}

export function parseAdmissionManifest(raw: unknown) {
  const m = schema.parse(raw);
  ensure(m.administrator === ADMIN, "Unexpected local administrator");
  ensure(m.deploymentId !== m.ticketDeploymentId, "Reused deployment UUID");
  for (const k of [
    "variant",
    "deploymentKey",
    "ticketDeploymentTransactionHash",
    "deploymentTransactionHash",
  ] as const) {
    ensure(new Set(m.deployments.map((d) => d[k])).size === 2, "Duplicate " + k);
  }
  const addresses = m.deployments.flatMap((d) => [d.address, d.ticketAddress, d.managerAddress]);
  ensure(new Set([...addresses, ADMIN]).size === 7, "Deployment address overlap");
  return m;
}

export function matchTicket(m: AdmissionManifest, d: ControllerEntry, parent: VerifiedTicketRegistry) {
  ensure(
    same(m.genesisBlockHash, parent.manifest.genesisBlockHash) &&
      m.ticketDeploymentId === parent.manifest.deploymentId,
    "Stale controller generation",
  );
  const matches = parent.tickets.filter((t) => t.variant === d.variant);
  const t = matches[0];
  ensure(
    matches.length === 1 &&
      t &&
      t.chain_id === m.chainId &&
      t.deployment_id === m.ticketDeploymentId &&
      same(t.administrator, m.administrator) &&
      same(t.genesis_block_hash, m.genesisBlockHash) &&
      same(t.contract_address, d.ticketAddress) &&
      same(t.deployment_tx_hash, d.ticketDeploymentTransactionHash) &&
      same(t.manager_contract_address, d.managerAddress),
    "Wrong registered ticket or manager",
  );
  ensure(
    !parent.managers.some((row) => same(row.contract_address, d.address)),
    "Controller overlaps manager",
  );
  ensure(BigInt(d.deploymentBlockNumber) > BigInt(t.deployment_block_number), "Controller predates ticket");
  return t;
}

export function checkConstructor(input: Hex, codeHash: Hex, d: ControllerEntry) {
  const args = encodeAbiParameters(
    [{ type: "address" }, { type: "bytes32" }],
    [d.ticketAddress, d.deploymentKey],
  ).slice(2);
  ensure(
    input.length > args.length + 2 && input.toLowerCase().endsWith(args.toLowerCase()),
    "Controller constructor mismatch",
  );
  ensure(same(keccak256(input.slice(0, -args.length) as Hex), codeHash), "Creation code mismatch");
}

/**
 * The non-upgradeable controller's retained deployment-time runtime hash is
 * checked against code at the pinned current snapshot on both networks.
 * On Hardhat, additionally compare the actual creation-block runtime bytes.
 * A public Sepolia RPC may have pruned that old state. This is not a fallback
 * on arbitrary provider errors: the trusted artifact, constructor, receipt,
 * canonical block, runtime hash and live bindings are still mandatory.
 */
export async function verifyControllerRuntime(
  testnet: boolean,
  code: Hex | undefined,
  expectedHash: Hex,
  readInitialCode: () => Promise<Hex | undefined>,
): Promise<void> {
  ensure(code && code !== "0x" && same(keccak256(code), expectedHash), "Controller runtime mismatch");
  if (!testnet) {
    const initialCode = await readInitialCode();
    ensure(initialCode && same(initialCode, code), "Controller runtime mismatch");
  }
}

export async function verifyAdmissionDeployments(
  parent: VerifiedTicketRegistry,
  raw?: unknown,
): Promise<VerifiedControllers> {
  const m = parseAdmissionManifest(
    raw === undefined ? JSON.parse(await readFile(manifestPath, "utf8")) : raw,
  );
  ensure(same(m.creationBytecodeHash, keccak256(await creationCode())), "Controller artifact mismatch");
  const blockNumber = parent.versions.v2.blockNumber;
  for (const d of m.deployments) {
    matchTicket(m, d, parent);
    const hash = d.deploymentTransactionHash;
    const [tx, r, code, canonical] = await Promise.all([
      publicClient.getTransaction({ hash }),
      publicClient.getTransactionReceipt({ hash }),
      publicClient.getCode({ address: d.address, blockNumber }),
      publicClient.getBlock({ blockNumber: BigInt(d.deploymentBlockNumber) }),
    ]);
    ensure(
      r.status === "success" &&
        tx.to === null &&
        r.to === null &&
        tx.value === 0n &&
        same(tx.hash, hash) &&
        same(r.transactionHash, hash) &&
        same(r.contractAddress, d.address) &&
        same(tx.from, ADMIN) &&
        same(r.from, ADMIN),
      "Wrong controller creation transaction",
    );
    ensure(
      r.blockNumber === BigInt(d.deploymentBlockNumber) &&
        r.blockNumber <= blockNumber &&
        tx.blockNumber === r.blockNumber &&
        same(canonical.hash, d.deploymentBlockHash) &&
        same(r.blockHash, d.deploymentBlockHash) &&
        same(tx.blockHash, r.blockHash) &&
        r.gasUsed === BigInt(d.deploymentGasUsed),
      "Noncanonical or inconsistent deployment receipt",
    );
    checkConstructor(tx.input, m.creationBytecodeHash, d);
    await verifyControllerRuntime(network.testnet, code, d.runtimeBytecodeHash, () =>
      publicClient.getCode({ address: d.address, blockNumber: r.blockNumber }),
    );
    const o = { address: d.address, abi: readAbi, blockNumber } as const;
    const [ticket, manager, key, lifetime, domain] = await Promise.all([
      publicClient.readContract({ ...o, functionName: "ticket" }),
      publicClient.readContract({ ...o, functionName: "manager" }),
      publicClient.readContract({ ...o, functionName: "deploymentKey" }),
      publicClient.readContract({ ...o, functionName: "MAX_CREDENTIAL_LIFETIME" }),
      publicClient.readContract({ ...o, functionName: "eip712Domain" }),
    ]);
    ensure(
      same(ticket, d.ticketAddress) &&
        same(manager, d.managerAddress) &&
        same(key, d.deploymentKey) &&
        lifetime === 120n,
      "Controller binding or version mismatch",
    );
    ensure(
      domain[0] === "0x0f" &&
        domain[1] === "ProleTicket Admission" &&
        domain[2] === "1" &&
        domain[3] === BigInt(m.chainId) &&
        same(domain[4], d.address) &&
        domain[5] === zeroHash &&
        domain[6].length === 0,
      "Controller EIP-712 domain mismatch",
    );
  }
  await assertVersionSnapshots(parent.versions);
  return { manifest: m, parent };
}
