import { broadcastClient, publicClient } from "./client.js";
import { network } from "./network.js";

// In legacy transactions gasPrice is also the fee cap. Keep a bounded
// margin above the live submission endpoint's price and recent base fee.
export const TESTNET_GAS_PRICE_CAP = 100_000_000_000_000n;
export function bufferedTestnetGasPrice(quoted: bigint, baseFee: bigint | null): bigint {
  if (quoted <= 0n || baseFee === null || baseFee <= 0n)
    throw new Error("Testnet gas price or block base fee unavailable");
  const current = quoted > baseFee ? quoted : baseFee;
  const buffered = (current * 125n + 99n) / 100n;
  if (buffered > TESTNET_GAS_PRICE_CAP)
    throw new Error("Testnet gas price exceeds safety budget");
  return buffered;
}

export async function getOperationalGasPrice() {
  if (!network.testnet) return publicClient.getGasPrice();
  const [quoted, head] = await Promise.all([
    broadcastClient.getGasPrice(),
    broadcastClient.getBlock({ blockTag: "latest" }),
  ]);
  return bufferedTestnetGasPrice(quoted, head.baseFeePerGas);
}

export function estimateOperationalGas(args: Parameters<typeof publicClient.estimateGas>[0]) {
  return (network.testnet ? broadcastClient : publicClient).estimateGas(args);
}

// The signed price is a ceiling. Arbitrum can report a lower actual
// effective price. Keep an exact price check on the local Hardhat path.
export function validEffectiveGasPrice(testnet: boolean, signed: bigint, actual: bigint) {
  return signed > 0n && actual > 0n &&
    (testnet ? actual <= signed : actual === signed);
}
