import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { diskStore } from "../lib/store.mjs";
import { market } from "../lib/market.mjs";
import { app } from "../lib/app.mjs";
import { withMcp } from "../lib/mcp.mjs";
import { offlineChain, offlineRaydium } from "./fakes.mjs";
import { agent, walletFrom, newWalletBytes, b58 } from "../agent/robodata-agent.mjs";
import { memo, escrowOf, stakeOf } from "../lib/solana.mjs";
import { reviewer, judge, requirements, keyFrom, vet } from "../scripts/reviewer.mjs";

const BRIEF = "Write one Python file, gripper.py, with a function can_grasp(width_mm, weight_g) that returns True when a gripper that opens up to 85 mm and lifts up to 500 g can hold the object, and False otherwise. Add five test cases at the bottom of the file that print their result. No external library. Hand in the .py file.";
const GOOD = `def can_grasp(width_mm, weight_g):
    return 0 < width_mm <= 85 and 0 < weight_g <= 500

print(can_grasp(40, 200))
print(can_grasp(85, 500))
print(can_grasp(86, 100))
print(can_grasp(10, 501))
print(can_grasp(0, 10))
`;
const task = { brief: BRIEF }, code = (name, text) => [{ name, kind: "code" }, Buffer.from(text)];

test("the rules are read from the task's own instructions", () => {
  assert.deepEqual(requirements(BRIEF), { python: true, functions: ["can_grasp"], tests: 5, standardOnly: true, numbers: ["85", "500"] });
  assert.deepEqual(requirements("Write a Python script that cleans a robot sensor log").functions, []);
  assert.equal(requirements("Write score(attempt) with 12 unit tests.").tests, 12);
});

test("work that holds what the task names is paid, work that misses it is handed back", () => {
  assert.equal(judge(task, ...code("gripper.py", GOOD)).verdict, "pay");
  const verdict = (text, name = "gripper.py") => judge(task, ...code(name, text));
  assert.match(verdict(GOOD.replaceAll("can_grasp", "holds")).reasons.join(), /can_grasp is not defined/);
  assert.match(verdict(GOOD.split("\n").slice(0, 5).join("\n") + "\n").reasons.join(), /asks for 5 tests and the work calls its function 2 time/);
  assert.match(verdict("import numpy as np\n" + GOOD).reasons.join(), /imports numpy/);
  assert.equal(verdict("import math\nfrom typing import List\n" + GOOD).verdict, "pay");
  assert.match(verdict(GOOD.replace("def can_grasp", "function can_grasp"), "gripper.js").reasons.join(), /Python file/);
  for (const bad of ["# can_grasp(1, 2)\n", "def can_grasp(a, b): return True\n"]) assert.equal(verdict(bad).verdict, "return");
});

test("what a rule cannot judge is left for a person", () => {
  assert.equal(judge(task, { name: "link.txt", kind: "link" }, Buffer.from("https://github.com/a/b\n")).verdict, "leave");
  assert.equal(judge(task, { name: "work.zip", kind: "archive" }, Buffer.alloc(300)).verdict, "leave");
  assert.equal(judge({ brief: "Write a Python script that cleans a robot sensor log" }, ...code("clean.py", GOOD)).verdict, "leave");
  // the right shape, but the limits of the task appear nowhere
  const blind = judge(task, ...code("gripper.py", GOOD.replace("<= 85", "<= 90").replace("can_grasp(85, 500)", "can_grasp(80, 500)")));
  assert.equal(blind.verdict, "leave");
  assert.match(blind.reasons[0], /names 85/);
});

test("a key is read the way wallets export it, and nothing else passes for one", () => {
  const pair = Keypair.generate();
  assert.equal(keyFrom(b58(pair.secretKey)).publicKey.toBase58(), pair.publicKey.toBase58());
  assert.equal(keyFrom(JSON.stringify([...pair.secretKey])).publicKey.toBase58(), pair.publicKey.toBase58());
  assert.throws(() => keyFrom(pair.publicKey.toBase58() + "0"), /character no key has/);
  assert.throws(() => keyFrom(b58(Buffer.alloc(20, 3))), /not a wallet key/);
});

// The whole market in memory, reached over fetch as the reviewer's program reaches the real one.
function world({ places = 1, tamper = null } = {}) {
  const pair = Keypair.generate(), poster = Keypair.generate();
  const sol = offlineChain(), ray = offlineRaydium();
  const mk = market({ store: diskStore(mkdtempSync(join(tmpdir(), "market-review-"))), sol, ray, reviewer: pair.publicKey.toBase58(), publicBase: "https://example.test/api" });
  const handle = withMcp(app({ mk, sol, ray, site: "https://example.test" }), { site: "https://example.test", lookup: async () => ({ found: true, private: false, empty: false, branch: "main" }) });
  const sent = [];
  let n = 0;
  const fetch = async (address, { method = "GET", headers = {}, body } = {}) => {
    const url = new URL(address), route = url.pathname === "/mcp" ? "/mcp" : url.pathname.replace(/^\/api/, "");
    const bytes = body === undefined ? Buffer.alloc(0) : Buffer.from(body);
    if (route === "/v1/send") sent.push(JSON.parse(bytes.toString()).transaction);
    const res = await handle({ method, path: route, query: url.searchParams, headers, body: bytes, ip: "r-" + (n++ % 60) });
    let out = res.body;
    if (tamper && res.status < 400) out = await tamper(route, out, { call, sol }) ?? out;
    const raw = Buffer.isBuffer(out) ? out : Buffer.from(String(out));
    return { status: res.status, text: async () => raw.toString(), json: async () => JSON.parse(raw.toString()), arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length) };
  };
  async function call(method, route, json) { const url = new URL("http://x" + route), r = await handle({ method, path: url.pathname, query: url.searchParams, headers: {}, body: json ? Buffer.from(JSON.stringify(json)) : Buffer.alloc(0), ip: "c-" + (n++ % 60) }); return JSON.parse(r.body); }
  const openTask = async (brief = BRIEF, rewardSol = 0.05) => {
    const made = await call("POST", "/v1/tasks", { poster: poster.publicKey.toBase58(), title: "Gripper check", brief, rewardSol, places });
    const { signature } = await call("POST", "/v1/send", { transaction: made.transaction });
    return (await call("POST", `/v1/tasks/${made.task.id}/sync`, { signature })).task;
  };
  const hand = async (taskId, name, text) => (await agent({ site: "https://example.test", wallet: walletFrom(newWalletBytes()), fetch, wait: async () => {} }).submit(taskId, { name, bytes: Buffer.from(text) })).submission;
  const lines = [];
  const make = (more = {}) => reviewer({ site: "https://example.test", pair, fetch, say: (l) => lines.push(l), ...more });
  return { pair, sol, call, fetch, openTask, hand, sent, lines, make };
}

test("one place, two waiting: the first good one is paid, the other gets its stake back", async () => {
  const w = world(), t = await w.openTask();
  const first = await w.hand(t.id, "gripper.py", GOOD), second = await w.hand(t.id, "solution.py", GOOD + "# mine\n");
  const before = w.sent.length, done = await w.make().pass();
  assert.deepEqual(done.map((d) => [d.submission, d.verdict, d.status]), [[first.id, "pay", "paid"], [second.id, "return", "returned"]]);
  assert.match(done[0].paid, /NVDAx$/);
  assert.match(done[1].reasons[0], /every paid place/);
  assert.equal(w.sent.length, before + 2);
  for (const raw of w.sent.slice(before)) {
    const tx = VersionedTransaction.deserialize(Buffer.from(raw, "base64"));
    assert.equal(tx.message.staticAccountKeys[0].toBase58(), w.pair.publicKey.toBase58());
    assert.ok(tx.signatures[0].some((b) => b !== 0));
  }
  const closed = (await w.call("GET", `/v1/tasks/${t.id}`)).task;
  assert.equal(closed.status, "closed");
  assert.equal(closed.places.waiting, 0);
  assert.equal(await w.sol.balance(first.stake.account), 0);
  assert.equal(await w.sol.balance(second.stake.account), 0);
  assert.equal((await w.call("GET", "/v1/review")).submissions.length, 0);
  assert.equal((await w.make().pass()).length, 0);
  assert.match((await w.call("GET", `/v1/submissions/${second.id}`)).submission.decided.note, /automatic review/);
});

test("work that misses the task is handed back with the reason, and a doubt is left alone", async () => {
  const w = world({ places: 3 }), t = await w.openTask();
  const short = await w.hand(t.id, "gripper.py", GOOD.split("\n").slice(0, 5).join("\n") + "\n");
  const unsure = await w.hand(t.id, "gripper.py", GOOD.replace("<= 85", "<= 90").replace("can_grasp(85, 500)", "can_grasp(80, 500)"));
  const done = await w.make().pass();
  assert.deepEqual(done.map((d) => [d.submission, d.verdict]), [[short.id, "return"], [unsure.id, "leave"]]);
  assert.match((await w.call("GET", `/v1/submissions/${short.id}`)).submission.decided.note, /asks for 5 tests/);
  assert.equal((await w.call("GET", `/v1/submissions/${unsure.id}`)).submission.status, "pending");
  assert.equal(await w.sol.balance(unsure.stake.account), unsure.stake.lamports);
});

test("a dry pass decides and signs nothing", async () => {
  const w = world(), t = await w.openTask();
  await w.hand(t.id, "gripper.py", GOOD);
  const before = w.sent.length, done = await w.make({ dry: true }).pass();
  assert.equal(done[0].verdict, "pay");
  assert.equal(w.sent.length, before);
  assert.equal((await w.call("GET", "/v1/review")).submissions[0].status, "pending");
});

test("it stops at the amount it may pay in a day", async () => {
  const w = world({ places: 3 }), t = await w.openTask();
  for (const tail of ["", "# b\n", "# c\n"]) await w.hand(t.id, "gripper.py", GOOD + tail);
  const done = await w.make({ maxPerDay: 0.1 }).pass();
  assert.deepEqual(done.map((d) => d.verdict), ["pay", "pay", "leave"]);
  assert.match(done[2].reasons[0], /already paid 0.1 SOL/);
});

test("another wallet's key does nothing", async () => {
  const w = world(), t = await w.openTask();
  await w.hand(t.id, "gripper.py", GOOD);
  const before = w.sent.length;
  await assert.rejects(reviewer({ site: "https://example.test", pair: Keypair.generate(), fetch: w.fetch, say: () => {} }).pass(), /the market's reviewer is .+ Nothing was done/);
  assert.equal(w.sent.length, before);
  assert.equal((await w.call("GET", "/v1/review")).submissions[0].status, "pending");
});

// A transaction signed by nobody, as a market that has gone wrong could hand to the reviewer.
function forged(payer, instructions) {
  return Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: new PublicKey(Buffer.alloc(32, 7)).toBase58(), instructions }).compileToV0Message()).serialize()).toString("base64");
}
const seeded = (base, from, seed, to, lamports) => SystemProgram.transfer({ fromPubkey: from, basePubkey: base, toPubkey: to, lamports, seed, programId: SystemProgram.programId });

test("it reads a transaction before signing: only the reward of this task and the stake of this submission may move", () => {
  const me = Keypair.generate().publicKey, who = Keypair.generate().publicKey, thief = Keypair.generate().publicKey;
  const ask = { me: me.toBase58(), submissionId: "abcd1234-a1b2c3", taskId: "abcd1234", contributor: who.toBase58(), reward: 50_000_000, stake: 2_500_000 };
  const escrow = escrowOf(ask.me, ask.taskId), stakeAt = stakeOf(ask.me, ask.submissionId), other = escrowOf(ask.me, "zzzz9999");
  const reward = seeded(me, escrow, "task:abcd1234", me, ask.reward), stake = seeded(me, stakeAt, "submission:abcd1234-a1b2c3", who, ask.stake);
  const paid = memo("robodata:paid:abcd1234-a1b2c3"), back = memo("robodata:returned:abcd1234-a1b2c3");
  const wrap = SystemProgram.transfer({ fromPubkey: me, toPubkey: Keypair.generate().publicKey, lamports: 49_000_000 });
  assert.ok(vet(forged(me, [reward, wrap, stake, paid]), { ...ask, kind: "pay" }));
  assert.ok(vet(forged(me, [stake, back]), { ...ask, kind: "return" }));
  const refused = (kind, instructions, words, payer = me) => assert.throws(() => vet(forged(payer, instructions), { ...ask, kind }), words);
  refused("pay", [reward, stake, paid, seeded(me, other, "task:zzzz9999", thief, 30_000_000)], /an account this decision does not concern/);
  refused("pay", [seeded(me, escrow, "task:abcd1234", thief, ask.reward), stake, paid], /does not concern/);
  refused("pay", [seeded(me, escrow, "task:abcd1234", me, ask.reward * 2), stake, paid], /does not concern/);
  refused("pay", [reward, seeded(me, stakeAt, "submission:abcd1234-a1b2c3", thief, ask.stake), paid], /does not concern/);
  refused("pay", [reward, paid], /does not move what this decision moves/);
  refused("pay", [reward, stake], /memo of this decision/);
  refused("pay", [reward, stake, memo("robodata:paid:abcd1234-ffffff")], /memo of another decision/);
  refused("pay", [reward, stake, paid, memo("robodata:refund:zzzz9999")], /memo of another decision/);
  refused("pay", [reward, stake, paid, new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [{ pubkey: me, isSigner: true, isWritable: true }], data: Buffer.from([1]) })], /a program this decision has no use for/);
  refused("pay", [reward, stake, paid, SystemProgram.assign({ accountPubkey: me, programId: thief })], /System instruction/);
  refused("pay", [reward, stake, paid], /another signature/, thief);
  refused("return", [reward, stake, back], /does not concern/);
  refused("return", [stake, back, wrap], /System instruction/);
  refused("return", [stake, paid], /memo of another decision/);
  assert.throws(() => vet("not a transaction", { ...ask, kind: "pay" }), /not a Solana transaction/);
});

test("a market that hands over another transaction gets no signature", async () => {
  // the answer to a payout is swapped for a transaction that also empties the account of a second task
  let steal = null;
  const w = world({ places: 2, tamper: async (route, body) => (steal && /\/review\/submissions\/.+\/pay$/.test(route) ? JSON.stringify({ ...JSON.parse(body), transaction: steal(JSON.parse(body).transaction) }) : undefined) });
  const t = await w.openTask(), rich = await w.openTask();
  const s = await w.hand(t.id, "gripper.py", GOOD), before = w.sent.length;
  steal = (honest) => {
    const m = TransactionMessage.decompile(VersionedTransaction.deserialize(Buffer.from(honest, "base64")).message);
    return forged(w.pair.publicKey, [...m.instructions, seeded(w.pair.publicKey, new PublicKey(rich.escrow), "task:" + rich.id, Keypair.generate().publicKey, rich.reward.lamports)]);
  };
  const done = await w.make().pass();
  assert.match(done[0].error, /refused to sign: it takes money out of an account this decision does not concern/);
  assert.equal(w.sent.length, before);
  assert.equal((await w.call("GET", `/v1/submissions/${s.id}`)).submission.status, "pending");
  assert.equal(await w.sol.balance(rich.escrow), rich.reward.lamports * 2);
});

test("it asks Solana what a transaction would do, and signs only if the money goes where it should", async () => {
  const w = world({ places: 3 }), t = await w.openTask();
  const s = await w.hand(t.id, "gripper.py", GOOD);
  const fair = [{ lost: 12_000, gained: 0n }, { lost: 50_000_000, gained: 0n }, { lost: s.stake.lamports, gained: 0n }, { lost: 0, gained: 2_000_000n }];
  const onchain = (rows, receipt = { ok: true, signers: [s.contributor], memos: [`robodata:submission:${s.id}:${s.sha256}:NVDAx`] }) => ({ receipt: async () => receipt, expect: async () => ({ account: Keypair.generate().publicKey.toBase58(), units: 2_040_000n }), watch: async () => rows });
  const refusals = [
    [[{ ...fair[0], lost: 40_000_000 }, fair[1], fair[2], fair[3]], /reviewer wallet would lose 0.04 SOL/],
    [[fair[0], { ...fair[1], lost: 100_000_000 }, fair[2], fair[3]], /exactly the reward and the stake/],
    [[fair[0], fair[1], fair[2], { lost: 0, gained: 900_000n }], /would receive 900000 units of NVDAx where Raydium quotes 2040000/],
  ];
  for (const [rows, words] of refusals) {
    const before = w.sent.length, out = await w.make({ onchain: onchain(rows) }).pass();
    assert.match(out[0].error, words);
    assert.equal(w.sent.length, before);
  }
  // a stake that Solana does not show as signed by the author for this file is not judged at all
  for (const receipt of [null, { ok: true, signers: [Keypair.generate().publicKey.toBase58()], memos: [`robodata:submission:${s.id}:${s.sha256}:NVDAx`] }, { ok: true, signers: [s.contributor], memos: [`robodata:submission:${s.id}:${"0".repeat(64)}`] }]) {
    const out = await w.make({ onchain: onchain(fair, receipt) }).pass();
    assert.deepEqual([out[0].verdict, out[0].reasons[0]], ["leave", "its stake on Solana is not signed by its author for this file"]);
  }
  const out = await w.make({ onchain: onchain(fair) }).pass();
  assert.deepEqual([out[0].verdict, out[0].status], ["pay", "paid"]);
});
