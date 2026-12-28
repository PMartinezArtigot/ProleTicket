/**
 * LAN-only ProleTicket mobile demo gateway. No third-party deps.
 * Static production build + same-origin API; filtered Hardhat RPC only in local mode.
 * NEVER expose Hardhat itself or use real funds/keys with this gateway.
 */
import https from "node:https";
import http from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { resolve, extname, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";

const ALLOWED_RPC = new Set([
  "web3_clientVersion",
  "net_version",
  "eth_chainId",
  "eth_blockNumber",
  "eth_getBalance",
  "eth_getTransactionCount",
  "eth_getCode",
  "eth_call",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_feeHistory",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
  "eth_getLogs",
  "eth_syncing",
  "eth_sendRawTransaction",
]);
const MAX_RPC_BYTES = 128 * 1024;
export function isPrivateIPv4(host) {
  if (isIP(host) !== 4) return false;
  const [a, b] = host.split(".").map(Number);
  return (
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31)
  );
}
export function validateRpcPayload(payload) {
  const calls = Array.isArray(payload) ? payload : [payload];
  if (!calls.length || calls.length > 10) return false;
  return calls.every((call) => {
    if (
      !call ||
      typeof call !== "object" ||
      Array.isArray(call) ||
      Object.keys(call).some(
        (k) => !["jsonrpc", "id", "method", "params"].includes(k),
      ) ||
      call.jsonrpc !== "2.0" ||
      !Object.hasOwn(call, "id") ||
      !(
        call.id === null ||
        typeof call.id === "string" ||
        (typeof call.id === "number" && Number.isSafeInteger(call.id))
      ) ||
      typeof call.method !== "string" ||
      !ALLOWED_RPC.has(call.method) ||
      (call.params !== undefined && !Array.isArray(call.params))
    )
      return false;
    if (call.method === "eth_sendRawTransaction")
      return (
        call.params?.length === 1 &&
        typeof call.params[0] === "string" &&
        /^0x(?:[0-9a-f]{2}){1,65536}$/i.test(call.params[0])
      );
    return true;
  });
}
export function validateGatewayOrigin(raw, bind, lanHost) {
  const u = new URL(raw);
  const allowedHost = lanHost === undefined
    ? isPrivateIPv4(u.hostname)
    : /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.duckdns\.org$/.test(lanHost)
      && u.hostname === lanHost;
  if (
    u.protocol !== "https:" ||
    !allowedHost ||
    u.username ||
    u.password ||
    u.pathname !== "/" ||
    u.search ||
    u.hash ||
    !u.port ||
    !isPrivateIPv4(bind)
  )
    throw new Error(
      "Use an explicit private IPv4 HTTPS origin and private/loopback bind address",
    );
  return u;
}
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
};
function reply(res, status, data) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}
async function rpcBody(req) {
  let bytes = 0;
  const chunks = [];
  for await (const part of req) {
    bytes += part.length;
    if (bytes > MAX_RPC_BYTES) throw new Error("RPC request too large");
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
const hop = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
]);
function cleanHeaders(headers) {
  const dynamic = new Set(
    String(headers.connection ?? "")
      .split(",")
      .map((x) => x.trim().toLowerCase()),
  );
  return Object.fromEntries(
    Object.entries(headers).filter(([k]) => !hop.has(k) && !dynamic.has(k)),
  );
}
function apiProxy(req, res, origin, apiPort) {
  if (
    !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
    req.headers.origin !== origin.origin
  )
    return reply(res, 403, { error: "Invalid request origin" });
  const upstream = http.request(
    {
      hostname: "127.0.0.1",
      port: apiPort,
      method: req.method,
      path: req.url,
      headers: { ...cleanHeaders(req.headers), host: origin.host },
      timeout: 60000,
    },
    (response) => {
  const path = new URL(req.url, origin).pathname;

  if (path.startsWith("/api/auth/")) {
    console.log("[Mobile auth]", {
      method: req.method,
      path,
      status: response.statusCode,
      hasCookie: Boolean(req.headers.cookie),
      setsCookie: Boolean(response.headers["set-cookie"]),
    });
  }

  res.writeHead(response.statusCode ?? 502, cleanHeaders(response.headers));
      response.pipe(res);
    },
  );
  upstream.on("timeout", () => upstream.destroy());
  upstream.on("error", () =>
    reply(res, 502, { error: "Local API unavailable" }),
  );
  req.on("aborted", () => upstream.destroy());
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}
const createRateLimiter = () => {
  const counts = new Map();
  return (ip) => {
    const now = Date.now();
    const previous = counts.get(ip);
    if (counts.size > 256)
      for (const [key, value] of counts)
        if (value.until <= now) counts.delete(key);
    if (!previous && counts.size >= 256) return false;
    const value =
      previous && previous.until > now
        ? previous
        : { until: now + 60000, count: 0 };
    counts.set(ip, value);
    return ++value.count <= 600;
  };
};
// Only these two fixed API ports are supported; user input cannot select an
// arbitrary upstream. Testnet requires a separate, explicitly selected build.
export function gatewayProfile(env = process.env) {
  const mode = env.MOBILE_NETWORK ?? "local";
  if (mode === "local") return { mode, apiPort: 3001, localRpc: true, dist: env.MOBILE_DIST ?? "apps/web/dist" };
  if (mode === "arbitrum-sepolia") {
    if (!env.MOBILE_DIST?.trim()) throw new Error("Testnet requires an explicit Arbitrum Sepolia mobile dist");
    return { mode, apiPort: 3002, localRpc: false, dist: env.MOBILE_DIST };
  }
  throw new Error("Unknown mobile gateway network");
}
export async function startGateway(env = process.env) {
  const profile = gatewayProfile(env);
  const bind = env.MOBILE_BIND ?? "127.0.0.1";
  const lanHost = profile.mode === "arbitrum-sepolia" ? env.MOBILE_LAN_HOST : undefined;
  const origin = validateGatewayOrigin(env.MOBILE_ORIGIN ?? "", bind, lanHost);
  if (lanHost !== undefined) {
    const expected = env.MOBILE_LAN_IP ?? "";
    if (!isPrivateIPv4(expected))
      throw new Error("DuckDNS requires an explicit private MOBILE_LAN_IP");
    const records = await lookup(lanHost, { all: true });
    if (!records.length || records.some(r => r.family !== 4 || r.address !== expected))
      throw new Error("DuckDNS must resolve only to the configured private LAN IP");
  }
  const root = await realpath(resolve(profile.dist));
  await stat(resolve(root, "index.html"));
  const [key, cert] = await Promise.all([
    readFile(env.MOBILE_TLS_KEY),
    readFile(env.MOBILE_TLS_CERT),
  ]);
  const rate = createRateLimiter();
  let activeRpc = 0;
  const server = https.createServer(
    { key, cert, minVersion: "TLSv1.2" },
    async (req, res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader(
        "Permissions-Policy",
        "camera=(self), microphone=(), geolocation=()",
      );
      if (
        req.headers.host !== origin.host ||
        typeof req.url !== "string" ||
        !req.url.startsWith("/") ||
        req.url.startsWith("//")
      )
        return reply(res, 403, { error: "Invalid gateway host" });
      try {
        const path = decodeURIComponent(new URL(req.url, origin).pathname);
        if (path.startsWith("/api/")) return apiProxy(req, res, origin, profile.apiPort);
        if (!profile.localRpc && (path === "/rpc" || path.startsWith("/rpc/")))
          return reply(res, 404, { error: "Local RPC disabled for Arbitrum Sepolia" });
        if (path === "/rpc") {
          if (
            req.method !== "POST" ||
            !/^application\/json(?:;|$)/i.test(
              req.headers["content-type"] ?? "",
            ) ||
            (req.headers.origin !== undefined &&
              req.headers.origin !== origin.origin)
          )
            return reply(res, 403, { error: "RPC request not permitted" });
          if (activeRpc >= 16 || !rate(req.socket.remoteAddress ?? "unknown"))
            return reply(res, 429, { error: "RPC request limit" });
          activeRpc++;
          try {
            const body = await rpcBody(req);
            if (!validateRpcPayload(body))
              return reply(res, 403, {
                error: "RPC method or payload not permitted",
              });
            const upstream = await fetch("http://127.0.0.1:8545", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(30000),
            });
            res.writeHead(upstream.status, {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            });
            res.end(await upstream.text());
          } catch {
            reply(res, 502, {
              error: "Local RPC unavailable or invalid request",
            });
          } finally {
            activeRpc--;
          }
          return;
        }
        if (!["GET", "HEAD"].includes(req.method))
          return reply(res, 405, { error: "Method not allowed" });
        // Only public files from the built frontend. No source tree or dotfiles.
        if (
          path.includes("\\") ||
          path.split("/").some((part) => part.startsWith("."))
        )
          return reply(res, 404, { error: "Not found" });
        let file = resolve(root, "." + path);
        if (file !== root && !file.startsWith(root + sep))
          return reply(res, 404, { error: "Not found" });
        try {
          file = await realpath(file);
          if (!(await stat(file)).isFile()) throw new Error("Not file");
        } catch {
          if (extname(path)) return reply(res, 404, { error: "Not found" });
          file = await realpath(resolve(root, "index.html"));
        }
        if (!file.startsWith(root + sep) || !Object.hasOwn(mime, extname(file)))
          return reply(res, 404, { error: "Not found" });
        res.writeHead(200, {
          "Content-Type": mime[extname(file)],
          "Cache-Control": "no-store",
        });
        if (req.method === "HEAD") return res.end();
        const input = createReadStream(file);
        input.on("error", () => res.destroy());
        input.pipe(res);
      } catch {
        reply(res, 400, { error: "Invalid gateway request" });
      }
    },
  );
  server.requestTimeout = 60000;
  server.headersTimeout = 15000;
  server.maxConnections = 64;
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(Number(origin.port), bind, ok);
  });
  return server;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    await startGateway();
    console.log(
      `Mobile HTTPS gateway ready (${gatewayProfile().mode}). Use the configured private origin.`,
    );
  } catch {
    console.error(
      "Mobile gateway startup failed. Check the private origin, bind address, build and TLS files.",
    );
    process.exitCode = 1;
  }
}
