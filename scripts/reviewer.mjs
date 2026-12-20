// The automatic reviewer. It runs on the reviewer's own machine, never on the server: the server
// still holds no key. The reviewer types the wallet's key once, hidden; it stays in memory and is
// gone when this window closes.
//
//   review.cmd (a double click on Windows), or
//   node scripts/reviewer.mjs [https://the-market]        asks for the key, shows what it would do, then runs
//   node scripts/reviewer.mjs --dry                        decides and prints, signs nothing on Solana
//
// What it decides, every minute, oldest submission first:
//   pay      a code file that passed the market's checks and holds what the task's instructions name:
//            the functions, the number of tests, the language, no outside library when the task says so
//   return   work that misses one of those, or that arrives when every paid place is taken: the stake
//            goes back to its author, with the reason
//   leave    what a rule cannot judge (a link, an archive, an image, a task that names nothing to check,
//            work that never uses a figure the task gives): it stays in the queue for a person
// These rules read the work, they do not run it: they tell whether it has the shape the task asks for,
// not whether its answers are right. That is why the amount it may pay in a day is capped.
// It never rejects: taking someone's stake is a person's decision.
//
// What it signs: a payout or a hand-back for a submission it just judged, and only after reading the
// transaction itself. The transaction may call nothing but the System, Memo, token and Raydium route
// programs; the only money it may take out of the market's accounts is this task's reward and this
// submission's stake; and Solana, asked to simulate it, must show the reward leaving the task's account,
// the stake going back, at least 97% of the stock Raydium quotes arriving in the contributor's own token
// account, and the reviewer's wallet losing nothing but the network fee. The stake of each submission is
// read back from Solana first: it must be signed by its author and name this very file.
// At most MAX_PER_DAY SOL of rewards in 24 hours.

import { createPrivateKey, createHash, sign as ed25519 } from "node:crypto";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { TAG } from "../lib/config.mjs";
import { inspect } from "../lib/inspect.mjs";
import { textToSign } from "../lib/proof.mjs";
import { chain, escrowOf, stakeOf, stakeMemo, MEMO } from "../lib/solana.mjs";
import { raydium } from "../lib/raydium.mjs";
import { stockOf } from "../lib/stocks.mjs";

const SOL = 1_000_000_000;
export const MAX_PER_DAY = 1;          // SOL of rewards paid by the automatic reviewer in 24 hours
const OWN_LOSS_MAX = 3_000_000;        // lamports the reviewer wallet may spend on one decision (the network fee)

// ---- what a task's instructions name, and whether a piece of work holds it --------------------------
const NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const STANDARD = new Set("abc argparse array bisect collections copy csv dataclasses datetime decimal enum fractions functools heapq io itertools json logging math numbers operator os pathlib pprint random re statistics string struct sys textwrap time typing unittest".split(" "));
export function requirements(brief) {
  const text = String(brief || "");
  const count = text.match(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:[a-z-]+\s+)?tests?\b/i);
  return {
    python: /\bpython\b|\.py\b/i.test(text),
    functions: [...new Set([...text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,})\(/g)].map((m) => m[1]))],
    tests: count ? NUMBERS[count[1].toLowerCase()] || Number(count[1]) : 0,
    standardOnly: /no (external|outside|third[- ]party) librar|standard library only|without (any )?(external|third[- ]party) librar/i.test(text),
    numbers: [...new Set([...text.matchAll(/(?<![\w.])(\d{2,})(?![\w.])/g)].map((m) => m[1]))],   // the figures of the task: 85 mm, 500 g
  };
}
export function judge(task, submission, bytes) {
  const leave = (why) => ({ verdict: "leave", reasons: [why] });
  if (submission.kind === "link") return leave("a link is read by a person");
  if (submission.kind !== "code") return leave("only code files are judged by rule");
  const want = requirements(task.brief);
  if (!want.functions.length) return leave("the task names nothing a rule can check");
  const report = inspect({ name: submission.name, bytes: new Uint8Array(bytes) });
  const missing = [];
  if (!report.passed) missing.push("it does not pass the automatic checks");
  const code = Buffer.from(bytes).toString("utf8"), ext = submission.name.split(".").pop().toLowerCase();
  if (want.python && ext !== "py") missing.push("the task asks for a Python file (.py)");
  if (code.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#")).length < 4) missing.push("it holds fewer than four lines of code");
  let calls = 0;
  for (const name of want.functions) {
    const defined = new RegExp((ext === "py" ? "\\bdef\\s+" : "\\b") + name + "\\s*\\(").test(code);
    if (!defined) { missing.push(`the function ${name} is not defined`); continue; }
    calls += (code.match(new RegExp("\\b" + name + "\\s*\\(", "g")) || []).length - (code.match(new RegExp("\\bdef\\s+" + name + "\\s*\\(", "g")) || []).length;
  }
  if (want.tests && calls < want.tests) missing.push(`the task asks for ${want.tests} tests and the work calls its function ${calls} time(s)`);
  if (want.standardOnly && ext === "py") {
    const outside = [...new Set([...code.matchAll(/^\s*(?:import|from)\s+([A-Za-z_]\w*)/gm)].map((m) => m[1]))].filter((m) => !STANDARD.has(m));
    if (outside.length) missing.push("it imports " + outside.join(", ") + ", and the task says no outside library");
  }
  if (missing.length) return { verdict: "return", reasons: missing };
  // A figure of the task that appears nowhere in the work is a doubt, not a fault: a person looks.
  const absent = want.numbers.filter((n) => !new RegExp("(?<![\\w.])" + n + "(?![\\w])").test(code));
  if (absent.length) return leave("the task names " + absent.join(" and ") + " and the work does not use it");
  return { verdict: "pay", reasons: ["holds " + want.functions.join(", ") + (want.tests ? ` and ${calls} tests` : "")] };
}

// ---- the reviewer's key ------------------------------------------------------------------------------
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function unb58(text) {
  let n = 0n;
  for (const c of text) { const d = B58.indexOf(c); if (d < 0) throw new Error("That is not a wallet key: it holds a character no key has."); n = n * 58n + BigInt(d); }
  const out = [];
  while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of text) { if (c !== "1") break; out.unshift(0); }
  return Uint8Array.from(out);
}
// A key as wallets export it: base58 text, or the list of 64 numbers of the Solana tools.
export function keyFrom(typed) {
  const text = String(typed || "").trim();
  const bytes = text.startsWith("[") ? Uint8Array.from(JSON.parse(text)) : unb58(text);
  if (bytes.length === 64) return Keypair.fromSecretKey(bytes);
  if (bytes.length === 32) return Keypair.fromSeed(bytes);
  throw new Error("That is not a wallet key: it should be 64 bytes.");
}
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const signText = (pair, text) => ed25519(null, Buffer.from(text), createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(pair.secretKey.slice(0, 32))]), format: "der", type: "pkcs8" })).toString("base64");

// ---- what it agrees to sign -----------------------------------------------------------------------------
const SYSTEM_ID = "11111111111111111111111111111111", MEMO_ID = MEMO.toBase58(), BUDGET_ID = "ComputeBudget111111111111111111111111111111";
const HAND_BACK = new Set([SYSTEM_ID, MEMO_ID, BUDGET_ID]);
const PAYOUT = new Set([...HAND_BACK, "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS"]);
// Reads a transaction and returns it only if it is the decision asked for and nothing more.
export function vet(base64, { me, kind, submissionId, taskId, contributor, reward, stake }) {
  const no = (why) => { throw new Error("refused to sign: " + why); };
  let tx; try { tx = VersionedTransaction.deserialize(Buffer.from(String(base64), "base64")); } catch { no("it is not a Solana transaction"); }
  const m = tx.message, keys = m.staticAccountKeys.map((k) => k.toBase58()), pay = kind === "pay";
  if (m.header.numRequiredSignatures !== 1 || keys[0] !== me) no("it asks for another signature than the reviewer's");
  if (!pay && m.addressTableLookups.length) no("a hand-back has no use for an address table");
  // the only money that may leave the market's accounts: this task's reward, this submission's stake
  const moves = [...(pay ? [{ from: escrowOf(me, taskId).toBase58(), to: me, lamports: BigInt(reward) }] : []), ...(stake > 0 ? [{ from: stakeOf(me, submissionId).toBase58(), to: contributor, lamports: BigInt(stake) }] : [])];
  let ours = 0;
  for (const ix of m.compiledInstructions) {
    const program = keys[ix.programIdIndex], data = Buffer.from(ix.data);
    if (!(pay ? PAYOUT : HAND_BACK).has(program)) no("it calls a program this decision has no use for (" + program + ")");
    if (program === MEMO_ID && data.toString("utf8").startsWith(TAG + ":")) { if (data.toString("utf8") !== `${TAG}:${pay ? "paid" : "returned"}:${submissionId}`) no("it carries the memo of another decision"); ours++; }
    if (program !== SYSTEM_ID) continue;
    if (data.length < 4 || ix.accountKeyIndexes.some((i) => i >= keys.length)) no("it names an account of a transfer through an address table");
    const type = data.readUInt32LE(0), accounts = ix.accountKeyIndexes.map((i) => keys[i]);
    if (type === 11 && data.length >= 12) {   // a transfer out of an account derived from the reviewer's key
      const at = moves.findIndex((x) => x.from === accounts[0] && accounts[1] === me && x.to === accounts[2] && x.lamports === data.readBigUInt64LE(4));
      if (at < 0) no("it takes money out of an account this decision does not concern");
      moves.splice(at, 1);
    } else if (!(pay && type === 2 && accounts[0] === me)) no("it holds a System instruction this decision has no use for");
  }
  if (moves.length) no("it does not move what this decision moves");
  if (ours !== 1) no("it does not carry the memo of this decision");
  return tx;
}

// ---- one pass over the queue --------------------------------------------------------------------------
// `onchain` is how the program asks Solana itself: { receipt, expect, watch }. It is left out in tests that
// have no chain, where only the reading of the transaction applies.
export function reviewer({ site, pair, fetch: ask = globalThis.fetch, onchain = null, say = console.log, dry = false, now = Date.now, maxPerDay = MAX_PER_DAY }) {
  const base = site.replace(/\/+$/, "") + "/api/v1", me = pair.publicKey.toBase58();
  const paid = [];   // [time, lamports] of the rewards this run has paid
  const headers = () => { const time = new Date(now()).toISOString(); return { "x-wallet": me, "x-time": time, "x-signature": signText(pair, textToSign(me, time)) }; };
  async function api(method, route, { json, auth = false, raw = false } = {}) {
    const res = await ask(base + route, { method, headers: { ...(json ? { "content-type": "application/json" } : {}), ...(auth ? headers() : {}) }, body: json ? JSON.stringify(json) : undefined });
    if (raw && res.status < 400) return Buffer.from(await res.arrayBuffer());
    const text = await res.text();
    let body; try { body = JSON.parse(text); } catch { body = { message: text.slice(0, 200) }; }
    if (res.status >= 400) throw Object.assign(new Error(body.message || "The market refused (" + res.status + ")."), { code: body.error });
    return body;
  }

  async function settle(row, task, kind, note) {
    const built = await api("POST", `/review/submissions/${row.id}/${kind}`, { auth: true, json: note ? { note: note.slice(0, 280) } : {} });
    const reward = task.reward.lamports, stake = row.stake.lamports, pay = kind === "pay";
    const tx = vet(built.transaction, { me, kind, submissionId: row.id, taskId: task.id, contributor: row.contributor, reward, stake });
    if (onchain) {
      const escrow = escrowOf(me, task.id).toBase58(), stakeAt = stakeOf(me, row.id).toBase58();
      if (pay) {
        const want = await onchain.expect({ stock: row.stock, contributor: row.contributor, reward });
        const [own, fromTask, fromStake, account] = await onchain.watch(tx, [me, escrow, stakeAt, want.account]);
        if (own.lost > OWN_LOSS_MAX) throw new Error(`refused to sign: the reviewer wallet would lose ${own.lost / SOL} SOL`);
        if (fromTask.lost !== reward || fromStake.lost !== stake) throw new Error("refused to sign: it would not move exactly the reward and the stake");
        if (account.gained * 100n < want.units * 97n) throw new Error(`refused to sign: the contributor would receive ${account.gained} units of ${row.stock} where Raydium quotes ${want.units}`);
      } else {
        const [own, fromStake] = await onchain.watch(tx, [me, stakeAt]);
        if (own.lost > OWN_LOSS_MAX) throw new Error(`refused to sign: the reviewer wallet would lose ${own.lost / SOL} SOL`);
        if (fromStake.lost !== stake) throw new Error("refused to sign: it would not move exactly the stake");
      }
    }
    tx.sign([pair]);
    const { signature } = await api("POST", "/send", { json: { transaction: Buffer.from(tx.serialize()).toString("base64") } });
    let seen;
    for (let turn = 0; turn < 20; turn++) { seen = await api("POST", `/submissions/${row.id}/sync`, { json: { signature } }); if (seen.submission.status !== "pending") break; await new Promise((go) => setTimeout(go, onchain ? 2500 : 0)); }
    return { signature, status: seen.submission.status, quote: built.quote };
  }

  async function pass() {
    const health = await api("GET", "/health");
    if (health.reviewer !== me) throw new Error(`This key is the wallet ${me}, and the market's reviewer is ${health.reviewer}. Nothing was done.`);
    const queue = await api("GET", "/review"), done = [];
    for (const row of queue.submissions.filter((c) => c.status === "pending")) {
      const entry = { submission: row.id, task: row.taskTitle, file: row.name };
      let task;
      try {
        ({ task } = await api("GET", "/tasks/" + row.task));
        let verdict, reasons;
        if (!stockOf(row.stock)) { verdict = "leave"; reasons = ["it asks to be paid in a stock this program does not know"]; }
        else if (onchain && !(await staked(row))) { verdict = "leave"; reasons = ["its stake on Solana is not signed by its author for this file"]; }
        else if (task.places.left <= 0 || (task.status !== "open" && task.status !== "closing")) { verdict = "return"; reasons = ["every paid place of this task was taken before this submission was reviewed"]; }
        else {
          const parts = [];
          for (let n = 0; n < row.parts.total; n++) parts.push(await api("GET", `/submissions/${row.id}/parts/${n}`, { auth: true, raw: true }));
          const bytes = Buffer.concat(parts);
          if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) { verdict = "leave"; reasons = ["the stored file does not match its hash"]; }
          else ({ verdict, reasons } = judge(task, row, bytes));
        }
        if (verdict === "pay") {
          const day = paid.filter(([time]) => now() - time < 86_400_000).reduce((sum, [, lamports]) => sum + lamports, 0);
          if (day + task.reward.lamports > maxPerDay * SOL) { verdict = "leave"; reasons = [`the automatic reviewer already paid ${day / SOL} SOL in 24 hours`]; }
        }
        Object.assign(entry, { verdict, reasons });
        if (verdict !== "leave" && !dry) {
          const out = await settle(row, task, verdict, verdict === "return" ? "Handed back by the automatic review: " + reasons.join("; ") + "." : "");
          Object.assign(entry, { signature: out.signature, status: out.status, ...(out.quote ? { paid: out.quote.out + " " + out.quote.symbol } : {}) });
          if (verdict === "pay" && out.status === "paid") paid.push([now(), task.reward.lamports]);
        }
      } catch (e) { Object.assign(entry, { verdict: entry.verdict || "leave", error: e.message }); }
      done.push(entry);
      say(`${new Date(now()).toISOString().slice(11, 19)}  ${entry.verdict.toUpperCase().padEnd(6)} ${row.id}  ${row.name}  ${(entry.reasons || []).join("; ")}${entry.paid ? "  -> " + entry.paid : ""}${entry.signature ? "  tx " + entry.signature.slice(0, 16) + "…" : ""}${entry.error ? "  NOT DONE: " + entry.error : ""}`);
    }
    return done;
  }
  // The stake as Solana holds it: a transaction that went through, signed by the author, whose memo names
  // this submission and the hash of this file.
  async function staked(row) {
    if (!row.staked || !row.staked.signature) return false;
    const seen = await onchain.receipt(row.staked.signature);
    return !!seen && seen.ok && seen.signers.includes(row.contributor) && seen.memos.some((text) => text === stakeMemo(row.id, row.sha256) || text === stakeMemo(row.id, row.sha256, row.stock));
  }
  return { pass, address: me };
}

// How the program asks Solana itself, never the market: the stake of a submission, what Raydium gives for
// a reward right now, and what a transaction would move (by simulating it; one Solana would refuse is
// never signed). A public endpoint reports at most four accounts for one simulation.
export function asking(sol, ray) {
  const units = (data) => (data && data.length >= 72 ? data.readBigUInt64LE(64) : 0n);
  return {
    receipt: (signature) => sol.receipt(signature),
    async expect({ stock, contributor, reward }) {
      const found = stockOf(stock), plan = await sol.payoutPlan({ mint: found.mint, contributor, reward });
      const quoted = await ray.quote({ mint: found.mint, lamports: plan.swapIn, fresh: true });
      return { account: plan.account.address.toBase58(), units: BigInt(quoted.out) };
    },
    async watch(tx, addresses) {
      const before = await sol.ask((c) => c.getMultipleAccountsInfo(addresses.map((a) => new PublicKey(a))));
      const sim = await sol.ask((c) => c.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "base64", addresses } }));
      if (sim.value.err) throw new Error("Solana would refuse it: " + JSON.stringify(sim.value.err));
      if (!sim.value.accounts || sim.value.accounts.length !== addresses.length) throw new Error("Solana did not say what the transaction would move");
      return addresses.map((_, i) => {
        const was = before[i], will = sim.value.accounts[i];
        return { lost: (was ? was.lamports : 0) - (will ? will.lamports : 0), gained: units(will ? Buffer.from(will.data[0], "base64") : null) - units(was ? was.data : null) };
      });
    },
  };
}

// ---- the window the reviewer keeps open ----------------------------------------------------------------
function typed(question, hidden) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (text) => rl.output.write(text.includes(question) ? question : /[\r\n]/.test(text) ? text : "*".repeat(text.length));
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
  });
}
async function main(argv) {
  const dryOnly = argv.includes("--dry"), site = argv.find((a) => /^https?:\/\//.test(a)) || "https://www.robodata-o.com";
  console.log(`Automatic reviewer for ${site}\nThe key is typed hidden, kept in memory only, and never sent anywhere: only signatures leave this machine.\n`);
  let pair;
  for (;;) { try { pair = keyFrom(await typed("Paste the reviewer wallet's private key, then Enter: ", true)); break; } catch (e) { console.log("\n\n" + e.message + " Try again, or close this window.\n"); } }
  const sol = chain({ endpoints: (process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com,https://solana-rpc.publicnode.com").split(",") });
  const onchain = asking(sol, raydium());
  const preview = reviewer({ site, pair, onchain, dry: true });
  console.log(`\nWallet ${preview.address}\n\nWhat it would do right now:`);
  const first = await preview.pass();
  if (!first.length) console.log("  nothing is waiting");
  if (dryOnly) return;
  if ((await typed("\nType yes to let it decide by itself from now on (anything else stops): ")).toLowerCase() !== "yes") return console.log("Stopped. Nothing was signed.");
  const live = reviewer({ site, pair, onchain });
  console.log("\nRunning. It looks at the queue every minute. Close this window to stop it.\n");
  for (;;) {
    try { await live.pass(); } catch (e) { console.log(new Date().toISOString().slice(11, 19) + "  " + e.message); }
    await new Promise((go) => setTimeout(go, 60_000));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch((e) => { console.error("\n" + e.message); process.exitCode = 1; });
