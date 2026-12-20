// Solana: addresses, the transactions of the market, simulation, relay and receipts.
// Nothing here holds a key. Every transaction leaves unsigned and is signed in a wallet.

import { createHash } from "node:crypto";
import {
  Connection, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage,
  VersionedTransaction, ComputeBudgetProgram,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction, getMint, getAccountLenForMint,
} from "@solana/spl-token";
import { TAG, fail } from "./config.mjs";

export const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const SYSTEM = SystemProgram.programId;
// What a payout keeps back from the reward for the network fee (5,000 base + 6,400 priority),
// so the reviewer wallet neither pays for payouts nor earns from them.
export const NETWORK_FEE = 12_000;
const UNITS = 320_000, UNIT_PRICE = 20_000;
// The smallest balance a plain account may hold: rewards and stakes cannot go below it.
export const RENT_FLOOR = 890_880;

export function key(text, what = "address") {
  try { const k = new PublicKey(String(text)); if (k.toBase58() !== String(text)) throw 0; return k; }
  catch { throw fail(400, "bad-address", "That " + what + " is not a Solana address."); }
}

// Every task and every submission has its own plain account. Its address comes from the reviewer's public key
// and the id (the System Program's "create with seed" rule: SHA-256 of base key, seed text, owner program),
// so anyone can recompute it, and only the reviewer's signature can move what it holds.
export const taskSeed = (taskId) => "task:" + taskId;
export const submissionSeed = (submissionId) => "submission:" + submissionId;
// What a stake writes on chain: the submission, the SHA-256 of the work, and the stock its author chose.
export const stakeMemo = (submissionId, sha256, stock) => `${TAG}:submission:${submissionId}:${sha256}` + (stock ? ":" + stock : "");
export const withSeed = (base, seed) => new PublicKey(createHash("sha256").update(key(base).toBuffer()).update(Buffer.from(seed, "utf8")).update(SYSTEM.toBuffer()).digest());
export const escrowOf = (reviewer, taskId) => withSeed(reviewer, taskSeed(taskId));
export const stakeOf = (reviewer, submissionId) => withSeed(reviewer, submissionSeed(submissionId));

export const memo = (text) => new TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from(text, "utf8") });
const fromSeed = (reviewer, account, seed, to, lamports) => SystemProgram.transfer({
  fromPubkey: account, basePubkey: key(reviewer), toPubkey: key(to), lamports, seed, programId: SYSTEM,
});
const isBudget = (ix) => ix.programId.equals(ComputeBudgetProgram.programId);

// The memos of a transaction, read from its bytes. The relay only carries the market's own.
export function memosOf(base64) {
  let tx;
  try { tx = VersionedTransaction.deserialize(Buffer.from(String(base64), "base64")); }
  catch { throw fail(400, "bad-transaction", "That is not a Solana transaction."); }
  const keys = tx.message.staticAccountKeys;
  return tx.message.compiledInstructions.filter((ix) => keys[ix.programIdIndex] && keys[ix.programIdIndex].equals(MEMO)).map((ix) => Buffer.from(ix.data).toString("utf8"));
}

export function chain({ endpoints, commitment = "confirmed", connections = null }) {
  const list = connections || endpoints.map((url) => new Connection(url, { commitment, disableRetryOnRateLimit: true }));
  let first = 0;
  // Public endpoints refuse often: each read walks the list and remembers the one that answered.
  async function ask(run) {
    let last;
    for (let turn = 0; turn < list.length * 2; turn++) {
      const at = (first + turn) % list.length;
      try { const out = await run(list[at]); first = at; return out; }
      catch (e) {
        if (e && e.status && e.code) throw e;
        last = e;
        if (turn >= list.length - 1) await new Promise((go) => setTimeout(go, 350));
      }
    }
    throw fail(502, "solana-away", "Solana did not answer. Try again in a moment.", String(last && last.message || last).slice(0, 160));
  }

  const balance = (address) => ask((c) => c.getBalance(key(address)));
  async function balances(addresses) {
    const out = [];
    for (let i = 0; i < addresses.length; i += 90) {
      const part = await ask((c) => c.getMultipleAccountsInfo(addresses.slice(i, i + 90).map((a) => key(a))));
      for (const info of part) out.push(info ? info.lamports : 0);
    }
    return out;
  }

  async function pack(payer, instructions, { tables = [], fill = [] } = {}) {
    const { blockhash } = await ask((c) => c.getLatestBlockhash());
    const message = new TransactionMessage({ payerKey: key(payer), recentBlockhash: blockhash, instructions }).compileToV0Message(tables);
    const tx = new VersionedTransaction(message);
    const bytes = tx.serialize();
    if (bytes.length > 1232) throw fail(422, "too-large", "This payout does not fit in one transaction. Pick another stock.");
    return { tx, transaction: Buffer.from(bytes).toString("base64"), payer: key(payer).toBase58(), instructions, tables, fill };
  }

  async function simulate(built) {
    const r = await ask((c) => c.simulateTransaction(built.tx, { sigVerify: false, replaceRecentBlockhash: true }));
    const v = r.value;
    return { ok: !v.err, error: v.err ? JSON.stringify(v.err) : null, units: v.unitsConsumed || 0, logs: (v.logs || []).slice(-8) };
  }

  // 1. The poster locks the whole reward in the task's account.
  async function fundTask({ reviewer, taskId, poster, lamports }) {
    const escrow = escrowOf(reviewer, taskId);
    return pack(poster, [
      SystemProgram.transfer({ fromPubkey: key(poster), toPubkey: escrow, lamports }),
      memo(`${TAG}:task:${taskId}`),
    ]);
  }

  // 2. The contributor stakes on a submission. The submission's SHA-256 and the stock the contributor
  //    wants to be paid in are written in the same transaction.
  async function stakeSubmission({ reviewer, submissionId, contributor, lamports, sha256, stock }) {
    return pack(contributor, [
      SystemProgram.transfer({ fromPubkey: key(contributor), toPubkey: stakeOf(reviewer, submissionId), lamports }),
      memo(stakeMemo(submissionId, sha256, stock)),
    ]);
  }

  async function tokenAccount(mint, owner) {
    const mintKey = key(mint, "token");
    const info = await ask((c) => c.getAccountInfo(mintKey));
    if (!info) throw fail(404, "no-token", "That stock token does not exist on Solana.");
    const program = info.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
    const address = getAssociatedTokenAddressSync(mintKey, key(owner), true, program);
    const there = await ask((c) => c.getAccountInfo(address));
    let rent = 0;
    if (!there) {
      const parsed = await ask((c) => getMint(c, mintKey, undefined, program));
      rent = await ask((c) => c.getMinimumBalanceForRentExemption(getAccountLenForMint(parsed)));
    }
    return { address, program, mintKey, exists: !!there, rent };
  }

  // What part of a reward reaches the swap: the reward, less the network fee, less the rent of the
  // contributor's token account the first time they are paid in that stock.
  async function payoutPlan({ mint, contributor, reward }) {
    const account = await api.tokenAccount(mint, contributor);
    const swapIn = reward - NETWORK_FEE - account.rent;
    if (swapIn < 1_000_000) throw fail(422, "reward-too-small", "The reward is too small to cover the token account it has to open.");
    return { account, swapIn, opens: !account.exists, rent: account.rent };
  }

  // 3. Approval, one transaction signed by the reviewer: the reward leaves the task's account, is swapped
  // on Raydium into the stock, lands in the contributor's wallet, and the stake goes back to them.
  async function paySubmission({ reviewer, taskId, submissionId, contributor, reward, stake, plan, swap }) {
    const escrow = escrowOf(reviewer, taskId), stakeAt = stakeOf(reviewer, submissionId);
    const instructions = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: UNITS }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: UNIT_PRICE }),
      fromSeed(reviewer, escrow, taskSeed(taskId), reviewer, reward),
      createAssociatedTokenAccountIdempotentInstruction(key(reviewer), plan.account.address, key(contributor), plan.account.mintKey, plan.account.program),
      ...swap.instructions.filter((ix) => !isBudget(ix)),
      ...(stake > 0 ? [fromSeed(reviewer, stakeAt, submissionSeed(submissionId), contributor, stake)] : []),
      memo(`${TAG}:paid:${submissionId}`),
    ];
    return pack(reviewer, instructions, { tables: swap.tables, fill: [{ to: escrow, lamports: reward }, ...(stake > 0 ? [{ to: stakeAt, lamports: stake }] : [])] });
  }

  // 4. The stake leaves the submission's account: to the poster when the submission is rejected, back to the
  // contributor when the submission is returned unjudged.
  async function moveStake({ reviewer, submissionId, to, stake, word }) {
    const stakeAt = stakeOf(reviewer, submissionId);
    return pack(reviewer, [
      ...(stake > 0 ? [fromSeed(reviewer, stakeAt, submissionSeed(submissionId), to, stake)] : []),
      memo(`${TAG}:${word}:${submissionId}`),
    ], { fill: stake > 0 ? [{ to: stakeAt, lamports: stake }] : [] });
  }

  // 5. Closing a task: whatever is left in its account goes back to the poster.
  async function refundTask({ reviewer, taskId, poster, lamports }) {
    const escrow = escrowOf(reviewer, taskId);
    return pack(reviewer, [
      ...(lamports > 0 ? [fromSeed(reviewer, escrow, taskSeed(taskId), poster, lamports)] : []),
      memo(`${TAG}:refund:${taskId}`),
    ], { fill: lamports > 0 ? [{ to: escrow, lamports }] : [] });
  }

  async function send(base64) {
    const raw = Buffer.from(String(base64), "base64");
    try { VersionedTransaction.deserialize(raw); } catch { throw fail(400, "bad-transaction", "That is not a signed Solana transaction."); }
    return ask((c) => c.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 }).catch((e) => {
      throw fail(422, "refused", "Solana refused the transaction: " + String(e.message || e).split("\n")[0].replace(/^.*?failed to send transaction: /i, "").slice(0, 200));
    }));
  }

  const history = (address, limit = 12) => ask((c) => c.getSignaturesForAddress(key(address), { limit })).then((rows) => rows.filter((r) => !r.err).map((r) => r.signature));

  // Reads a confirmed transaction back: did it succeed, which memos it carries, who signed, what moved.
  async function receipt(signature) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(String(signature))) throw fail(400, "bad-signature", "That is not a transaction signature.");
    // Solana now carries three transaction formats (legacy, 0 and 1): ask for all of them.
    const t = await ask((c) => c.getParsedTransaction(signature, { maxSupportedTransactionVersion: 1, commitment: "confirmed" }));
    if (!t || !t.meta) return null;
    const all = [...t.transaction.message.instructions, ...(t.meta.innerInstructions || []).flatMap((g) => g.instructions)];
    const memos = all.filter((ix) => ix.programId && ix.programId.equals(MEMO)).map((ix) => typeof ix.parsed === "string" ? ix.parsed : "");
    const keys = t.transaction.message.accountKeys;
    const side = (name) => new Map((t.meta[name] || []).map((b) => [b.accountIndex, b]));
    const before = side("preTokenBalances"), after = side("postTokenBalances"), tokenGains = [];
    for (const [index, b] of after) {
      const was = before.get(index);
      const gain = BigInt(b.uiTokenAmount.amount) - BigInt(was ? was.uiTokenAmount.amount : 0);
      if (gain > 0n) tokenGains.push({ owner: b.owner, mint: b.mint, amount: gain.toString() });
    }
    return {
      signature, ok: !t.meta.err, slot: t.slot, time: t.blockTime ? t.blockTime * 1000 : null, memos,
      signers: keys.filter((k) => k.signer).map((k) => k.pubkey.toBase58()), tokenGains,
      lamports: Object.fromEntries(keys.map((k, i) => [k.pubkey.toBase58(), (t.meta.postBalances[i] || 0) - (t.meta.preBalances[i] || 0)]).filter(([, change]) => change !== 0)),
    };
  }

  const api = { ask, balance, balances, pack, simulate, fundTask, stakeSubmission, tokenAccount, payoutPlan, paySubmission, moveStake, refundTask, send, history, receipt };
  return api;
}
