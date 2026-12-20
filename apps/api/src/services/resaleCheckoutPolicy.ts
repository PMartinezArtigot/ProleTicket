import { z } from "zod";
import { keccak256, toHex, parseAbi } from "viem";
import { uuidSchema, requireIntent } from "../blockchain/resaleIntents.js";
export const reserveSchema = z
  .object({ listingId: uuidSchema, requestKey: uuidSchema })
  .strict();
export const holdSchema = z.object({ reservationId: uuidSchema }).strict();
export const paymentSchema = holdSchema
  .extend({
    quoteId: uuidSchema,
    totalMinor: z.string().regex(/^[1-9][0-9]{0,15}$/),
    scenario: z.enum(["APPROVE", "DECLINE"]),
    accepted: z.literal(true),
    assistance: z
      .array(
        z
          .number()
          .int()
          .refine((n) => [1, 2, 4, 8, 16, 32, 64].includes(n)),
      )
      .max(7)
      .refine((a) => new Set(a).size === a.length),
  })
  .strict();
export const settlementAbi = parseAbi([
  "function settleResaleOrder(bytes32 orderHash,bytes32 listingId,address buyer,uint256 expectedPriceMinor)",
]);
export const orderHash = (id: string) =>
  keccak256(toHex("ProleTicket:resale-order:v1:" + id));
export const quoteHash = (id: string) =>
  keccak256(toHex("ProleTicket:resale-quote:v1:" + id));
export const assistanceMask = (a: number[]) =>
  a.reduce((mask, bit) => mask | bit, 0);
export const decision = (scenario: "APPROVE" | "DECLINE") =>
  scenario === "APPROVE" ? "CAPTURED" : "DECLINED";
export function feeConfig(env: NodeJS.ProcessEnv = process.env) {
  function int(key: string, fallback: string, min: bigint, max: bigint) {
    const s = env[key] ?? fallback;
    requireIntent(
      /^(0|[1-9][0-9]{0,15})$/.test(s),
      "Invalid resale fee configuration",
      503,
    );
    const n = BigInt(s);
    requireIntent(
      n >= min && n <= max,
      "Invalid resale fee configuration",
      503,
    );
    return n;
  }
  return {
    rate: int("MOCK_ETH_EUR_MINOR", "300000", 1n, 100000000n),
    buffer: int("RESALE_GAS_BUFFER_BPS", "2000", 0n, 10000n),
    admin: int("RESALE_ADMIN_FEE_MINOR", "100", 0n, 100000n),
  };
}
export function settlementFee(
  gas: bigint,
  price: bigint,
  rate: bigint,
  buffer: bigint,
) {
  requireIntent(
    gas > 0n &&
      gas <= 16777216n &&
      price > 0n &&
      price <= 100000000000000n &&
      rate > 0n &&
      rate <= 100000000n &&
      buffer >= 0n &&
      buffer <= 10000n,
    "Invalid settlement gas estimate",
    503,
  );
  const d = 10n ** 22n;
  return (gas * price * rate * (10000n + buffer) + d - 1n) / d;
}
