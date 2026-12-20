import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { diskStore } from "../lib/store.mjs";
import { market } from "../lib/market.mjs";
import { app } from "../lib/app.mjs";
import { withMcp } from "../lib/mcp.mjs";
import { offlineChain, offlineRaydium } from "./fakes.mjs";

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const signText = (pair, text) => sign(null, Buffer.from(text), createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(pair.secretKey.slice(0, 32))]), format: "der", type: "pkcs8" })).toString("base64");
const CODE = "def can_grasp(width_mm, weight_g):\n    return 0 < width_mm <= 85 and 0 < weight_g <= 500\n\nprint(can_grasp(40, 100))\n";

function world() {
  const reviewer = Keypair.generate(), poster = Keypair.generate(), maker = Keypair.generate();
  const sol = offlineChain(), ray = offlineRaydium();
  const mk = market({ store: diskStore(mkdtempSync(join(tmpdir(), "market-mcp-"))), sol, ray, reviewer: reviewer.publicKey.toBase58(), publicBase: "https://example.test/api" });
  const lookup = async (r) => (r.repo === "missing" ? { found: false } : { found: true, private: false, empty: false, branch: "main", language: "Python", pushed: "2026-01-01T00:00:00Z" });
  const handle = withMcp(app({ mk, sol, ray, site: "https://example.test" }), { site: "https://example.test", lookup });
  let n = 0;
  const http = async (method, path, body, ip = "agent-" + (n++ % 50)) => {
    const url = new URL("http://x" + path);
    const res = await handle({ method, path: url.pathname, query: url.searchParams, headers: {}, body: body === undefined ? Buffer.alloc(0) : Buffer.from(typeof body === "string" ? body : JSON.stringify(body)), ip });
    return { status: res.status, headers: res.headers, body: res.body ? JSON.parse(res.body) : null };
  };
  let rid = 1;
  const rpc = (method, params) => http("POST", "/mcp", { jsonrpc: "2.0", id: rid++, method, ...(params ? { params } : {}) });
  const tool = async (name, args = {}) => { const r = await rpc("tools/call", { name, arguments: args }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.result; };
  return { reviewer, poster, maker, http, rpc, tool };
}

test("the handshake, the tool list and the description", async () => {
  const w = world();
  const hello = await w.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(hello.body.result.protocolVersion, "2025-06-18");
  assert.equal(hello.body.result.serverInfo.name, "robodata");
  assert.equal((await w.rpc("initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion, "2025-11-25");
  assert.equal((await w.http("POST", "/mcp", { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.deepEqual((await w.rpc("ping")).body.result, {});
  const list = (await w.rpc("tools/list")).body.result.tools;
  assert.equal(list.length, 16);
  for (const t of list) { assert.ok(t.description.length > 20, t.name); assert.equal(t.inputSchema.type, "object"); assert.equal(t.run, undefined); }
  const told = await w.http("GET", "/v1/mcp");
  assert.equal(told.body.endpoint, "https://example.test/mcp");
  assert.equal(told.body.tools.length, 16);
  assert.match(told.body.signs, /^nothing/);
  assert.equal((await w.http("GET", "/v1/health")).body.agents.mcp, "https://example.test/mcp");
});

test("what is not a proper call is refused in the protocol's own words", async () => {
  const w = world();
  assert.equal((await w.http("GET", "/mcp")).status, 405);
  assert.equal((await w.http("POST", "/mcp", "{")).body.error.code, -32700);
  assert.equal((await w.http("POST", "/mcp", { id: 1, method: "ping" })).body.error.code, -32600);
  assert.equal((await w.rpc("nothing/here")).body.error.code, -32601);
  assert.equal((await w.rpc("tools/call", { name: "sign_for_me" })).body.error.code, -32602);
  assert.equal((await w.rpc("tools/call", { name: "get_task", arguments: [] })).body.error.code, -32602);
  assert.equal((await w.http("POST", "/mcp", [])).status, 400);
  const batch = await w.http("POST", "/mcp", [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]);
  assert.equal(batch.body.length, 2);
  const missing = await w.tool("get_task", { task: "nope1234" });
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent.error, "no-task");
});

test("work is checked before anything is prepared", async () => {
  const w = world();
  const good = await w.tool("check_work", { name: "gripper.py", content: CODE });
  assert.equal(good.structuredContent.checks.passed, true);
  assert.equal(good.structuredContent.sha256, createHash("sha256").update(CODE).digest("hex"));
  const broken = await w.tool("check_work", { name: "data.json", content: "{ not json" });
  assert.equal(broken.structuredContent.checks.passed, false);
  const repo = await w.tool("check_work", { link: "https://github.com/someone/gripper" });
  assert.equal(repo.structuredContent.checks.passed, true);
  const gone = await w.tool("check_work", { link: "https://github.com/someone/missing" });
  assert.equal(gone.structuredContent.checks.passed, false);
  assert.equal((await w.tool("check_work", { link: "http://plain.example/x" })).structuredContent.error, "bad-link");
  assert.equal((await w.tool("check_work", {})).structuredContent.error, "no-work");
  assert.equal((await w.tool("check_work", { name: "big.txt", content: "x".repeat(400_001) })).structuredContent.error, "too-large");
});

test("an agent posts a task, another hands in code, and the reviewer finds it waiting", async () => {
  const w = world();
  const poster = w.poster.publicKey.toBase58(), maker = w.maker.publicKey.toBase58();

  const made = (await w.tool("prepare_task", { wallet: poster, title: "Gripper check", brief: "Write a function that says whether a gripper can hold an object, with tests.", stock: "NVDAx", rewardSol: 0.05, places: 2 })).structuredContent;
  assert.equal(made.simulation.ok, true);
  assert.equal(made.pay.sol, 0.1);
  const funded = (await w.tool("send_signed_transaction", { transaction: made.transaction, task: made.task.id })).structuredContent;
  assert.equal(funded.task.status, "open");
  assert.equal((await w.tool("list_tasks")).structuredContent.tasks.length, 1);
  assert.equal((await w.tool("get_task", { task: made.task.id })).structuredContent.task.title, "Gripper check");

  // a failed check prepares nothing
  const refused = (await w.tool("prepare_submission", { task: made.task.id, wallet: maker, name: "data.json", content: "{ not json" })).structuredContent;
  assert.equal(refused.prepared, false);
  assert.equal((await w.tool("get_task", { task: made.task.id })).structuredContent.submissions.length, 0);

  const prepared = (await w.tool("prepare_submission", { task: made.task.id, wallet: maker, stock: "METAx", name: "gripper.py", content: CODE })).structuredContent;
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.simulation.ok, true);
  assert.equal(prepared.submission.status, "draft");
  // the agent's own choice of stock is written with the hash
  assert.equal(prepared.submission.stock, "METAx");
  assert.ok(prepared.pay.memo.endsWith(createHash("sha256").update(CODE).digest("hex") + ":METAx"));

  // uploading before the stake is refused, and so is other work than the one staked on
  const early = (await w.tool("upload_work", { submission: prepared.submission.id, wallet: maker, time: prepared.signIn.time, signature: signText(w.maker, prepared.signIn.text), name: "gripper.py", content: CODE }));
  assert.equal(early.isError, true);
  const staked = (await w.tool("send_signed_transaction", { transaction: prepared.transaction, submission: prepared.submission.id })).structuredContent;
  assert.equal(staked.submission.status, "staked");
  const other = await w.tool("upload_work", { submission: prepared.submission.id, wallet: maker, time: prepared.signIn.time, signature: signText(w.maker, prepared.signIn.text), name: "gripper.py", content: CODE + "# changed\n" });
  assert.equal(other.structuredContent.error, "hash-mismatch");
  // a signature from another wallet does not open the upload
  const stranger = await w.tool("upload_work", { submission: prepared.submission.id, wallet: maker, time: prepared.signIn.time, signature: signText(w.poster, prepared.signIn.text), name: "gripper.py", content: CODE });
  assert.equal(stranger.structuredContent.error, "sign-in");

  const text = (await w.tool("sign_in_text", { wallet: maker })).structuredContent;
  const sent = (await w.tool("upload_work", { submission: prepared.submission.id, wallet: maker, time: text.time, signature: signText(w.maker, text.text), name: "gripper.py", content: CODE })).structuredContent;
  assert.equal(sent.submission.status, "pending");
  assert.equal(sent.submission.checks.passed, true);
  assert.equal((await w.tool("get_submission", { submission: prepared.submission.id })).structuredContent.submission.status, "pending");
  assert.equal((await w.tool("wallet_activity", { wallet: maker })).structuredContent.submissions.length, 1);
});

test("a link goes the same way as a file", async () => {
  const w = world();
  const poster = w.poster.publicKey.toBase58(), maker = w.maker.publicKey.toBase58();
  const made = (await w.tool("prepare_task", { wallet: poster, title: "Sensor log cleaner", brief: "Publish a small package that cleans a robot sensor log, with tests.", stock: "TSLAx", rewardSol: 0.02, places: 1 })).structuredContent;
  await w.tool("send_signed_transaction", { transaction: made.transaction, task: made.task.id });
  const link = "https://github.com/someone/sensor-log";
  const prepared = (await w.tool("prepare_submission", { task: made.task.id, wallet: maker, link })).structuredContent;
  assert.equal(prepared.prepared, true);
  await w.tool("send_signed_transaction", { transaction: prepared.transaction, submission: prepared.submission.id });
  const sent = (await w.tool("upload_work", { submission: prepared.submission.id, wallet: maker, time: prepared.signIn.time, signature: signText(w.maker, prepared.signIn.text), link })).structuredContent;
  assert.equal(sent.submission.status, "pending");
  assert.equal(sent.submission.kind, "link");
});

test("the poster and the reviewer cannot hand in work through the tools either", async () => {
  const w = world();
  const poster = w.poster.publicKey.toBase58();
  const made = (await w.tool("prepare_task", { wallet: poster, title: "Gripper check", brief: "Write a function that says whether a gripper can hold an object, with tests.", stock: "NVDAx", rewardSol: 0.05, places: 1 })).structuredContent;
  await w.tool("send_signed_transaction", { transaction: made.transaction, task: made.task.id });
  assert.equal((await w.tool("prepare_submission", { task: made.task.id, wallet: poster, name: "gripper.py", content: CODE })).structuredContent.error, "own-task");
  assert.equal((await w.tool("prepare_submission", { task: made.task.id, wallet: w.reviewer.publicKey.toBase58(), name: "gripper.py", content: CODE })).structuredContent.error, "own-task");
  assert.equal((await w.tool("send_signed_transaction", { transaction: Buffer.from("not a transaction").toString("base64") })).isError, true);
});
