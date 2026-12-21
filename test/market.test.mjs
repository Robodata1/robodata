import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction, PublicKey } from "@solana/web3.js";
import { diskStore } from "../lib/store.mjs";
import { market } from "../lib/market.mjs";
import { app } from "../lib/app.mjs";
import { textToSign } from "../lib/proof.mjs";
import { RULES, TAG, stakeFor } from "../lib/config.mjs";
import { escrowOf, stakeOf, withSeed, memo } from "../lib/solana.mjs";
import { offlineChain, offlineRaydium } from "./fakes.mjs";

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
function signIn(pair, time = new Date().toISOString()) {
  const address = pair.publicKey.toBase58();
  const secret = createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(pair.secretKey.slice(0, 32))]), format: "der", type: "pkcs8" });
  return { "x-wallet": address, "x-time": time, "x-signature": sign(null, Buffer.from(textToSign(address, time)), secret).toString("base64") };
}

function world() {
  const reviewer = Keypair.generate(), poster = Keypair.generate(), maker = Keypair.generate();
  const sol = offlineChain(), ray = offlineRaydium();
  const store = diskStore(mkdtempSync(join(tmpdir(), "market-")));
  const mk = market({ store, sol, ray, reviewer: reviewer.publicKey.toBase58(), publicBase: "https://example.test/api", lookup: async (r) => (r.repo === "missing" ? { found: false } : { found: true, private: false, empty: false, branch: "main", pushed: "2026-12-01T10:00:00Z", language: "Python", fork: false }) });
  const handle = app({ mk, sol, ray, site: "https://example.test" });
  let caller = 0;
  const call = async (method, path, { json, bytes, headers = {}, ip = "10.0.0." + (caller++ % 200) } = {}) => {
    const url = new URL("http://x" + path);
    const res = await handle({ method, path: url.pathname, query: url.searchParams, headers, body: bytes || (json ? Buffer.from(JSON.stringify(json)) : Buffer.alloc(0)), ip });
    const type = res.headers["content-type"] || "";
    return { status: res.status, body: type.includes("json") ? JSON.parse(res.body) : res.body, headers: res.headers };
  };
  const send = async (transaction) => (await call("POST", "/v1/send", { json: { transaction } })).body.signature;
  const openTask = async (over = {}) => {
    const made = await call("POST", "/v1/tasks", { json: { poster: poster.publicKey.toBase58(), title: "Gripper check", brief: "Write a function that says whether a gripper can hold an object, with five tests.", stock: "NVDAx", rewardSol: 0.05, places: 2, ...over } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const signature = await send(made.body.transaction);
    const synced = await call("POST", `/v1/tasks/${made.body.task.id}/sync`, { json: { signature } });
    assert.equal(synced.body.task.status, "open");
    return synced.body.task;
  };
  const submissionFile = (size = RULES.partBytes + 70_000) => { const bytes = randomBytes(size); return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") }; };
  const stakeSubmission = async (task, who, file, extra = {}) => {
    const made = await call("POST", `/v1/tasks/${task.id}/submissions`, { json: { contributor: who.publicKey.toBase58(), sha256: file.sha256, bytes: file.bytes.length, name: "demo.zip", ...extra } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const signature = await send(made.body.transaction);
    const synced = await call("POST", `/v1/submissions/${made.body.submission.id}/sync`, { json: { signature } });
    assert.equal(synced.body.submission.status, "staked");
    return synced.body.submission;
  };
  const upload = async (submission, who, file) => {
    for (let n = 0; n < submission.parts.total; n++) {
      const r = await call("PUT", `/v1/submissions/${submission.id}/parts/${n}`, { bytes: file.bytes.subarray(n * RULES.partBytes, (n + 1) * RULES.partBytes), headers: signIn(who) });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    return call("POST", `/v1/submissions/${submission.id}/seal`, { headers: signIn(who) });
  };
  const decide = async (submission, kind, json) => {
    const built = await call("POST", `/v1/review/submissions/${submission.id}/${kind}`, { headers: signIn(reviewer), json });
    assert.equal(built.status, 200, JSON.stringify(built.body));
    const signature = await send(built.body.transaction);
    return { built: built.body, after: (await call("POST", `/v1/submissions/${submission.id}/sync`, { json: { signature } })).body };
  };
  return { reviewer, poster, maker, sol, mk, call, send, openTask, submissionFile, stakeSubmission, upload, decide };
}

test("task and submission accounts follow the System Program seed rule", async () => {
  const base = Keypair.generate().publicKey;
  assert.equal(escrowOf(base.toBase58(), "abcd1234").toBase58(), (await PublicKey.createWithSeed(base, "task:abcd1234", SystemProgram.programId)).toBase58());
  assert.equal(stakeOf(base.toBase58(), "abcd1234-a1b2c3").toBase58(), (await PublicKey.createWithSeed(base, "submission:abcd1234-a1b2c3", SystemProgram.programId)).toBase58());
  assert.equal(withSeed(base.toBase58(), "x").toBase58(), (await PublicKey.createWithSeed(base, "x", SystemProgram.programId)).toBase58());
});

test("the stake rule", () => {
  assert.equal(stakeFor(10_000_000), 2_000_000);
  assert.equal(stakeFor(100_000_000), 5_000_000);
  assert.equal(stakeFor(5_000_000_000), 50_000_000);
});

test("a task opens only when its account holds the whole reward", async () => {
  const w = world();
  const made = await w.call("POST", "/v1/tasks", { json: { poster: w.poster.publicKey.toBase58(), title: "Pour water", brief: "Pour a glass of water from a jug, one hand, camera at chest height.", seconds: 20, stock: "TSLAx", rewardSol: 0.04, places: 3 } });
  assert.equal(made.status, 201);
  const id = made.body.task.id;
  assert.equal(made.body.pay.lamports, 120_000_000);
  assert.equal(made.body.task.escrow, escrowOf(w.reviewer.publicKey.toBase58(), id).toBase58());
  assert.equal((await w.call("POST", `/v1/tasks/${id}/sync`, { json: {} })).body.task.status, "draft");
  assert.equal((await w.call("GET", "/v1/tasks")).body.tasks.length, 0);
  const signature = await w.send(made.body.transaction);
  const open = (await w.call("POST", `/v1/tasks/${id}/sync`, { json: {} })).body.task;
  assert.equal(open.status, "open");
  assert.equal(open.funded.signature, signature);
  assert.equal(open.funded.by, w.poster.publicKey.toBase58());
  assert.equal(open.locked.lamports, 120_000_000);
  const listed = (await w.call("GET", "/v1/tasks")).body.tasks;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].buys.symbol, "TSLAx");
  assert.equal((await w.call("POST", `/v1/tasks/${id}/fund`)).status, 409);
});

test("a submission is staked, uploaded, checked against its hash, paid in stock, and the stake comes back", async () => {
  const w = world(), task = await w.openTask(), file = w.submissionFile();
  const submission = await w.stakeSubmission(task, w.maker, file);
  assert.equal(submission.parts.total, 2);
  assert.equal(await w.sol.balance(submission.stake.account), task.stake.lamports);
  const sealed = await w.upload(submission, w.maker, file);
  assert.equal(sealed.body.submission.status, "pending");
  const queue = (await w.call("GET", "/v1/review")).body;
  assert.equal(queue.submissions.length, 1);
  assert.equal(queue.reviewer, w.reviewer.publicKey.toBase58());
  const { built, after } = await w.decide(submission, "pay");
  assert.equal(built.quote.symbol, "NVDAx");
  assert.ok(built.quote.atLeast > 0);
  assert.equal(after.submission.status, "paid");
  assert.equal(after.submission.decided.symbol, "NVDAx");
  assert.ok(after.submission.decided.amount > 0);
  assert.equal(await w.sol.balance(submission.stake.account), 0);
  assert.equal(await w.sol.balance(task.escrow), task.reward.lamports);
  const now = (await w.call("GET", `/v1/tasks/${task.id}`)).body;
  assert.deepEqual(now.task.places, { total: 2, paid: 1, waiting: 0, left: 1 });
  assert.equal(now.task.status, "open");
  const mine = (await w.call("GET", `/v1/wallets/${w.maker.publicKey.toBase58()}`)).body;
  assert.equal(mine.earned.length, 1);
  assert.equal(mine.submissions[0].taskTitle, "Gripper check");
});

test("the uploaded file must be the one that was staked on", async () => {
  const w = world(), task = await w.openTask(), file = w.submissionFile(), other = { bytes: randomBytes(file.bytes.length), sha256: file.sha256 };
  const submission = await w.stakeSubmission(task, w.maker, file);
  const wrong = await w.upload(submission, w.maker, other);
  assert.equal(wrong.status, 422);
  assert.equal(wrong.body.error, "hash-mismatch");
  assert.equal((await w.call("GET", `/v1/submissions/${submission.id}`)).body.submission.parts.received, 0);
  assert.equal((await w.upload(submission, w.maker, file)).body.submission.status, "pending");
});

test("upload rules: stake first, right wallet, exact part sizes, sign-in checked", async () => {
  const w = world(), task = await w.openTask(), file = w.submissionFile(), stranger = Keypair.generate();
  const draft = await w.call("POST", `/v1/tasks/${task.id}/submissions`, { json: { contributor: w.maker.publicKey.toBase58(), sha256: file.sha256, bytes: file.bytes.length, name: "demo.zip" } });
  const id = draft.body.submission.id, part0 = file.bytes.subarray(0, RULES.partBytes);
  assert.equal((await w.call("PUT", `/v1/submissions/${id}/parts/0`, { bytes: part0, headers: signIn(w.maker) })).body.error, "stake-first");
  await w.send(draft.body.transaction);
  await w.call("POST", `/v1/submissions/${id}/sync`, { json: {} });
  assert.equal((await w.call("PUT", `/v1/submissions/${id}/parts/0`, { bytes: part0 })).status, 401);
  assert.equal((await w.call("PUT", `/v1/submissions/${id}/parts/0`, { bytes: part0, headers: signIn(stranger) })).status, 403);
  assert.equal((await w.call("PUT", `/v1/submissions/${id}/parts/0`, { bytes: part0.subarray(0, 100), headers: signIn(w.maker) })).body.error, "bad-part");
  assert.equal((await w.call("PUT", `/v1/submissions/${id}/parts/5`, { bytes: part0, headers: signIn(w.maker) })).status, 400);
  const old = signIn(w.maker, new Date(Date.now() - 13 * 3_600_000).toISOString());
  assert.equal((await w.call("PUT", `/v1/submissions/${id}/parts/0`, { bytes: part0, headers: old })).body.error, "sign-in-old");
  const forged = { ...signIn(stranger), "x-wallet": w.maker.publicKey.toBase58() };
  assert.equal((await w.call("PUT", `/v1/submissions/${id}/parts/0`, { bytes: part0, headers: forged })).status, 401);
  assert.equal((await w.call("POST", `/v1/submissions/${id}/seal`, { headers: signIn(w.maker) })).body.error, "missing-part");
});

test("who may watch a submission", async () => {
  const w = world(), task = await w.openTask(), file = w.submissionFile(), stranger = Keypair.generate();
  const submission = await w.stakeSubmission(task, w.maker, file);
  await w.upload(submission, w.maker, file);
  const get = (who) => w.call("GET", `/v1/submissions/${submission.id}/parts/1`, { headers: signIn(who) });
  assert.equal((await get(stranger)).status, 403);
  assert.equal((await get(w.poster)).status, 403);
  const seen = await get(w.reviewer);
  assert.equal(seen.status, 200);
  assert.ok(Buffer.from(seen.body).equals(file.bytes.subarray(RULES.partBytes)));
  assert.equal((await get(w.maker)).status, 200);
  await w.decide(submission, "pay");
  assert.equal((await get(w.poster)).status, 200);
});

test("a rejected submission sends its stake to the poster; a returned submission gives it back", async () => {
  const w = world(), task = await w.openTask({ places: 3 }), second = Keypair.generate();
  const a = w.submissionFile(), b = w.submissionFile();
  const submissionA = await w.stakeSubmission(task, w.maker, a);
  await w.upload(submissionA, w.maker, a);
  const rejected = await w.decide(submissionA, "reject", { note: "Hands leave the frame at 0:12." });
  assert.equal(rejected.after.submission.status, "rejected");
  assert.equal(rejected.after.submission.decided.note, "Hands leave the frame at 0:12.");
  assert.equal(await w.sol.balance(submissionA.stake.account), 0);
  assert.equal((await w.call("GET", `/v1/submissions/${submissionA.id}/parts/0`, { headers: signIn(w.reviewer) })).status, 404);
  const submissionB = await w.stakeSubmission(task, second, b);
  const returned = await w.decide(submissionB, "return");
  assert.equal(returned.after.submission.status, "returned");
  assert.equal((await w.call("GET", `/v1/tasks/${task.id}`)).body.task.places.waiting, 0);
  assert.equal(await w.sol.balance(task.escrow), task.reward.lamports * 3);
  // the same wallet may try again after a rejection
  const again = w.submissionFile();
  assert.equal((await w.stakeSubmission(task, w.maker, again)).status, "staked");
});

test("only the reviewer decides, and only an uploaded submission can be paid", async () => {
  const w = world(), task = await w.openTask(), file = w.submissionFile();
  const submission = await w.stakeSubmission(task, w.maker, file);
  assert.equal((await w.call("POST", `/v1/review/submissions/${submission.id}/pay`, { headers: signIn(w.poster) })).status, 403);
  assert.equal((await w.call("POST", `/v1/review/submissions/${submission.id}/pay`, { headers: signIn(w.maker) })).status, 403);
  assert.equal((await w.call("POST", `/v1/review/submissions/${submission.id}/pay`)).status, 401);
  assert.equal((await w.call("POST", `/v1/review/submissions/${submission.id}/pay`, { headers: signIn(w.reviewer) })).body.error, "not-waiting");
});

test("a decision counts only when the reviewer signed it on chain", async () => {
  const w = world(), task = await w.openTask(), file = w.submissionFile();
  const submission = await w.stakeSubmission(task, w.maker, file);
  await w.upload(submission, w.maker, file);
  // someone tells the server "it was paid" without any transaction
  const lie = await w.call("POST", `/v1/submissions/${submission.id}/sync`, { json: { signature: "5".repeat(88) } });
  assert.equal(lie.body.submission.status, "pending");
});

test("a task closes when every place is paid", async () => {
  const w = world(), task = await w.openTask({ places: 1 }), file = w.submissionFile();
  const submission = await w.stakeSubmission(task, w.maker, file);
  await w.upload(submission, w.maker, file);
  await w.decide(submission, "pay");
  const done = (await w.call("GET", `/v1/tasks/${task.id}`)).body.task;
  assert.equal(done.status, "closed");
  assert.equal(done.closed.reason, "filled");
  assert.equal(await w.sol.balance(task.escrow), 0);
  assert.equal((await w.call("POST", `/v1/tasks/${task.id}/submissions`, { json: { contributor: Keypair.generate().publicKey.toBase58(), sha256: "a".repeat(64), bytes: 50_000, name: "demo.zip" } })).status, 409);
});

test("closing early: the poster asks, waiting submissions are settled, the rest goes back to the poster", async () => {
  const w = world(), task = await w.openTask({ places: 2 }), file = w.submissionFile();
  const submission = await w.stakeSubmission(task, w.maker, file);
  assert.equal((await w.call("POST", `/v1/tasks/${task.id}/close`, { headers: signIn(w.maker) })).status, 403);
  assert.equal((await w.call("POST", `/v1/tasks/${task.id}/close`, { headers: signIn(w.poster) })).body.task.status, "closing");
  assert.equal((await w.call("POST", `/v1/review/tasks/${task.id}/refund`, { headers: signIn(w.reviewer) })).body.error, "submissions-waiting");
  await w.decide(submission, "return");
  assert.equal((await w.call("POST", `/v1/review/tasks/${task.id}/refund`, { headers: signIn(w.poster) })).status, 403);
  const built = await w.call("POST", `/v1/review/tasks/${task.id}/refund`, { headers: signIn(w.reviewer) });
  assert.equal(built.body.refund.lamports, task.reward.lamports * 2);
  const signature = await w.send(built.body.transaction);
  const closed = (await w.call("POST", `/v1/tasks/${task.id}/sync`, { json: { signature } })).body.task;
  assert.equal(closed.status, "closed");
  assert.equal(closed.closed.reason, "refunded");
  assert.equal(closed.closed.signature, signature);
});

test("limits on submissions: own task, one per wallet, same file, queue size", async () => {
  const w = world(), task = await w.openTask({ places: 1 }), file = w.submissionFile(40_000);
  const post = (who, f) => w.call("POST", `/v1/tasks/${task.id}/submissions`, { json: { contributor: who.publicKey.toBase58(), sha256: f.sha256, bytes: f.bytes.length, name: "demo.zip" } });
  assert.equal((await post(w.poster, file)).body.error, "own-task");
  assert.equal((await post(w.reviewer, file)).body.error, "own-task");
  // a submission is one file of a listed type, and keeps a plain name
  const named = (name) => w.call("POST", `/v1/tasks/${task.id}/submissions`, { json: { contributor: Keypair.generate().publicKey.toBase58(), sha256: "b".repeat(64), bytes: 5_000, name } });
  for (const name of ["page.html", "drawing.svg", "tool.exe", "take.mp4", "take.mov", "take.webm", "noending", ""]) assert.equal((await named(name)).body.error, "bad-type", name);
  const kept = (await named("C:\\work\\..\\my scene <1>.ZIP")).body.submission;
  assert.equal(kept.name, "my scene _1_.ZIP");
  assert.equal(kept.kind, "archive");
  await w.stakeSubmission(task, w.maker, file);
  assert.equal((await post(w.maker, w.submissionFile(40_000))).body.error, "already");
  assert.equal((await post(Keypair.generate(), file)).body.error, "same-file");
  await w.stakeSubmission(task, Keypair.generate(), w.submissionFile(40_000));
  await w.stakeSubmission(task, Keypair.generate(), w.submissionFile(40_000));
  assert.equal((await post(Keypair.generate(), w.submissionFile(40_000))).body.error, "queue-full");
});

test("bad input is refused with a reason", async () => {
  const w = world(), good = { poster: w.poster.publicKey.toBase58(), title: "Stack cups", brief: "Stack five cups into a tower, slowly, top view.", seconds: 25, stock: "AAPLx", rewardSol: 0.03, places: 4 };
  const bad = async (over, code) => { const r = await w.call("POST", "/v1/tasks", { json: { ...good, ...over } }); assert.equal(r.status, 400, JSON.stringify(r.body)); assert.equal(r.body.error, code); };
  await bad({ poster: "nope" }, "bad-address");
  await bad({ stock: "DOGE" }, "bad-stock");
  await bad({ rewardSol: 0.0001 }, "bad-reward");
  await bad({ rewardSol: "abc" }, "bad-reward");
  await bad({ places: 0 }, "bad-number of submissions");
  await bad({ places: 2.5 }, "bad-number of submissions");
  await bad({ title: "x" }, "bad-title");
  assert.equal((await w.call("POST", "/v1/tasks", { bytes: Buffer.from("{oops") })).body.error, "bad-json");
  assert.equal((await w.call("GET", "/v1/tasks/zzzzzzzz")).status, 404);
  assert.equal((await w.call("GET", "/v1/submissions/whatever")).status, 404);
  assert.equal((await w.call("GET", "/v1/nothing")).status, 404);
  assert.equal((await w.call("GET", "/v1/quote?stock=NVDAx&sol=0")).status, 400);
});

test("the relay carries only this market's transactions", async () => {
  const w = world(), payer = Keypair.generate();
  const foreign = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: new PublicKey(Buffer.alloc(32, 9)).toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 5 }), memo("hello")] }).compileToV0Message());
  const r = await w.call("POST", "/v1/send", { json: { transaction: Buffer.from(foreign.serialize()).toString("base64") } });
  assert.equal(r.status, 403);
  assert.equal((await w.call("POST", "/v1/send", { json: { transaction: "AAAA" } })).status, 400);
  assert.ok(TAG.length > 2);
});

test("export lists approved submissions, in JSON and CSV", async () => {
  const w = world(), task = await w.openTask(), file = w.submissionFile();
  const submission = await w.stakeSubmission(task, w.maker, file);
  await w.upload(submission, w.maker, file);
  await w.decide(submission, "pay");
  const data = (await w.call("GET", `/v1/tasks/${task.id}/export.json`)).body;
  assert.equal(data.submissions.length, 1);
  assert.equal(data.submissions[0].sha256, file.sha256);
  assert.equal(data.submissions[0].file, `https://example.test/api/v1/submissions/${submission.id}/parts/{n}`);
  const csv = (await w.call("GET", `/v1/tasks/${task.id}/export.csv`)).body;
  assert.equal(csv.trim().split("\n").length, 2);
  assert.ok(csv.startsWith("submission,sha256,bytes,name,kind"));
  const health = (await w.call("GET", "/v1/health")).body;
  assert.equal(health.totals.submissions.approved, 1);
  assert.equal(health.keysHeldByServer, 0);
  assert.ok(!JSON.stringify(health).includes("null"));
});

test("requests are slowed down past the limit", async () => {
  const w = world();
  let last;
  for (let i = 0; i < 8; i++) last = await w.call("POST", "/v1/tasks", { json: {}, ip: "9.9.9.9" });
  assert.equal(last.status, 429);
});

test("the site offers the same file types as the server accepts", async () => {
  const { FILE_TYPES } = await import("../lib/config.mjs");
  const { readFileSync } = await import("node:fs");
  const page = readFileSync(new URL("../site/app.js", import.meta.url), "utf8");
  const listed = /const FILES = "([^"]+)"/.exec(page)[1].split(" ").sort();
  assert.deepEqual(listed, Object.values(FILE_TYPES).flat().sort());
});

test("a link is a submission too: staked by its hash, checked when sealed, private until approved", async () => {
  const w = world(), task = await w.openTask({ places: 1 });
  const href = "https://github.com/someone/gripper-check", text = Buffer.from(href + "\n");
  const file = { bytes: text, sha256: createHash("sha256").update(text).digest("hex") };
  const post = (json) => w.call("POST", `/v1/tasks/${task.id}/submissions`, { json: { contributor: w.maker.publicKey.toBase58(), ...json } });
  for (const link of ["http://github.com/a/b", "https://user:pw" + "@" + "github.com/a/b", "https://" + [10, 0, 0, 1].join(".") + "/x", "https://localhost/x", "not a link", "https://github.com:8443/a/b"]) assert.equal((await post({ link, sha256: file.sha256 })).body.error, "bad-link", link);
  assert.equal((await post({ link: href, sha256: "c".repeat(64) })).body.error, "bad-hash");
  const made = await post({ link: href, sha256: file.sha256 });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.submission.kind, "link");
  assert.equal(JSON.stringify(made.body).includes("gripper-check"), false, "the address is not shown back in the public record");
  const signature = await w.send(made.body.transaction);
  const staked = (await w.call("POST", `/v1/submissions/${made.body.submission.id}/sync`, { json: { signature } })).body.submission;
  const sealed = await w.upload(staked, w.maker, file);
  assert.equal(sealed.body.submission.status, "pending");
  assert.deepEqual(sealed.body.submission.checks, { passed: true, ok: 3, of: 3 });
  const open = await w.call("GET", `/v1/tasks/${task.id}`);
  assert.equal(JSON.stringify(open.body).includes("gripper-check"), false);
});

test("the automatic checks are stored with a sealed file", async () => {
  const w = world(), task = await w.openTask({ places: 2 });
  const put = async (who, name, text) => {
    const bytes = Buffer.from(text), file = { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
    const made = await w.call("POST", `/v1/tasks/${task.id}/submissions`, { json: { contributor: who.publicKey.toBase58(), sha256: file.sha256, bytes: bytes.length, name } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const signature = await w.send(made.body.transaction);
    const staked = (await w.call("POST", `/v1/submissions/${made.body.submission.id}/sync`, { json: { signature } })).body.submission;
    return (await w.upload(staked, who, file)).body.submission;
  };
  assert.equal((await put(w.maker, "tasks.jsonl", '{"a":1}\n{"a":2}\n')).checks.passed, true);
  const broken = await put(Keypair.generate(), "tasks.json", '{"a": 1,,}');
  assert.equal(broken.status, "pending", "a failed check does not block the upload: the reviewer still decides");
  assert.equal(broken.checks.passed, false);
});

test("the contributor chooses the stock of the payout, and the choice is written with the stake", async () => {
  const w = world(), file = w.submissionFile();
  // A task can be posted without naming a stock at all.
  const task = await w.openTask({ stock: undefined });
  assert.deepEqual(task.payout, { chosenBy: "contributor", stocks: ["NVDAx", "TSLAx", "AAPLx", "MSFTx", "METAx"] });
  const refused = await w.call("POST", `/v1/tasks/${task.id}/submissions`, { json: { contributor: w.maker.publicKey.toBase58(), sha256: file.sha256, bytes: file.bytes.length, name: "demo.zip", stock: "DOGE" } });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, "bad-stock");
  const made = await w.call("POST", `/v1/tasks/${task.id}/submissions`, { json: { contributor: w.maker.publicKey.toBase58(), sha256: file.sha256, bytes: file.bytes.length, name: "demo.zip", stock: "TSLAx" } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.submission.stock, "TSLAx");
  assert.equal(made.body.pay.memo, `robodata:submission:${made.body.submission.id}:${file.sha256}:TSLAx`);
  const signature = await w.send(made.body.transaction);
  const staked = (await w.call("POST", `/v1/submissions/${made.body.submission.id}/sync`, { json: { signature } })).body.submission;
  assert.equal(staked.status, "staked");
  await w.upload(staked, w.maker, file);
  assert.equal((await w.call("GET", "/v1/review")).body.submissions[0].stock, "TSLAx");
  const { built, after } = await w.decide(staked, "pay");
  assert.equal(built.quote.symbol, "TSLAx");
  assert.equal(after.submission.decided.symbol, "TSLAx");
  assert.ok(after.submission.decided.amount > 0);
  assert.deepEqual((await w.call("GET", "/v1/health")).body.totals.paidByStock, { TSLAx: 1 });
  // A contributor who names no stock is paid in the task's own.
  const second = Keypair.generate(), other = w.submissionFile();
  const plain = await w.stakeSubmission(task, second, other);
  assert.equal(plain.stock, "NVDAx");
});

test("a submission left waiting when the task fills up can still be handed back", async () => {
  const w = world(), task = await w.openTask({ places: 1 }), first = w.submissionFile(), second = w.submissionFile(), late = Keypair.generate();
  const a = await w.stakeSubmission(task, w.maker, first), b = await w.stakeSubmission(task, late, second);
  await w.upload(a, w.maker, first); await w.upload(b, late, second);
  await w.decide(a, "pay");
  const filled = (await w.call("GET", `/v1/tasks/${task.id}`)).body.task;
  assert.equal(filled.status, "closed");
  assert.equal(filled.places.waiting, 1);
  // the one that was not paid is still in the reviewer's queue, and it cannot be paid any more
  const queue = (await w.call("GET", "/v1/review")).body;
  assert.deepEqual(queue.submissions.map((c) => c.id), [b.id]);
  assert.equal((await w.call("POST", `/v1/review/submissions/${b.id}/pay`, { headers: signIn(w.reviewer) })).status, 409);
  const before = await w.sol.balance(b.stake.account);
  assert.equal(before, task.stake.lamports);
  const { after } = await w.decide(b, "return");
  assert.equal(after.submission.status, "returned");
  assert.equal(await w.sol.balance(b.stake.account), 0);
  assert.equal((await w.call("GET", "/v1/review")).body.submissions.length, 0);
  assert.equal((await w.call("GET", `/v1/tasks/${task.id}`)).body.task.places.waiting, 0);
});

test("the reviewer marks a submission as checked: a note for everyone, no transaction", async () => {
  const w = world(), task = await w.openTask({ places: 1 }), file = w.submissionFile();
  const a = await w.stakeSubmission(task, w.maker, file);
  await w.upload(a, w.maker, file);
  const at = `/v1/review/submissions/${a.id}/checked`;
  // nobody but the reviewer
  assert.equal((await w.call("POST", at)).status, 401);
  assert.equal((await w.call("POST", at, { headers: signIn(w.maker) })).status, 403);
  assert.equal((await w.call("GET", "/v1/review")).body.submissions[0].checked, undefined);
  const before = await w.sol.balance(a.stake.account);
  const out = await w.call("POST", at, { headers: signIn(w.reviewer) });
  assert.equal(out.status, 200);
  assert.ok(out.body.submission.checked > 0);
  assert.equal(out.body.transaction, undefined);
  // a second click changes nothing
  assert.equal((await w.call("POST", at, { headers: signIn(w.reviewer) })).body.submission.checked, out.body.submission.checked);
  // shown in the queue and on the task, and the submission still waits with its stake where it was
  assert.equal((await w.call("GET", "/v1/review")).body.submissions[0].checked, out.body.submission.checked);
  const seen = (await w.call("GET", `/v1/tasks/${task.id}`)).body.submissions.find((c) => c.id === a.id);
  assert.equal(seen.checked, out.body.submission.checked);
  assert.equal(seen.status, "pending");
  assert.equal(await w.sol.balance(a.stake.account), before);
  // once decided, the mark stays and cannot be set on a settled submission
  const { after } = await w.decide(a, "pay");
  assert.equal(after.submission.checked, out.body.submission.checked);
  assert.equal((await w.call("POST", at, { headers: signIn(w.reviewer) })).status, 409);
});
