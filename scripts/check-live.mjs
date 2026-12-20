// Checks a running copy of the market from outside. It reads, builds and simulates; it signs and sends nothing.
//   node scripts/check-live.mjs https://public-address        (or http://localhost:8813)
// It leaves one unfunded draft task, which the market forgets by itself.

import { escrowOf } from "../lib/solana.mjs";
import { STOCKS } from "../lib/stocks.mjs";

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
for (const f of ["style.css", "app.js", "hero.js", "assets/logo.png", "assets/hands.bin", "assets/hands.webp", "links.json"]) await check("site file " + f, async () => { const r = await fetch(site + "/" + f); must(r.status === 200, "status " + r.status); });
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
  const r = await post("/tasks", { poster: POSTER, title: "Outside check", brief: "A task created by the outside check. It is never funded and is forgotten by itself.", stock: "NVDAx", rewardSol: 0.02, places: 1 });
  must(r.status === 201 && r.json.transaction && r.json.simulation.ok, "status " + r.status + " " + r.text.slice(0, 160)); task = r.json.task;
  return task.id + " · " + r.json.simulation.units + " units";
});
if (open) await check("task account follows the published rule", async () => { const mine = escrowOf(health.reviewer, task.id); must(task && String(mine.toBase58 ? mine.toBase58() : mine) === task.escrow, "address differs"); return task.escrow; });
if (open) await check("an unfunded task stays closed to submissions", async () => { const r = await post(`/tasks/${task.id}/sync`, {}); must(r.json.task.status === "draft", r.json.task.status); const c = await post(`/tasks/${task.id}/submissions`, { contributor: "FWznbcNXWQuHTawe9RxvQ2LdCENssh12dsznf4RiouN5", sha256: "ab".repeat(32), bytes: 500000, name: "work.zip" }); must(c.status >= 400 && c.json.error, "accepted a submission"); return c.json.error; });
await check("upload needs a sign-in", async () => { const r = await ask("/submissions/aaaaaaaa-aaaaaa/parts/0", { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(64) }); must(r.status === 401 || r.status === 404, "status " + r.status); return r.json.error; });
await check("reviewer routes need the reviewer", async () => { const r = await post("/review/submissions/aaaaaaaa-aaaaaa/pay", {}); must(r.status === 401 || r.status === 403, "status " + r.status); return r.json.error; });
await check("relay refuses a foreign transaction", async () => { const r = await post("/send", { transaction: "AAAA" }); must(r.status === 400, "status " + r.status); return r.json.error; });
await check("broken JSON", async () => { const r = await post("/tasks", "{oops", true); must(r.status === 400 && r.json.error === "bad-json", "status " + r.status); });
await check("unknown route", async () => { const r = await ask("/nope"); must(r.status === 404 && r.json.error === "no-route", "status " + r.status); });
if (open) await check("bad input is named", async () => { const r = await post("/tasks", { poster: POSTER, title: "x", brief: "short", stock: "NVDAx", rewardSol: 0.02, places: 1 }); must(r.status === 400 && r.json.message, "status " + r.status); return r.json.error; });
await check("wallet page", async () => { const r = await ask("/wallets/" + POSTER); must(r.status === 200 && Array.isArray(r.json.tasks), "status " + r.status); });

console.log(bad ? `\n${bad} of ${n} failed` : `\nall ${n} checks passed, nothing was signed or sent`);
process.exit(bad ? 1 : 0);
