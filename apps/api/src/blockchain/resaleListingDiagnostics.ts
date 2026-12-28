// Only fixed error class names, SQLSTATEs, numeric RPC/status codes and known
// contract error names. Never emit provider messages, request URLs, SQL details,
// calldata, error arguments or signed transaction bytes.
const names = new Set([
  "Error", "DatabaseError", "ResaleIntentError", "ResaleListingError", "ZodError", "TypeError", "RangeError",
  "BaseError", "HttpRequestError", "RpcRequestError", "TimeoutError", "UnknownRpcError", "InternalRpcError",
  "ContractFunctionExecutionError", "ContractFunctionRevertedError", "ContractFunctionZeroDataError",
  "CallExecutionError", "ExecutionRevertedError", "EstimateGasExecutionError", "EstimateGasError",
  "InsufficientFundsError", "TransactionNotFoundError", "TransactionReceiptNotFoundError", "BlockNotFoundError",
  "InvalidInputRpcError", "ResourceNotFoundRpcError", "LimitExceededRpcError", "InvalidParamsRpcError",
  "AbiDecodingZeroDataError", "AbiDecodingDataSizeTooSmallError", "AbiErrorSignatureNotFoundError",
]);
const reverts = new Set([
  "InvalidDeployment", "TicketUnavailable", "NotHolder", "InvalidPrice", "InvalidTime", "InvalidNonce",
  "InvalidSignature", "AlreadyListed", "ListingInactive", "InvalidQuote", "InvalidOrder", "InvalidBuyer",
  "AccessControlUnauthorizedAccount", "Panic", "Error",
]);
export function describeListingPreflightError(error: unknown): string {
  const result: string[] = [];
  const seen = new Set<unknown>();
  for (let current: unknown = error, depth = 0; current && depth < 8; depth++) {
    if (typeof current !== "object" || seen.has(current)) break;
    seen.add(current);
    const e = current as Record<string, unknown>;
    const name = typeof e.name === "string" && names.has(e.name) ? e.name : "UnclassifiedError";
    const fields = [name];
    if ((typeof e.code === "number" && Number.isSafeInteger(e.code)) ||
      (typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code))) fields.push(`code=${e.code}`);
    if (typeof e.status === "number" && Number.isInteger(e.status) && e.status >= 100 && e.status <= 599) fields.push(`status=${e.status}`);
    if (e.data && typeof e.data === "object") {
      const revert = (e.data as Record<string, unknown>).errorName;
      if (typeof revert === "string" && reverts.has(revert)) fields.push(`revert=${revert}`);
    }
    result.push(fields.join(" "));
    current = e.cause;
  }
  return result.join(" -> ") || "UnclassifiedError";
}
