import { recoverTypedDataAddress } from "viem";
import { assertConnected } from "../venueStaff/staffWallet";
import { requirePass, same, signature65 } from "./admissionPassPolicy";
import type { PreparedAdmission } from "./admissionPassPolicy";
type Provider = { request: (args: { method: string; params?: unknown[] }) => Promise<unknown> };

export function walletPayload(p: PreparedAdmission) {
  const t = p.typedData;
  return JSON.stringify({
    ...t,
    types: {
      EIP712Domain: [
        { name: "name", type: "string" }, { name: "version", type: "string" },
        { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" },
      ],
      ...t.types,
    },
  }, (_k, value: unknown) => typeof value === "bigint" ? String(value) : value);
}
export async function signAdmission(raw: unknown, wallet: string, p: PreparedAdmission) {
  await assertConnected(raw, wallet);
  const provider = raw as Provider;
  let result: unknown;
  try {
    result = await provider.request({ method: "eth_signTypedData_v4", params: [wallet, walletPayload(p)] });
  } catch {
    throw new Error("Wallet signature declined or unavailable; request a new challenge");
  }
  await assertConnected(provider, wallet);
  const signature = signature65(result);
  let holder: string;
  try {
    holder = await recoverTypedDataAddress({ ...p.typedData, signature });
  } catch {
    throw new Error("Wallet returned an invalid admission signature");
  }
  requirePass(same(holder, wallet), "Wallet signature does not match the current holder");
  return signature;
}
