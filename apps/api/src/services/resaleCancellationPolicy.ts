import { z } from "zod";
import {
  signedCancelSchema,
  requireIntent,
} from "../blockchain/resaleIntents.js";
import { settlementGas } from "../blockchain/resaleSettlementPolicy.js";
import { settlementFee } from "./resaleCheckoutPolicy.js";

// The exact execution estimate needs a valid seller signature. Display a
// conservative budget before signing; actual funding is checked again afterward.
export const CANCELLATION_GAS_BUDGET = 250_000n;
export const cancellationPaymentSchema = signedCancelSchema
  .extend({
    totalMinor: z.string().regex(/^[1-9][0-9]{0,15}$/),
    scenario: z.enum(["APPROVE", "DECLINE"]),
    accepted: z.literal(true),
  })
  .strict();
export const cancellationFee = (price: bigint, rate: bigint, buffer: bigint) =>
  settlementFee(CANCELLATION_GAS_BUDGET, price, rate, buffer);

// Bound the signed gas limit to the quoted budget even if the buffer could fund more.
export function cancellationGas(
  estimate: bigint,
  gasPrice: bigint,
  rate: bigint,
  fee: bigint,
) {
  requireIntent(
    estimate <= CANCELLATION_GAS_BUDGET,
    "Cancellation gas estimate exceeds quote",
  );
  const gas = settlementGas(estimate, gasPrice, rate, fee);
  return gas > CANCELLATION_GAS_BUDGET ? CANCELLATION_GAS_BUDGET : gas;
}
