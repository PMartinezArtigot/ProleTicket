import { SiweMessage } from "siwe";
import { CHAIN_ID } from "./network";

export function checkSiweChallenge(
  challenge: { message: string; expiresAt: string },
  wallet: string,
  origin: string,
) {
  const url = new URL(origin);
  const message = new SiweMessage(challenge.message);
  if (
    message.domain !== url.host ||
    message.uri !== url.origin ||
    message.version !== "1" ||
    message.chainId !== CHAIN_ID ||
    message.address.toLowerCase() !== wallet.toLowerCase() ||
    message.statement !== "Sign in to ProleTicket." ||
    message.expirationTime !== challenge.expiresAt ||
    !Number.isFinite(Date.parse(challenge.expiresAt))
  )
    throw new Error(
      "Sign-in challenge does not match the selected network, wallet or website",
    );
}
