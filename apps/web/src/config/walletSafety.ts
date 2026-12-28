import { CHAIN_ID, frontendNetwork } from "./network";

export type WalletProvider = {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
};
export function walletProvider(raw: unknown): WalletProvider {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("request" in raw) ||
    typeof raw.request !== "function"
  )
    throw new Error("Connected wallet provider unavailable");
  return raw as WalletProvider;
}
export async function assertSelectedWallet(raw: unknown, expected: string) {
  const provider = walletProvider(raw);
  const [accounts, chain] = await Promise.all([
    provider.request({ method: "eth_accounts" }),
    provider.request({ method: "eth_chainId" }),
  ]);
  if (
    !Array.isArray(accounts) ||
    typeof accounts[0] !== "string" ||
    accounts[0].toLowerCase() !== expected.toLowerCase() ||
    typeof chain !== "string" ||
    !/^0x[0-9a-f]+$/i.test(chain) ||
    BigInt(chain) !== BigInt(CHAIN_ID)
  )
    throw new Error("Connected wallet or network changed; sign in again");
  return provider;
}
const MAX_GAS = 16_777_216n;
const MAX_PRICE = 100_000_000_000_000n;
const MAX_TEST_ETH_WEI = 20_000_000_000_000_000n;
function quantity(value: unknown) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value))
    throw new Error("Wallet gas estimate unavailable");
  return BigInt(value);
}
export function boundedGas(estimate: bigint) {
  const gas = (estimate * 120n + 99n) / 100n;
  if (estimate <= 0n || gas > MAX_GAS)
    throw new Error("Estimated gas exceeds the transaction gas cap");
  return gas;
}
export function bufferedWalletGasPrice(
  quoted: bigint,
  baseFee: bigint,
  gas: bigint,
) {
  if (quoted <= 0n || baseFee <= 0n || gas <= 0n || gas > MAX_GAS)
    throw new Error(
      "Wallet gas estimate unavailable or exceeds transaction cap",
    );
  const price = ((quoted > baseFee ? quoted : baseFee) * 125n + 99n) / 100n;
  if (price > MAX_PRICE || price * gas > MAX_TEST_ETH_WEI)
    throw new Error(
      "Estimated test ETH cost exceeds the transaction safety budget",
    );
  return price;
}
export async function selectedWalletFees(
  raw: unknown,
  expected: string,
  gas: bigint,
) {
  if (!frontendNetwork.testnet) return {};
  const provider = await assertSelectedWallet(raw, expected);
  const [quote, head] = await Promise.all([
    provider.request({ method: "eth_gasPrice" }),
    provider.request({
      method: "eth_getBlockByNumber",
      params: ["latest", false],
    }),
  ]);
  if (!head || typeof head !== "object" || !("baseFeePerGas" in head))
    throw new Error("Wallet block base fee unavailable");
  const gasPrice = bufferedWalletGasPrice(
    quantity(quote),
    quantity(head.baseFeePerGas),
    gas,
  );
  await assertSelectedWallet(provider, expected);
  return { gasPrice, type: "legacy" as const };
}
export async function estimateSelectedWalletGas(
  raw: unknown,
  from: string,
  to: string,
  data: string,
) {
  const provider = await assertSelectedWallet(raw, from);
  const estimate = await provider.request({
    method: "eth_estimateGas",
    params: [{ from, to, data, value: "0x0" }],
  });
  return boundedGas(quantity(estimate));
}
