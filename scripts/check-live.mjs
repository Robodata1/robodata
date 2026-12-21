// Checks a running copy of the market from outside. It reads, builds and simulates; it signs and sends nothing.
//   node scripts/check-live.mjs https://public-address        (or http://localhost:8813)
// It leaves one unfunded draft task, which the market forgets by itself.

import { escrowOf } from "../lib/solana.mjs";
import { STOCKS } from "../lib/stocks.mjs";
import { readFileSync } from "node:fs";
import { readRobot, SAMPLE_ARM } from "../lib/urdf.mjs";
import { agent, walletFrom, newWalletBytes } from "../agent/robodata-agent.mjs";

const site = (process.argv[2] || "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(site)) { console.error("Give the address: node scripts/check-live.mjs https://example.com"); process.exit(1); }
const api = site + "/api/v1";
let bad = 0, n = 0;
const ask = async (path, init) => { const r = await fetch(path.startsWith("http") ? path : api + path, init); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {} return { status: r.status, text, json, type: r.headers.get("content-type") || "" }; };
const post = (path, body, raw) => ask(path, { method: "POST", headers: { "content-type": "application/json" }, body: raw ? body : JSON.stringify(body) });
const check = async (label, work) => {
  n++;
  try { const note = await work(); console.log("ok   " + label + (note ? "  " + note : "")); }
  catch (e) { bad++; console.log("FAIL " + label + "  " + (e && e.message ? e.message : e)); }
};
const must = (cond, why) => { if (!cond) throw new Error(why); };
const POSTER = "AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2";   // a public address that holds SOL: simulations pass, nothing is signed

let health;
await check("site answers", async () => { const r = await ask(site + "/"); must(r.status === 200 && r.text.includes("<canvas"), "status " + r.status); });
for (const f of ["style.css", "app.js", "hero.js", "robot.js", "inspect.mjs", "assets/logo.png", "assets/hands.bin", "assets/hands.webp", "links.json"]) await check("site file " + f, async () => { const r = await fetch(site + "/" + f); must(r.status === 200, "status " + r.status); });
await check("health", async () => { const r = await ask("/health"); must(r.status === 200 && r.json, "status " + r.status); health = r.json; must(!r.text.includes("null"), "an empty field in the answer"); must(health.keysHeldByServer === 0, "keys"); return health.summary; });
const open = !!health.reviewer;
if (open) await check("reviewer is a wallet address", async () => { must(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(health.reviewer), "reviewer"); return health.reviewer; });
else await check("no reviewer wallet named: no reward can be locked", async () => { const r = await post("/tasks", { poster: POSTER, title: "Outside check", brief: "A task created by the outside check. It is never funded.", stock: "NVDAx", rewardSol: 0.02, places: 1 }); must(r.status === 503 && r.json.error === "no-reviewer", "status " + r.status); return r.json.error; });
await check("stocks", async () => { const r = await ask("/stocks"); must(r.json.stocks.length === STOCKS.length, "count"); return r.json.stocks.map((s) => s.symbol).join(" "); });
await check("issuer controls read on Solana", async () => { const r = await ask("/stocks/NVDAx"); must(r.status === 200 && r.json.controls && r.json.mint === STOCKS[0].mint, "status " + r.status); return "freeze: " + r.json.controls.freezeAccounts; });
await check("Raydium prices", async () => { const r = await ask("/prices"); must(r.status === 200 && r.json.stocks.every((s) => s.perSol > 0), "status " + r.status); return r.json.stocks.map((s) => s.symbol + " " + s.perSol.toFixed(4)).join(" · "); });
await check("quote for one reward", async () => { const r = await ask("/quote?stock=TSLAx&sol=0.05"); must(r.status === 200 && r.json.out > 0, "status " + r.status); return "0.05 SOL → " + r.json.out + " TSLAx"; });
await check("task list", async () => { const r = await ask("/tasks?status=all"); must(r.status === 200 && Array.isArray(r.json.tasks), "status " + r.status); return r.json.tasks.length + " task(s)"; });
await check("review queue is public", async () => { const r = await ask("/review"); must(r.status === 200 && Array.isArray(r.json.submissions) && (!open || r.json.reviewer === health.reviewer), "status " + r.status); });
let task;
if (open) await check("create a task: built and simulated on mainnet", async () => {
  const r = await post("/tasks", { poster: POSTER, title: "Outside check", brief: "A task created by the outside check. It is never funded and is forgotten by itself.", rewardSol: 0.02, places: 1 });
  must(r.status === 201 && r.json.transaction && r.json.simulation.ok, "status " + r.status + " " + r.text.slice(0, 160)); task = r.json.task;
  return task.id + " · " + r.json.simulation.units + " units";
});
if (open) await check("the contributor chooses the stock of the payout", async () => {
  must(task && task.payout && task.payout.chosenBy === "contributor" && task.payout.stocks.length === STOCKS.length, "the task does not list the stocks");
  const c = await post(`/tasks/${task.id}/submissions`, { contributor: "FWznbcNXWQuHTawe9RxvQ2LdCENssh12dsznf4RiouN5", sha256: "ab".repeat(32), bytes: 500000, name: "work.zip", stock: "DOGE" });
  must(c.status >= 400, "accepted an unlisted stock");
  return task.payout.stocks.join(" ");
});
if (open) await check("task account follows the published rule", async () => { const mine = escrowOf(health.reviewer, task.id); must(task && String(mine.toBase58 ? mine.toBase58() : mine) === task.escrow, "address differs"); return task.escrow; });
if (open) await check("an unfunded task stays closed to submissions", async () => { const r = await post(`/tasks/${task.id}/sync`, {}); must(r.json.task.status === "draft", r.json.task.status); const c = await post(`/tasks/${task.id}/submissions`, { contributor: "FWznbcNXWQuHTawe9RxvQ2LdCENssh12dsznf4RiouN5", sha256: "ab".repeat(32), bytes: 500000, name: "work.zip" }); must(c.status >= 400 && c.json.error, "accepted a submission"); return c.json.error; });
await check("upload needs a sign-in", async () => { const r = await ask("/submissions/aaaaaaaa-aaaaaa/parts/0", { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(64) }); must(r.status === 401 || r.status === 404, "status " + r.status); return r.json.error; });
await check("reviewer routes need the reviewer", async () => { const r = await post("/review/submissions/aaaaaaaa-aaaaaa/pay", {}); must(r.status === 401 || r.status === 403, "status " + r.status); return r.json.error; });
await check("marking a submission as checked needs the reviewer", async () => { const r = await post("/review/submissions/aaaaaaaa-aaaaaa/checked", {}); must(r.status === 401 || r.status === 403, "status " + r.status); return r.json.error; });
await check("relay refuses a foreign transaction", async () => { const r = await post("/send", { transaction: "AAAA" }); must(r.status === 400, "status " + r.status); return r.json.error; });
await check("broken JSON", async () => { const r = await post("/tasks", "{oops", true); must(r.status === 400 && r.json.error === "bad-json", "status " + r.status); });
await check("unknown route", async () => { const r = await ask("/nope"); must(r.status === 404 && r.json.error === "no-route", "status " + r.status); });
if (open) await check("bad input is named", async () => { const r = await post("/tasks", { poster: POSTER, title: "x", brief: "short", stock: "NVDAx", rewardSol: 0.02, places: 1 }); must(r.status === 400 && r.json.message, "status " + r.status); return r.json.error; });
await check("wallet page", async () => { const r = await ask("/wallets/" + POSTER); must(r.status === 200 && Array.isArray(r.json.tasks), "status " + r.status); });

// The agents' door: the Model Context Protocol server, spoken to the way an agent does.
let rid = 1;
const rpc = (method, params) => post(site + "/mcp", { jsonrpc: "2.0", id: rid++, method, ...(params ? { params } : {}) });
const tool = async (name, args = {}) => { const r = await rpc("tools/call", { name, arguments: args }); must(r.status === 200 && r.json && r.json.result, "status " + r.status + " " + r.text.slice(0, 120)); return r.json.result; };
let tools = [];
await check("MCP: handshake", async () => { const r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "outside-check", version: "1" } }); must(r.status === 200 && r.json.result.serverInfo.name && r.json.result.capabilities.tools, "status " + r.status); return r.json.result.serverInfo.name + " · " + r.json.result.protocolVersion; });
await check("MCP: tool list", async () => { const r = await rpc("tools/list"); tools = r.json.result.tools; must(tools.length >= 16 && tools.every((t) => t.description && t.inputSchema), "tools " + tools.length); return tools.length + " tools"; });
await check("MCP: described, and announced by the health route", async () => { const r = await ask("/mcp"); must(r.status === 200 && r.json.tools.length === tools.length && r.json.endpoint === site + "/mcp" && health.agents && health.agents.mcp === site + "/mcp", "status " + r.status); return r.json.endpoint; });
await check("MCP: also answers under /api/mcp", async () => { const r = await post(site + "/api/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }); must(r.status === 200 && r.json.result, "status " + r.status); });
await check("MCP: an agent reads the tasks", async () => { const r = await tool("list_tasks", { status: "all" }); must(!r.isError && Array.isArray(r.structuredContent.tasks), "error"); return r.structuredContent.tasks.length + " task(s)"; });
await check("MCP: an agent has code checked", async () => { const r = await tool("check_work", { name: "gripper.py", content: "def can_grasp(w, g):\n    return 0 < w <= 85 and 0 < g <= 500\n" }); must(r.structuredContent.checks.passed && /^[0-9a-f]{64}$/.test(r.structuredContent.sha256), "checks"); return r.structuredContent.checks.ok + "/" + r.structuredContent.checks.of + " passed"; });
await check("robot viewer: the reader served is the one in this repository", async () => { const r = await ask(site + "/urdf.mjs"); must(r.status === 200 && r.text.replace(/\r\n/g, "\n") === readFileSync(new URL("../lib/urdf.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n"), "status " + r.status + ", or the file differs"); const arm = readRobot(SAMPLE_ARM); must(arm.ok, "the sample does not read"); return arm.links.length + " links · " + arm.joints.length + " joints in the sample"; });
await check("MCP: a robot file is read before any stake", async () => { const r = await tool("check_work", { name: "arm.urdf", content: SAMPLE_ARM }); must(r.structuredContent.checks.passed && r.structuredContent.checks.checks.some((c) => c.check === "The robot holds together"), "not read"); const b = await tool("check_work", { name: "arm.urdf", content: '<robot name="x"><link name="a"/><link name="b"/></robot>' }); must(b.structuredContent.checks.passed === false, "two loose links passed"); return r.structuredContent.checks.checks.find((c) => c.check === "The robot holds together").detail; });
await check("MCP: broken work is refused before any stake", async () => { const r = await tool("check_work", { name: "data.json", content: "{ not json" }); must(r.structuredContent.checks.passed === false, "passed"); });
if (open) await check("MCP: a task is prepared as an unsigned transaction, simulated on mainnet", async () => {
  const r = await tool("prepare_task", { wallet: POSTER, title: "Outside check", brief: "A task prepared by the outside check through the MCP server. It is never funded.", stock: "NVDAx", rewardSol: 0.02, places: 1 });
  must(!r.isError && r.structuredContent.transaction && r.structuredContent.simulation.ok, JSON.stringify(r.structuredContent).slice(0, 160));
  return r.structuredContent.task.id + " · " + r.structuredContent.simulation.units + " units";
});
await check("MCP: nothing is carried that this market did not build", async () => { const r = await tool("send_signed_transaction", { transaction: "AAAA" }); must(r.isError === true, "carried"); return r.structuredContent.error; });
await check("MCP: an unknown tool and a GET are refused", async () => { const r = await rpc("tools/call", { name: "sign_for_me" }); must(r.json.error && r.json.error.code === -32602, "code"); const g = await ask(site + "/mcp"); must(g.status === 405, "GET " + g.status); });

// The agent kit: the file served is the one in this repository, and it works against this market.
// Its wallet here is made in memory and thrown away: nothing is staked.
// (a hosted copy names its own address in the file; a local run serves the file untouched)
const kitFile = (name) => readFileSync(new URL("../agent/" + name, import.meta.url), "utf8").replace(/\r\n/g, "\n");
for (const name of ["robodata-agent.mjs", "SKILL.md"]) await check("agent kit: " + name + " is served as it is in the repository", async () => { const r = await ask(site + "/agent/" + name); must(r.status === 200, "status " + r.status); const served = r.text.replace(/\r\n/g, "\n"); must(served === kitFile(name) || served === kitFile(name).replaceAll("https://www.robodata-o.com", site), "the served file differs"); return r.text.split("\n").length + " lines"; });
const robot = agent({ site, wallet: walletFrom(newWalletBytes()) });
await check("agent kit: an agent reads the tasks", async () => { const list = await robot.tasks(); must(Array.isArray(list), "no list"); return list.length + " task(s)"; });
await check("agent kit: an agent has its code checked", async () => { const c = await robot.check({ name: "gripper.py", bytes: Buffer.from("def can_grasp(width_mm, weight_g):\n    return 0 < width_mm <= 85 and 0 < weight_g <= 500\n") }); must(c.checks && c.checks.passed, "not passed"); return c.checks.ok + "/" + c.checks.of + " passed"; });
await check("agent kit: an agent's wallet has a page of its own", async () => { const p = await robot.status(); must(Array.isArray(p.submissions) && p.submissions.length === 0, "unexpected"); return "empty, as a new wallet's should be"; });

console.log(bad ? `\n${bad} of ${n} failed` : `\nall ${n} checks passed, nothing was signed or sent`);
process.exit(bad ? 1 : 0);
