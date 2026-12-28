import assert from "node:assert/strict";
import { test } from "node:test";
import { describeListingPreflightError } from "../src/blockchain/resaleListingDiagnostics.js";
test("safe diagnostic includes SQLSTATE and decoded revert but no sensitive messages", () => {
  const fake = {name:"ContractFunctionExecutionError",message:"https://rpc.example/secret",cause:{name:"ContractFunctionRevertedError",data:{errorName:"InvalidTime",args:["secret"]},cause:{name:"DatabaseError",code:"23505",detail:"password=secret"}}};
  assert.equal(describeListingPreflightError(fake),"ContractFunctionExecutionError -> ContractFunctionRevertedError revert=InvalidTime -> DatabaseError code=23505");
});
test("safe diagnostic accepts numeric RPC code and status; suppresses unknown strings", () => {
  assert.equal(describeListingPreflightError({name:"HttpRequestError",code:-32000,status:429,details:"0xsecret",cause:{name:"secret",code:"private key",data:{errorName:"secret"}}}), "HttpRequestError code=-32000 status=429 -> UnclassifiedError");
});
test("safe diagnostic terminates circular causes", () => {
  const circular: { name: string; cause?: unknown } = {name:"Error"}; circular.cause=circular;
  assert.equal(describeListingPreflightError(circular),"Error");
});
