import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validateRpcPayload,
  validateGatewayOrigin,
  isPrivateIPv4,
} from "./mobileAdmissionGateway.mjs";
const call = (method, params = []) => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  params,
});
test("private IPv4 and HTTPS only; never bind wildcard or public addresses", () => {
  assert.equal(isPrivateIPv4("172.22.1.2"), true);
  assert.equal(isPrivateIPv4("192.168.1.20"), true);
  assert.equal(isPrivateIPv4("172.32.0.1"), false);
  assert.equal(isPrivateIPv4("0.0.0.0"), false);
  assert.equal(
    validateGatewayOrigin("https://192.168.1.20:8443", "172.22.1.2").port,
    "8443",
  );
  for (const origin of [
    "http://192.168.1.20:8443",
    "https://8.8.8.8:8443",
    "https://example.com:8443",
    "https://192.168.1.20:8443/rpc",
  ])
    assert.throws(() => validateGatewayOrigin(origin, "127.0.0.1"));
  assert.throws(() =>
    validateGatewayOrigin("https://192.168.1.20:8443", "0.0.0.0"),
  );
});
test("only read methods and locally signed raw transactions; reject unlocked wallet and admin RPC", () => {
  assert.equal(validateRpcPayload(call("eth_chainId")), true);
  assert.equal(
    validateRpcPayload(call("eth_sendRawTransaction", ["0x0123"])),
    true,
  );
  for (const method of [
    "eth_accounts",
    "eth_sendTransaction",
    "eth_sign",
    "personal_sign",
    "evm_mine",
    "hardhat_reset",
    "hardhat_impersonateAccount",
    "debug_traceTransaction",
  ])
    assert.equal(validateRpcPayload(call(method)), false, method);
  assert.equal(
    validateRpcPayload([call("eth_chainId"), call("hardhat_reset")]),
    false,
  );
  assert.equal(
    validateRpcPayload(Array.from({ length: 11 }, () => call("eth_chainId"))),
    false,
  );
  assert.equal(
    validateRpcPayload(call("eth_sendRawTransaction", ["not hex"])),
    false,
  );
  assert.equal(
    validateRpcPayload({ ...call("eth_chainId"), extra: true }),
    false,
  );
});
