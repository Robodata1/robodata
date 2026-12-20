// The hosted function. Its public address, the reviewer's public address and the links are fixed at
// deploy time in ../lib/site.json: nothing here is taken from the request, and no key is read.
// Environment: BLOB_READ_WRITE_TOKEN (set by the host's file store), SOLANA_RPC (optional, comma separated).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chain } from "../lib/solana.mjs";
import { raydium } from "../lib/raydium.mjs";
import { blobStore } from "../lib/store.mjs";
import { market } from "../lib/market.mjs";
import { app } from "../lib/app.mjs";
import { withMcp } from "../lib/mcp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const conf = JSON.parse(fs.readFileSync(path.join(here, "..", "lib", "site.json"), "utf8"));
const endpoints = (process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com,https://solana-rpc.publicnode.com").split(",").map((s) => s.trim()).filter(Boolean);

let handle;
function ready() {
  if (handle) return handle;
  const sol = chain({ endpoints }), ray = raydium();
  const mk = market({ store: blobStore({ prefix: "market" }), sol, ray, reviewer: conf.reviewer || "", publicBase: conf.site + "/api" });
  return (handle = withMcp(app({ mk, sol, ray, site: conf.site, links: conf.links }), { site: conf.site }));
}

export default async function handler(req, res) {
  const url = new URL(req.url, "http://x");
  const forwarded = url.searchParams.get("__path");
  url.searchParams.delete("__path");
  const route = "/" + String(forwarded === null ? url.pathname.replace(/^\/api/, "") : forwarded).replace(/^\/+/, "");
  // The host parses a body when it is first read and throws on broken JSON: a broken body is passed
  // on as broken, so the caller gets this market's own error.
  let body = Buffer.alloc(0);
  if (req.method !== "GET" && req.method !== "HEAD") {
    let parsed, broken = false;
    try { parsed = req.body; } catch { broken = true; }
    if (broken) body = Buffer.from("{");
    else if (Buffer.isBuffer(parsed)) body = parsed;
    else if (typeof parsed === "string") body = Buffer.from(parsed);
    else if (parsed && typeof parsed === "object") body = Buffer.from(JSON.stringify(parsed));
  }
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  let out;
  try { out = await ready()({ method: req.method, path: route, query: url.searchParams, headers: req.headers, body, ip }); }
  catch { out = { status: 500, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "server", message: "The server failed on this request. Try again." }) }; }
  res.statusCode = out.status;
  for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
  res.end(out.body);
}
