import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { diskStore } from "../lib/store.mjs";
import { market } from "../lib/market.mjs";
import { app } from "../lib/app.mjs";
import { withMcp } from "../lib/mcp.mjs";
import { memo } from "../lib/solana.mjs";
import { offlineChain, offlineRaydium } from "./fakes.mjs";
import { agent, walletFrom, newWalletBytes, vetStake, signTransaction, readTransaction, b58, MAX_STAKE } from "../agent/robodata-agent.mjs";

const CODE = "def score(attempt):\n    return 1.0 if attempt.get('held') else 0.0\n\nassert score({'held': True}) == 1.0\n";
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const signedBy = (bytes, message, signature) => verify(null, message, createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(bytes)]), format: "der", type: "spki" }), signature);

// The whole market in memory, reached the way the agent reaches the real one: over fetch.
function world() {
  const reviewer = Keypair.generate(), poster = Keypair.generate();
  const sol = offlineChain(), ray = offlineRaydium();
  const mk = market({ store: diskStore(mkdtempSync(join(tmpdir(), "market-agent-"))), sol, ray, reviewer: reviewer.publicKey.toBase58(), publicBase: "https://example.test/api" });
  const lookup = async () => ({ found: true, private: false, empty: false, branch: "main", language: "Python", pushed: "2026-01-01T00:00:00Z" });
  const handle = withMcp(app({ mk, sol, ray, site: "https://example.test" }), { site: "https://example.test", lookup });
  const sent = [];
  let n = 0;
  const fetch = async (address, { method = "GET", headers = {}, body } = {}) => {
    const url = new URL(address);
    const route = url.pathname === "/mcp" ? "/mcp" : url.pathname.replace(/^\/api/, "");
    const bytes = body === undefined ? Buffer.alloc(0) : Buffer.from(body);
    if (route === "/v1/send") sent.push(JSON.parse(bytes.toString()).transaction);
    const res = await handle({ method, path: route, query: url.searchParams, headers, body: bytes, ip: "agent-" + (n++ % 40) });
    return { status: res.status, text: async () => String(res.body), json: async () => JSON.parse(res.body) };
  };
  const call = async (method, route, json) => { const r = await fetch("https://example.test/api" + route, { method, body: json ? JSON.stringify(json) : undefined }); return r.json(); };
  const openTask = async () => {
    const made = await call("POST", "/v1/tasks", { poster: poster.publicKey.toBase58(), title: "Score a grasp attempt", brief: "Write score(attempt) that returns a number from 0 to 1 for one grasp attempt, with tests.", rewardSol: 0.05, places: 2 });
    const { signature } = await call("POST", "/v1/send", { transaction: made.transaction });
    return (await call("POST", `/v1/tasks/${made.task.id}/sync`, { signature })).task;
  };
  const wallet = walletFrom(newWalletBytes());
  return { fetch, call, openTask, sent, wallet, reviewer, me: agent({ site: "https://example.test", wallet, fetch, wait: async () => {} }) };
}

test("the agent's wallet is an ordinary Solana wallet", () => {
  const bytes = newWalletBytes(), wallet = walletFrom(bytes);
  assert.equal(wallet.address, Keypair.fromSecretKey(bytes).publicKey.toBase58());
  assert.equal(b58(Buffer.alloc(32)), "11111111111111111111111111111111");
  assert.ok(signedBy(wallet.publicKey, Buffer.from("hello"), wallet.sign("hello")));
  const broken = Buffer.from(bytes); broken[40] ^= 1;
  assert.throws(() => walletFrom(broken), /damaged/);
  assert.throws(() => walletFrom(bytes.subarray(0, 32)), /64 numbers/);
});

test("an agent takes a task from start to finish: checked, staked with its own signature, uploaded", async () => {
  const w = world(), task = await w.openTask();
  assert.equal((await w.me.tasks())[0].id, task.id);
  const out = await w.me.submit(task.id, { name: "score.py", bytes: Buffer.from(CODE) }, { stock: "METAx", name: "claude code" });
  assert.equal(out.submission.status, "pending");
  assert.equal(out.submission.stock, "METAx");
  assert.equal(out.submission.agent, "claude code");
  assert.equal(out.submission.sha256, createHash("sha256").update(CODE).digest("hex"));
  assert.equal(out.submission.checks.passed, true);
  // what left the agent is a transaction signed by its wallet, and by nothing else
  const tx = VersionedTransaction.deserialize(Buffer.from(w.sent.at(-1), "base64"));
  assert.equal(tx.signatures.length, 1);
  assert.ok(signedBy(w.wallet.publicKey, Buffer.from(tx.message.serialize()), Buffer.from(tx.signatures[0])));
  assert.equal(tx.message.staticAccountKeys[0].toBase58(), w.wallet.address);
  // the market shows the work as an agent's, with the stock it chose
  const queue = await w.call("GET", "/v1/review");
  assert.equal(queue.submissions[0].agent, "claude code");
  assert.equal(queue.submissions[0].stock, "METAx");
  assert.equal((await w.call("GET", "/v1/health")).totals.submissions.byAgents, 1);
  const mine = await w.me.status();
  assert.equal(mine.submissions[0].id, out.submission.id);
});

test("a link to a repository goes the same way", async () => {
  const w = world(), task = await w.openTask();
  const out = await w.me.submit(task.id, { link: "https://github.com/someone/grasp-score" });
  assert.equal(out.submission.status, "pending");
  assert.equal(out.submission.kind, "link");
  assert.equal(out.submission.agent, "agent");
  assert.equal(out.submission.stock, "NVDAx");
});

test("work that fails a check is never staked on", async () => {
  const w = world(), task = await w.openTask();
  await assert.rejects(w.me.submit(task.id, { name: "data.json", bytes: Buffer.from("{ not json") }), /check failed/);
  assert.equal(w.sent.length, 1);   // only the task's own funding was ever sent
  assert.equal((await w.me.task(task.id)).submissions.length, 0);
});

test("the agent signs the stake it was told about, and refuses anything else", async () => {
  const wallet = walletFrom(newWalletBytes()), me = new PublicKey(wallet.address), account = Keypair.generate().publicKey, thief = Keypair.generate().publicKey;
  const sha256 = "ab".repeat(32), submission = "abcd1234-a1b2c3", text = `robodata:submission:${submission}:${sha256}:TSLAx`;
  const pay = { lamports: 2_500_000, to: account.toBase58(), memo: text };
  const pack = (instructions, payer = me) => Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: new PublicKey(Buffer.alloc(32, 7)).toBase58(), instructions }).compileToV0Message()).serialize()).toString("base64");
  const stake = (lamports = pay.lamports, to = account) => SystemProgram.transfer({ fromPubkey: me, toPubkey: to, lamports });
  const vet = (tx, over = {}) => vetStake(tx, { wallet, pay: { ...pay, ...over }, sha256, submission });

  const good = pack([stake(), memo(text)]);
  const signed = signTransaction(vet(good), wallet), back = VersionedTransaction.deserialize(Buffer.from(signed, "base64"));
  assert.ok(signedBy(wallet.publicKey, Buffer.from(back.message.serialize()), Buffer.from(back.signatures[0])));
  assert.equal(readTransaction(good).instructions.length, 2);

  assert.throws(() => vet(pack([stake(9_000_000), memo(text)])), /not the stake that was announced/);
  assert.throws(() => vet(pack([stake(pay.lamports, thief), memo(text)])), /does not go to the submission's account/);
  assert.throws(() => vet(pack([stake(), stake(1, thief), memo(text)])), /does not go to/);
  assert.throws(() => vet(pack([stake(), stake(), memo(text)])), /exactly one transfer/);
  assert.throws(() => vet(pack([stake(), memo("robodata:submission:other")])), /another memo/);
  assert.throws(() => vet(pack([stake()])), /exactly one transfer and one memo/);
  assert.throws(() => vet(pack([stake(), memo(text), new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [{ pubkey: me, isSigner: true, isWritable: true }], data: Buffer.from([1]) })])), /program other than/);
  assert.throws(() => vet(pack([SystemProgram.assign({ accountPubkey: me, programId: thief }), memo(text)])), /other than a plain transfer/);
  assert.throws(() => vet(pack([SystemProgram.transfer({ fromPubkey: thief, toPubkey: account, lamports: pay.lamports }), memo(text)], thief)), /not the one paying/);
  assert.throws(() => vet(good, { lamports: MAX_STAKE + 1 }), /stake asked is not between/);
  assert.throws(() => vet(good, { memo: `robodata:submission:${submission}:${"cd".repeat(32)}` }), /does not name this submission/);
  assert.throws(() => vet("AAAA"), /Refused to sign/);
});
