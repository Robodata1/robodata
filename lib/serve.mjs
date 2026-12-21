// The local server: the site and the API on one port.
//   node lib/serve.mjs --dev      builds and simulates on Solana mainnet, settles in a ledger in memory
//   node lib/serve.mjs            real settlement; needs REVIEWER (the public address of the reviewer wallet)
// Environment: PORT, SOLANA_RPC (comma separated), REVIEWER, PUBLIC_URL, DATA_DIR.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chain } from "./solana.mjs";
import { raydium } from "./raydium.mjs";
import { devChain } from "./devchain.mjs";
import { diskStore } from "./store.mjs";
import { market } from "./market.mjs";
import { app } from "./app.mjs";
import { withMcp } from "./mcp.mjs";
import { NAME } from "./config.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dev = process.argv.includes("--dev");
const port = Number(process.env.PORT || 8813);
const site = (process.env.PUBLIC_URL || "http://localhost:" + port).replace(/\/+$/, "");
const endpoints = (process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com,https://solana-rpc.publicnode.com").split(",").map((s) => s.trim()).filter(Boolean);
// In a development run nobody signs, so the reviewer is a public address that holds SOL on mainnet:
// simulations pass, and nothing can be sent.
const reviewer = process.env.REVIEWER || (dev ? "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" : "");
if (!reviewer) { console.error("Set REVIEWER to the public address of the reviewer wallet, or run with --dev."); process.exit(1); }

const real = chain({ endpoints });
const sol = dev ? devChain(real) : real;
const ray = raydium();
const store = diskStore(process.env.DATA_DIR || path.join(here, "..", "data", dev ? "dev-store" : "store"));
const mk = market({ store, sol, ray, reviewer, publicBase: site + "/api" });
const handle = withMcp(app({ mk, sol, ray, site, ...(dev ? { identify: (headers) => String(headers["x-wallet"] || "") || (() => { throw Object.assign(new Error("Sign in with your wallet first."), { status: 401, code: "sign-in" }); })() } : {}) }), { site });

const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".webp": "image/webp", ".mp4": "video/mp4", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8", ".ico": "image/x-icon" };
const root = path.join(here, "..", "site");

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.startsWith("/api/") || url.pathname === "/mcp") {
    const chunks = []; let size = 0;
    for await (const piece of req) { size += piece.length; if (size > 4_200_000) { res.writeHead(413, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "too-large", message: "That request is too large." })); } chunks.push(piece); }
    const out = await handle({ method: req.method, path: url.pathname === "/mcp" ? "/mcp" : url.pathname.slice(4), query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks), ip: req.socket.remoteAddress || "local" });
    res.writeHead(out.status, out.headers);
    return res.end(out.body);
  }
  // the checks and the robot reader are two files, used by the server and by the page
  // the agent kit is two files of the repository, served as they are
  const kit = { "/agent/robodata-agent.mjs": "robodata-agent.mjs", "/agent/SKILL.md": "SKILL.md" }[url.pathname];
  const shared = { "/inspect.mjs": "inspect.mjs", "/urdf.mjs": "urdf.mjs" }[url.pathname];
  let file = shared ? path.join(here, shared) : kit ? path.join(here, "..", "agent", kit) : path.normalize(path.join(root, decodeURIComponent(url.pathname)));
  if (!file.startsWith(root) && !shared && !kit) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
  if (!fs.existsSync(file)) { res.writeHead(404, { "content-type": "text/plain" }); return res.end("not found"); }
  res.writeHead(200, { "content-type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream", "cache-control": "no-store" });
  fs.createReadStream(file).pipe(res);
}).listen(port, () => console.log(`${NAME} on http://localhost:${port}  (${dev ? "development: local ledger" : "solana mainnet"}, reviewer ${reviewer})`));
