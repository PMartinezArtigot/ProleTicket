import { CHAIN_ID } from "../../config/network";
import { selectedWalletFees } from "../../config/walletSafety";
import { assertConnected } from "../venueStaff/staffWallet";
import { requirePass } from "../admissionPass/admissionPassPolicy";
import { hash, type VerifiedEntry } from "./staffAdmissionPolicy";
type Provider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
};
const GAS_CAP = 16777216n;
export async function prepareWalletTransaction(
  raw: unknown,
  wallet: string,
  entry: VerifiedEntry,
) {
  await assertConnected(raw, wallet);
  requirePass(entry.from.toLowerCase() === wallet.toLowerCase(), "Admission wallet mismatch");
  const provider = raw as Provider;
  const tx = {
    from: entry.from,
    to: entry.to,
    data: entry.data,
    value: "0x0" as const,
  };
  const estimate = await provider.request({
    method: "eth_estimateGas",
    params: [tx],
  });
  requirePass(
    typeof estimate === "string" && /^0x[0-9a-f]+$/i.test(estimate),
    "Wallet gas estimate unavailable",
  );
  const gas = (BigInt(estimate) * 12n) / 10n + 1000n;
  requirePass(
    BigInt(estimate) > 0n && gas <= GAS_CAP,
    "Admission gas estimate exceeds the transaction gas cap",
  );
  const fees = await selectedWalletFees(provider, wallet, gas);
  await assertConnected(provider, wallet);
  return { provider, tx: { ...tx, gas: `0x${gas.toString(16)}`, ...(fees.gasPrice === undefined ? {} : { gasPrice: `0x${fees.gasPrice.toString(16)}`, chainId: `0x${CHAIN_ID.toString(16)}` }) } };
}
export async function sendEntry(
  prepared: Awaited<ReturnType<typeof prepareWalletTransaction>>,
) {
  await assertConnected(prepared.provider, prepared.tx.from);
  return hash(
    await prepared.provider.request({
      method: "eth_sendTransaction",
      params: [prepared.tx],
    }),
  );
}
