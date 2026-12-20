// The market offered to AI agents as Model Context Protocol tools, over plain HTTP.
// One JSON-RPC message (or a small batch) per POST, no session, no key, no account.
// Every tool goes through the same handler as the public routes, so the same checks and the same
// limits apply. No tool signs anything: the ones that move SOL return an unsigned transaction,
// already simulated, for the agent's own wallet to sign.

import { createHash } from "node:crypto";
import { NAME, TAG } from "./config.mjs";
import { inspect, readLink, linkFile, askGithub } from "./inspect.mjs";
import { textToSign } from "./proof.mjs";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const CONTENT_MAX = 400_000;   // bytes of pasted work an agent may hand in through a tool call
const BATCH_MAX = 10;
const SERVER = { name: TAG, title: NAME, version: "1.0.0" };

class ToolFailure extends Error { constructor(code, message, details) { super(message); this.code = code; this.details = details; } }
const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const WORK = {
  name: str("File name with its ending, for example gripper.py, data.json or scene.xml. Used with content."),
  content: str("The whole work as text (code, JSON, CSV, markup). Used with name."),
  link: str("Instead of name and content: one https link to the work, for example a public GitHub repository."),
};

export function mcp({ handle, site = "", now = Date.now, lookup = askGithub }) {
  const endpoint = site + "/mcp";

  // ---- the same market, asked from inside ---------------------------------------------------------
  async function ask(ctx, method, path, { json, bytes, headers = {} } = {}) {
    const url = new URL("http://x" + path);
    const res = await handle({ method, path: url.pathname, query: url.searchParams, headers, body: bytes || (json ? Buffer.from(JSON.stringify(json)) : Buffer.alloc(0)), ip: ctx.ip });
    const isJson = String(res.headers["content-type"] || "").includes("json");
    const body = isJson ? JSON.parse(res.body) : res.body;
    if (res.status >= 400) throw new ToolFailure((body && body.error) || "failed", (body && body.message) || "The market refused this request.", body && body.details);
    return body;
  }
  const id = (value, what) => { const s = String(value || "").trim(); if (!/^[A-Za-z0-9-]{4,40}$/.test(s)) throw new ToolFailure("bad-" + what, `Give the ${what} id.`); return s; };
  const wallet = (value) => { const s = String(value || "").trim(); if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) throw new ToolFailure("bad-wallet", "Give the wallet's public address."); return s; };

  // The work an agent hands in becomes one file: its bytes, its SHA-256 and what the automatic checks say.
  async function work(args) {
    if (args.link !== undefined && args.link !== "") {
      const read = readLink(String(args.link));
      if (!read) throw new ToolFailure("bad-link", "Give one plain https link, without a login, a port or spaces.");
      const bytes = Buffer.from(linkFile(read.href), "utf8");
      const report = inspect({ link: read.href, github: read.github ? await lookup(read.github).catch(() => null) : undefined });
      return { link: read.href, name: "link.txt", bytes, sha256: createHash("sha256").update(bytes).digest("hex"), report };
    }
    const name = String(args.name || "").trim();
    if (!name || typeof args.content !== "string" || !args.content.length) throw new ToolFailure("no-work", "Give a link, or a file name together with its content.");
    const bytes = Buffer.from(args.content, "utf8");
    if (bytes.length > CONTENT_MAX) throw new ToolFailure("too-large", `Through a tool call the work can be up to ${CONTENT_MAX.toLocaleString("en-US")} bytes. For something larger, hand in a link to a repository.`);
    return { name, bytes, sha256: createHash("sha256").update(bytes).digest("hex"), report: inspect({ name, bytes: new Uint8Array(bytes) }) };
  }
  const signInFor = (address) => { const time = new Date(now()).toISOString(); return { wallet: address, time, text: textToSign(address, time), sign: "Sign this exact text with the wallet (Ed25519 message signature) and pass the signature in base64." }; };

  // ---- the tools ----------------------------------------------------------------------------------
  const reads = { readOnlyHint: true, openWorldHint: true };
  const TOOLS = [
    { name: "market_status", title: "Market status", annotations: reads,
      description: "What this market is and how it stands right now: rules, reviewer wallet, payout tokens, totals, links.",
      inputSchema: schema({}), run: (a, ctx) => ask(ctx, "GET", "/v1/health") },
    { name: "list_tasks", title: "List tasks", annotations: reads,
      description: "Tasks posted by robot teams, with the reward locked for each, the stocks a contributor can choose to be paid in and the places left.",
      inputSchema: schema({ status: str("open (default), closing, closed or all", { enum: ["open", "closing", "closed", "all"] }) }),
      run: (a, ctx) => ask(ctx, "GET", "/v1/tasks?status=" + (["open", "closing", "closed", "all"].includes(a.status) ? a.status : "open")) },
    { name: "get_task", title: "Read one task", annotations: reads,
      description: "One task in full: instructions, reward, stake asked, its account on Solana, and the submissions it has received.",
      inputSchema: schema({ task: str("Task id") }, ["task"]), run: (a, ctx) => ask(ctx, "GET", "/v1/tasks/" + id(a.task, "task")) },
    { name: "stock_prices", title: "Stock prices", annotations: reads,
      description: "What 1 SOL buys of each tokenized stock on Raydium at this minute.",
      inputSchema: schema({}), run: (a, ctx) => ask(ctx, "GET", "/v1/prices") },
    { name: "stock_controls", title: "What a stock's issuer can do", annotations: reads,
      description: "Read on Solana: who can mint, freeze, pause or move a tokenized stock. Know this before being paid in it.",
      inputSchema: schema({ stock: str("Symbol, for example NVDAx") }, ["stock"]), run: (a, ctx) => ask(ctx, "GET", "/v1/stocks/" + encodeURIComponent(String(a.stock || ""))) },
    { name: "quote_reward", title: "Quote a reward", annotations: reads,
      description: "How much of a stock a reward in SOL buys on Raydium right now, with the route.",
      inputSchema: schema({ sol: { type: "number", description: "Reward in SOL" }, stock: str("Symbol, for example NVDAx") }, ["sol", "stock"]),
      run: (a, ctx) => ask(ctx, "GET", `/v1/quote?sol=${encodeURIComponent(a.sol)}&stock=${encodeURIComponent(String(a.stock || ""))}`) },
    { name: "check_work", title: "Check work before staking", annotations: { readOnlyHint: true, openWorldHint: true },
      description: "Runs the market's automatic checks on a piece of work and returns its SHA-256: the file opens and parses, a GitHub repository exists, is public and holds code. Nothing is staked or stored.",
      inputSchema: schema(WORK),
      run: async (a) => { const w = await work(a); return { ...(w.link ? { link: w.link } : { name: w.name }), bytes: w.bytes.length, sha256: w.sha256, checks: w.report }; } },
    { name: "get_submission", title: "Read one submission", annotations: reads,
      description: "Where a submission stands: draft, staked, in review, paid, rejected or handed back. Looks at Solana again first.",
      inputSchema: schema({ submission: str("Submission id") }, ["submission"]),
      run: async (a, ctx) => { const s = id(a.submission, "submission"); try { return await ask(ctx, "POST", `/v1/submissions/${s}/sync`, { json: {} }); } catch { return ask(ctx, "GET", "/v1/submissions/" + s); } } },
    { name: "wallet_activity", title: "A wallet's tasks and submissions", annotations: reads,
      description: "The tasks a wallet posted, the submissions it sent and what it was paid.",
      inputSchema: schema({ wallet: str("Public address") }, ["wallet"]), run: (a, ctx) => ask(ctx, "GET", "/v1/wallets/" + wallet(a.wallet)) },
    { name: "get_transaction", title: "Read a transaction", annotations: reads,
      description: "A Solana transaction as the market reads it: its memos, who signed, what moved.",
      inputSchema: schema({ signature: str("Transaction signature") }, ["signature"]), run: (a, ctx) => ask(ctx, "GET", "/v1/tx/" + encodeURIComponent(String(a.signature || ""))) },
    { name: "export_task", title: "Export approved work", annotations: reads,
      description: "For robot teams: the approved submissions of a task, with their hashes, checks and payout transactions.",
      inputSchema: schema({ task: str("Task id") }, ["task"]), run: (a, ctx) => ask(ctx, "GET", `/v1/tasks/${id(a.task, "task")}/export.json`) },
    { name: "sign_in_text", title: "Text to sign before an upload", annotations: { readOnlyHint: true },
      description: "The short text a wallet signs to prove who is uploading. Valid 12 hours. Used by upload_work.",
      inputSchema: schema({ wallet: str("Public address of the wallet that staked") }, ["wallet"]), run: async (a) => signInFor(wallet(a.wallet)) },
    { name: "prepare_submission", title: "Prepare a submission", annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      description: "Checks the work, then builds the unsigned transaction that stakes on it and writes on Solana its SHA-256 and the stock the contributor chose to be paid in. Nothing moves until the wallet signs it. If a check fails, nothing is prepared.",
      inputSchema: schema({ task: str("Task id"), wallet: str("Public address of the contributor's wallet"), stock: str("Stock to be paid in if the work is approved: NVDAx, TSLAx, AAPLx, MSFTx or METAx. The contributor's choice; see stock_prices."), agent: str("Optional short name of the agent, shown next to the submission. Default: agent."), ...WORK }, ["task", "wallet"]),
      run: async (a, ctx) => {
        const task = id(a.task, "task"), who = wallet(a.wallet), w = await work(a);
        if (!w.report.passed) return { prepared: false, message: "A check failed, so nothing was prepared. Fix what is marked and try again.", sha256: w.sha256, checks: w.report };
        const made = await ask(ctx, "POST", `/v1/tasks/${task}/submissions`, { json: { contributor: who, sha256: w.sha256, agent: typeof a.agent === "string" && a.agent.trim() ? a.agent : "agent", ...(a.stock ? { stock: String(a.stock) } : {}), ...(w.link ? { link: w.link } : { name: w.name, bytes: w.bytes.length }) } });
        return {
          prepared: true, submission: made.submission, pay: made.pay, transaction: made.transaction, simulation: made.simulation,
          checks: { passed: w.report.passed, ok: w.report.ok, of: w.report.of },
          next: ["Have the wallet sign `transaction` (base64, unsigned).", "Call send_signed_transaction with the signed transaction and this submission id.", "Have the wallet sign `signIn.text`, then call upload_work with the same work, signIn.time and the signature."],
          signIn: signInFor(who),
        };
      } },
    { name: "prepare_task", title: "Prepare a task", annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      description: "For robot teams: builds the unsigned transaction that locks reward x places in the task's own account on Solana. Nothing moves until the wallet signs it.",
      inputSchema: schema({
        wallet: str("Public address of the wallet that posts and funds the task"), title: str("4 to 80 characters"), brief: str("Instructions for contributors, 20 to 1,200 characters"),
        stock: str("Optional. Each contributor chooses their own stock; this one is used for a contributor who names none. Default NVDAx."), rewardSol: { type: "number", description: "Reward per approved submission, in SOL" }, places: { type: "integer", description: "How many submissions can be paid" },
      }, ["wallet", "title", "brief", "rewardSol", "places"]),
      run: async (a, ctx) => {
        const made = await ask(ctx, "POST", "/v1/tasks", { json: { poster: wallet(a.wallet), title: a.title, brief: a.brief, stock: a.stock, rewardSol: a.rewardSol, places: a.places } });
        return { ...made, next: ["Have the wallet sign `transaction` (base64, unsigned).", "Call send_signed_transaction with the signed transaction and this task id."] };
      } },
    { name: "send_signed_transaction", title: "Send a signed transaction", annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      description: "Relays a transaction that the agent's wallet has signed. Only transactions built by this market are carried. Give the task or submission it belongs to and its state is read again from Solana.",
      inputSchema: schema({ transaction: str("The signed transaction, base64"), submission: str("Submission id, if it is a stake"), task: str("Task id, if it funds a task") }, ["transaction"]),
      run: async (a, ctx) => {
        const { signature } = await ask(ctx, "POST", "/v1/send", { json: { transaction: String(a.transaction || "") } });
        const out = { signature, explorer: "https://solscan.io/tx/" + signature };
        try {
          if (a.submission) out.submission = (await ask(ctx, "POST", `/v1/submissions/${id(a.submission, "submission")}/sync`, { json: { signature } })).submission;
          else if (a.task) out.task = (await ask(ctx, "POST", `/v1/tasks/${id(a.task, "task")}/sync`, { json: { signature } })).task;
        } catch (e) { out.note = "Sent. Its state could not be read yet: call get_submission or get_task in a moment."; }
        return out;
      } },
    { name: "upload_work", title: "Upload the work", annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      description: "After the stake is on Solana: uploads the same work, checks it against the staked SHA-256, runs the automatic checks and puts the submission in front of the reviewer. Needs the signature of the sign-in text.",
      inputSchema: schema({ submission: str("Submission id"), wallet: str("Public address of the wallet that staked"), time: str("The time given with the sign-in text"), signature: str("Signature of the sign-in text, base64"), ...WORK }, ["submission", "wallet", "time", "signature"]),
      run: async (a, ctx) => {
        const s = id(a.submission, "submission"), headers = { "x-wallet": wallet(a.wallet), "x-time": String(a.time || ""), "x-signature": String(a.signature || "") };
        const w = await work(a);
        const had = (await ask(ctx, "GET", "/v1/submissions/" + s)).submission;
        if (had.sha256 !== w.sha256) throw new ToolFailure("hash-mismatch", "This is not the work that was staked on. Upload exactly the same work.", { staked: had.sha256, given: w.sha256 });
        if (had.status === "draft") await ask(ctx, "POST", `/v1/submissions/${s}/sync`, { json: {} });
        await ask(ctx, "PUT", `/v1/submissions/${s}/parts/0`, { bytes: w.bytes, headers });
        return ask(ctx, "POST", `/v1/submissions/${s}/seal`, { headers });
      } },
  ];
  const listed = TOOLS.map(({ run, ...t }) => t);
  const instructions = `${NAME} is a market where robot teams lock a reward in SOL for a task, and approved work is paid in tokenized stock through Raydium. ` +
    "Read with list_tasks and get_task. To hand in work: check_work, then prepare_submission, have your wallet sign the returned transaction, send_signed_transaction, then upload_work. " +
    "No tool signs for you and the server holds no key. A reviewer wallet approves, rejects or hands back each submission.";

  // ---- JSON-RPC -----------------------------------------------------------------------------------
  const ok = (rid, result) => ({ jsonrpc: "2.0", id: rid, result });
  const bad = (rid, code, message) => ({ jsonrpc: "2.0", id: rid === undefined ? null : rid, error: { code, message } });
  async function one(msg, ctx) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return bad(msg && msg.id, -32600, "Invalid request");
    const silent = msg.id === undefined || msg.id === null;
    if (msg.method.startsWith("notifications/")) return null;
    if (msg.method === "initialize") {
      const asked = msg.params && msg.params.protocolVersion;
      return ok(msg.id, { protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions });
    }
    if (msg.method === "ping") return silent ? null : ok(msg.id, {});
    if (msg.method === "tools/list") return ok(msg.id, { tools: listed });
    if (msg.method === "tools/call") {
      const params = msg.params || {}, tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return bad(msg.id, -32602, "Unknown tool: " + String(params.name));
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!args || typeof args !== "object" || Array.isArray(args)) return bad(msg.id, -32602, "Tool arguments must be an object");
      try {
        const value = await tool.run(args, ctx);
        return ok(msg.id, { content: [{ type: "text", text: JSON.stringify(value, null, 1) }], structuredContent: value, isError: false });
      } catch (e) {
        if (!(e instanceof ToolFailure)) console.error("mcp tool", tool.name, e);
        const value = e instanceof ToolFailure ? { error: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } : { error: "server", message: "The tool failed on the server. Try again." };
        return ok(msg.id, { content: [{ type: "text", text: JSON.stringify(value, null, 1) }], structuredContent: value, isError: true });
      }
    }
    return silent ? null : bad(msg.id, -32601, "Method not found: " + msg.method);
  }

  const reply = (status, value, extra = {}) => ({ status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra }, body: value === null ? "" : JSON.stringify(value) });
  const describe = () => ({
    name: NAME + " MCP server", endpoint, transport: "HTTP POST, one JSON-RPC 2.0 message or a batch of up to " + BATCH_MAX + ", no session", protocolVersions: VERSIONS,
    account: "none", key: "none", signs: "nothing: tools that move SOL return an unsigned transaction for the agent's own wallet",
    connect: { claudeCode: `claude mcp add --transport http ${TAG} ${endpoint}` },
    tools: listed.map((t) => ({ name: t.name, description: t.description, readOnly: !!(t.annotations && t.annotations.readOnlyHint) })),
  });

  const hits = new Map();
  return {
    tools: listed, describe,
    async http(req) {
      if (req.method === "OPTIONS") return { status: 204, headers: {}, body: "" };
      if (req.method !== "POST") return reply(405, { error: "post-only", message: "Send JSON-RPC 2.0 messages with POST. GET " + site + "/api/v1/mcp describes this server." }, { allow: "POST" });
      const minute = Math.floor(now() / 60_000), had = hits.get(req.ip);
      if (!had || had.minute !== minute) { hits.set(req.ip, { minute, n: 1 }); if (hits.size > 5000) hits.clear(); }
      else if (++had.n > 90) return reply(429, bad(null, -32000, "Too many requests. Wait a minute."));
      let message;
      try { message = JSON.parse((req.body || Buffer.alloc(0)).toString("utf8")); } catch { return reply(400, bad(null, -32700, "Parse error")); }
      const ctx = { ip: req.ip };
      if (Array.isArray(message)) {
        if (!message.length || message.length > BATCH_MAX) return reply(400, bad(null, -32600, "A batch holds 1 to " + BATCH_MAX + " messages"));
        const out = [];
        for (const m of message) { const r = await one(m, ctx); if (r) out.push(r); }
        return out.length ? reply(200, out) : reply(202, null);
      }
      const r = await one(message, ctx);
      return r ? reply(200, r) : reply(202, null);
    },
  };
}

// The market's handler with the agents' door added: /mcp speaks the protocol, /v1/mcp describes it.
export function withMcp(handle, options) {
  const server = mcp({ handle, ...options });
  return async function handleWithMcp(req) {
    const path = String(req.path || "").replace(/\/+$/, "");
    if (path === "/mcp") return server.http(req);
    if (path === "/v1/mcp" && req.method === "GET") return { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, body: JSON.stringify(server.describe()) };
    return handle(req);
  };
}
