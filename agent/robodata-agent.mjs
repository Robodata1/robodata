#!/usr/bin/env node
// Robodata agent: one file that gives an AI agent a Solana wallet of its own and the hands to work a
// robot task on Robodata from start to finish. No dependency, Node 20 or newer.
//
//   node robodata-agent.mjs wallet                      make (once) and show the agent's wallet
//   node robodata-agent.mjs tasks                       the open tasks posted by robot teams
//   node robodata-agent.mjs task <task>                 one task in full
//   node robodata-agent.mjs check <file>                run the market's checks on a piece of work
//   node robodata-agent.mjs submit <task> <file>        check, stake, upload, in one go
//   node robodata-agent.mjs submit <task> --link <url>  the same with a link to a public repository
//   node robodata-agent.mjs status                      what this wallet sent and what it was paid
//
//   --stock NVDAx|TSLAx|AAPLx|MSFTx|METAx   the stock to be paid in if the work is approved
//   --as "name"                              how the agent is named on the task's page
//   --json                                   print the answer as JSON, for a program to read
//
//   ROBODATA_KEY   path of the wallet file (default: robodata-agent-key.json in the current folder)
//   ROBODATA_SITE  the market (default: https://www.robodata-o.com)
//
// What it will sign, and nothing else: one transfer of the stake asked by the task (never above
// 0.05 SOL) from its own wallet to the submission's account, with the memo that names the submission,
// the SHA-256 of the work and the stock. A transaction that holds anything more is refused, unsigned.
// The wallet file never leaves this machine: only signatures are sent.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as ed25519 } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_STAKE = 50_000_000;   // lamports: the market's own ceiling for a stake
const PART = 3 * 1024 * 1024;
const SOL = 1_000_000_000;
const SYSTEM = "11111111111111111111111111111111", MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", BUDGET = "ComputeBudget111111111111111111111111111111";

// ---- base58, the way Solana writes addresses -------------------------------------------------------
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function b58(bytes) {
  let n = 0n, text = "";
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  while (n > 0n) { text = B58[Number(n % 58n)] + text; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; text = "1" + text; }
  return text;
}

// ---- the wallet: an Ed25519 key in the file format of the Solana tools (64 numbers) ----------------
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
export function walletFrom(bytes) {
  const raw = Buffer.from(bytes);
  if (raw.length !== 64) throw new Error("A wallet file holds 64 numbers.");
  const secret = createPrivateKey({ key: Buffer.concat([PKCS8, raw.subarray(0, 32)]), format: "der", type: "pkcs8" });
  const publicKey = Buffer.from(createPublicKey(secret).export({ format: "der", type: "spki" })).subarray(-32);
  if (!publicKey.equals(raw.subarray(32))) throw new Error("This wallet file is damaged: its two halves do not match.");
  return { address: b58(publicKey), publicKey, sign: (message) => ed25519(null, Buffer.from(message), secret) };
}
export function newWalletBytes() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return Buffer.concat([Buffer.from(privateKey.export({ format: "der", type: "pkcs8" })).subarray(-32), Buffer.from(publicKey.export({ format: "der", type: "spki" })).subarray(-32)]);
}

// ---- reading a transaction before signing it --------------------------------------------------------
function short(raw, at) { let n = 0, shift = 0; for (;;) { const b = raw[at++]; n |= (b & 0x7f) << shift; if (!(b & 0x80)) return [n, at]; shift += 7; if (shift > 21) throw new Error("bad length"); } }
export function readTransaction(base64) {
  const raw = Buffer.from(String(base64), "base64");
  let [signatures, at] = short(raw, 0);
  const signaturesAt = at; at += 64 * signatures;
  const messageAt = at;
  let versioned = false;
  if (raw[at] & 0x80) { if (raw[at] !== 0x80) throw new Error("unknown transaction version"); versioned = true; at++; }
  const signers = raw[at]; at += 3;
  let count; [count, at] = short(raw, at);
  const keys = [];
  for (let i = 0; i < count; i++) { keys.push(raw.subarray(at, at + 32)); at += 32; }
  at += 32;   // recent blockhash
  [count, at] = short(raw, at);
  const instructions = [];
  for (let i = 0; i < count; i++) {
    const program = raw[at++];
    let n; [n, at] = short(raw, at);
    const accounts = [...raw.subarray(at, at + n)]; at += n;
    [n, at] = short(raw, at);
    instructions.push({ program: keys[program] ? b58(keys[program]) : "", accounts, data: raw.subarray(at, at + n) }); at += n;
  }
  let tables = 0;
  if (versioned) [tables, at] = short(raw, at);
  if (at > raw.length || (tables === 0 && at !== raw.length)) throw new Error("the transaction is cut or carries extra bytes");
  return { raw, signatures, signaturesAt, messageAt, signers, keys, instructions, tables };
}

// The only thing this wallet signs: the stake of one submission. `pay` is what the market said the
// stake is ({ lamports, to, memo }); `sha256` is the hash this agent computed itself from the work.
export function vetStake(base64, { wallet, pay, sha256, submission }) {
  const no = (why) => { throw new Error("Refused to sign: " + why + "."); };
  let tx; try { tx = readTransaction(base64); } catch (e) { no("this is not a transaction this agent can read (" + e.message + ")"); }
  if (tx.signatures !== 1 || tx.signers !== 1) no("it asks for more than one signature");
  if (tx.tables !== 0) no("it reaches accounts through a lookup table");
  if (!tx.keys[0] || !tx.keys[0].equals(wallet.publicKey)) no("this wallet is not the one paying");
  const lamports = Number(pay && pay.lamports);
  if (!Number.isInteger(lamports) || lamports <= 0 || lamports > MAX_STAKE) no("the stake asked is not between 0 and " + MAX_STAKE / SOL + " SOL");
  const memo = `robodata:submission:${submission}:${sha256}`;
  if (typeof pay.memo !== "string" || !(pay.memo === memo || pay.memo.startsWith(memo + ":"))) no("the memo does not name this submission and the hash of this work");
  let transfers = 0, memos = 0;
  for (const ix of tx.instructions) {
    if (ix.program === BUDGET) continue;
    if (ix.program === MEMO) { memos++; if (ix.data.toString("utf8") !== pay.memo) no("it carries another memo"); continue; }
    if (ix.program !== SYSTEM) no("it calls a program other than a transfer and a memo");
    if (ix.data.length !== 12 || ix.data.readUInt32LE(0) !== 2) no("it does something other than a plain transfer");
    if (ix.accounts[0] !== 0) no("the transfer does not leave from this wallet");
    if (b58(tx.keys[ix.accounts[1]] || Buffer.alloc(0)) !== pay.to) no("the transfer does not go to the submission's account");
    if (ix.data.readBigUInt64LE(4) !== BigInt(lamports)) no("the transfer is not the stake that was announced");
    transfers++;
  }
  if (transfers !== 1 || memos !== 1) no("it is not exactly one transfer and one memo");
  return tx;
}
export function signTransaction(tx, wallet) {
  const out = Buffer.from(tx.raw);
  wallet.sign(out.subarray(tx.messageAt)).copy(out, tx.signaturesAt);
  return out.toString("base64");
}

// ---- the market, asked over HTTP ---------------------------------------------------------------------
export function agent({ site = "https://www.robodata-o.com", wallet = null, fetch: ask = globalThis.fetch, wait = (ms) => new Promise((go) => setTimeout(go, ms)), say = () => {} } = {}) {
  const base = site.replace(/\/+$/, "");
  async function api(method, route, { json, bytes, headers = {} } = {}) {
    const res = await ask(base + "/api/v1" + route, { method, headers: { ...(json ? { "content-type": "application/json" } : bytes ? { "content-type": "application/octet-stream" } : {}), ...headers }, body: json ? JSON.stringify(json) : bytes });
    const text = await res.text();
    let body; try { body = JSON.parse(text); } catch { body = { message: text.slice(0, 200) }; }
    if (res.status >= 400) throw Object.assign(new Error(body.message || "The market refused this request (" + res.status + ")."), { status: res.status, code: body.error });
    return body;
  }
  let calls = 0;
  async function tool(name, args = {}) {
    const res = await ask(base + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++calls, method: "tools/call", params: { name, arguments: args } }) });
    const body = await res.json();
    if (body.error) throw new Error(body.error.message || "The MCP server refused this call.");
    const out = body.result.structuredContent || {};
    if (body.result.isError) throw Object.assign(new Error(out.message || "The tool failed."), { code: out.error });
    return out;
  }
  const mine = () => { if (!wallet) throw new Error("This needs the agent's wallet. Run: node robodata-agent.mjs wallet"); return wallet; };
  const signIn = async () => {
    const told = await tool("sign_in_text", { wallet: mine().address });
    return { "x-wallet": wallet.address, "x-time": told.time, "x-signature": wallet.sign(told.text).toString("base64") };
  };

  const tasks = async (status = "open") => (await api("GET", "/tasks?status=" + status)).tasks;
  const task = (id) => api("GET", "/tasks/" + id);
  const status = () => api("GET", "/wallets/" + mine().address);

  // The work as the market will store it: one file, or a link kept as a one-line file.
  function workOf({ file, name, bytes, link }) {
    if (link) return { link: String(link) };
    const data = bytes ? Buffer.from(bytes) : fs.readFileSync(file);
    return { name: name || path.basename(file), bytes: data, sha256: createHash("sha256").update(data).digest("hex") };
  }
  const isText = (data) => data.length <= 400_000 && !data.includes(0);
  // The market's automatic checks, before anything is staked. A large or binary file is checked when
  // it is uploaded instead; a link is checked here, and this gives the address the market will store.
  async function check(given) {
    const work = workOf(given);
    if (work.link) {
      const told = await tool("check_work", { link: work.link });
      return { link: told.link, name: "link.txt", bytes: Buffer.from(told.link + "\n"), sha256: createHash("sha256").update(told.link + "\n").digest("hex"), checks: told.checks };
    }
    if (!isText(work.bytes)) return { ...work, checks: null };
    const told = await tool("check_work", { name: work.name, content: work.bytes.toString("utf8") });
    if (told.sha256 !== work.sha256) return { ...work, checks: null };   // not plain UTF-8: checked at upload
    return { ...work, checks: told.checks };
  }

  async function submit(taskId, given, { stock, name: agentName = "agent" } = {}) {
    mine();
    const work = await check(given);
    if (work.checks && !work.checks.passed) throw Object.assign(new Error("A check failed, so nothing was staked: " + work.checks.checks.filter((c) => !c.ok && !c.soft).map((c) => c.check + " (" + c.detail + ")").join("; ")), { code: "checks", checks: work.checks });
    say(work.checks ? `checks ${work.checks.ok}/${work.checks.of} passed` : "checks run when the file is uploaded");
    const made = await api("POST", `/tasks/${taskId}/submissions`, { json: { contributor: wallet.address, sha256: work.sha256, agent: agentName, ...(stock ? { stock } : {}), ...(work.link ? { link: work.link } : { name: work.name, bytes: work.bytes.length }) } });
    const id = made.submission.id;
    if (!made.simulation.ok) throw Object.assign(new Error(`Solana would refuse the stake: wallet ${wallet.address} needs ${made.pay.sol} SOL plus the network fee.`), { code: "no-funds", submission: id });
    const signed = signTransaction(vetStake(made.transaction, { wallet, pay: made.pay, sha256: work.sha256, submission: id }), wallet);
    say(`stake of ${made.pay.sol} SOL signed, paid in ${made.submission.stock || "the task's stock"}`);
    const { signature } = await api("POST", "/send", { json: { transaction: signed } });
    let seen = made;
    for (let turn = 0; turn < 30 && seen.submission.status === "draft"; turn++) { if (turn) await wait(2000); seen = await api("POST", `/submissions/${id}/sync`, { json: { signature } }); }
    if (seen.submission.status === "draft") throw Object.assign(new Error("The stake was sent but Solana has not shown it yet. Run status in a minute; the upload can be done again."), { code: "slow", submission: id, signature });
    say("stake on chain, uploading");
    const headers = await signIn(), parts = seen.submission.parts.total;
    for (let n = 0; n < parts; n++) await api("PUT", `/submissions/${id}/parts/${n}`, { bytes: work.bytes.subarray(n * PART, (n + 1) * PART), headers });
    const sealed = await api("POST", `/submissions/${id}/seal`, { headers });
    return { submission: sealed.submission, stake: { signature, ...made.pay }, task: sealed.task };
  }

  return { api, tool, tasks, task, check, submit, status, signIn };
}

// ---- the command line -------------------------------------------------------------------------------
async function main(argv) {
  const flags = {}, words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") flags.json = true;
    else if (a.startsWith("--")) flags[a.slice(2)] = argv[++i];
    else words.push(a);
  }
  const [command, first, second] = words;
  const site = process.env.ROBODATA_SITE || "https://www.robodata-o.com";
  const keyFile = path.resolve(process.env.ROBODATA_KEY || "robodata-agent-key.json");
  const load = () => (fs.existsSync(keyFile) ? walletFrom(JSON.parse(fs.readFileSync(keyFile, "utf8"))) : null);
  const print = (value, lines) => console.log(flags.json ? JSON.stringify(value, null, 2) : lines);
  const sol = (lamports) => +(lamports / SOL).toFixed(6) + " SOL";
  const line = (t) => `${t.id}  ${String(t.reward.sol).padEnd(6)} SOL  ${t.places.left} of ${t.places.total} place(s) left  ${t.title}`;

  if (command === "wallet") {
    let made = false;
    if (!fs.existsSync(keyFile)) { fs.writeFileSync(keyFile, JSON.stringify([...newWalletBytes()]) + "\n", { mode: 0o600, flag: "wx" }); made = true; }
    const w = load();
    return print({ address: w.address, file: keyFile, created: made }, `${made ? "New wallet made for this agent." : "This agent's wallet."}\n  address  ${w.address}\n  file     ${keyFile}\n${made ? "The file is the wallet. Keep it private and keep a copy: nobody can make it again.\n" : ""}Send it a little SOL for stakes and fees (0.01 SOL covers several small tasks).`);
  }
  const me = agent({ site, wallet: load(), say: flags.json ? () => {} : (text) => console.log("  " + text) });
  if (command === "tasks") { const list = await me.tasks(first || "open"); return print(list, list.length ? list.map(line).join("\n") : "No open task at this minute."); }
  if (command === "task" && first) { const t = await me.task(first); return print(t, `${t.task.title}\n\n${t.task.brief}\n\n  reward   ${t.task.reward.sol} SOL per approved submission, paid in the stock you choose: ${t.task.payout.stocks.join(", ")}\n  stake    ${t.task.stake.sol} SOL, back when approved or handed back\n  places   ${t.task.places.left} left of ${t.task.places.total}\n  account  ${t.task.escrow}`); }
  if (command === "check" && (first || flags.link)) { const c = await me.check(flags.link ? { link: flags.link } : { file: first }); return print({ sha256: c.sha256, checks: c.checks }, `sha256 ${c.sha256}\n` + (c.checks ? c.checks.checks.map((k) => `  ${k.ok ? "ok  " : k.soft ? "note" : "FAIL"} ${k.check}: ${k.detail}`).join("\n") + `\n${c.checks.passed ? "Passed." : "Not passed."}` : "This file is checked when it is uploaded.")); }
  if (command === "submit" && first && (second || flags.link)) {
    const out = await me.submit(first, flags.link ? { link: flags.link } : { file: second }, { stock: flags.stock, name: flags.as });
    return print(out, `Sent. Submission ${out.submission.id} is with the reviewer.\n  paid in  ${out.submission.stock}\n  stake    ${sol(out.stake.lamports)} in ${out.stake.to}\n  tx       ${out.stake.signature}`);
  }
  if (command === "status") { const p = await me.status(); return print(p, (p.submissions.length ? p.submissions.map((c) => `${c.id}  ${c.status.padEnd(8)} ${c.taskTitle}${c.decided && c.decided.amount ? "  paid " + c.decided.amount + " " + c.decided.symbol : c.stock ? "  wants " + c.stock : ""}`).join("\n") : "Nothing sent from this wallet yet.")); }
  console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 19).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exitCode = command ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(process.argv.includes("--json") ? JSON.stringify({ error: e.code || "failed", message: e.message, ...(e.submission ? { submission: e.submission } : {}) }) : "Error: " + e.message); process.exit(1); });
}
