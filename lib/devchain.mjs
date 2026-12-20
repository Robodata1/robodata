// Local runs only (`--dev`): transactions are built and simulated against the real chain, but "send"
// writes to a ledger in memory instead of Solana. The hosted server never loads this file.

import { createHash, randomBytes } from "node:crypto";
import { PublicKey, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import { TAG, fail } from "./config.mjs";
import { escrowOf, stakeOf, stakeMemo } from "./solana.mjs";

export function devChain(real) {
  const held = new Map(), receipts = new Map(), touched = new Map(), plans = new Map();
  const print = (tx) => createHash("sha256").update(tx.message.serialize()).digest("hex");
  const plan = (built, effects) => { plans.set(print(built.tx), effects); return built; };
  const add = (address, lamports) => held.set(String(address), (held.get(String(address)) || 0) + lamports);

  return {
    ...real,
    local: true,
    balance: async (address) => held.get(String(address)) || 0,
    balances: async (addresses) => addresses.map((a) => held.get(String(a)) || 0),
    history: async (address, limit = 12) => (touched.get(String(address)) || []).slice(-limit).reverse(),
    receipt: async (signature) => receipts.get(String(signature)) || null,

    // The task and submission accounts are empty on the real chain, so the simulated copy fills them first.
    async simulate(built) {
      if (!built.fill.length) return real.simulate(built);
      const payer = new PublicKey(built.payer);
      const filled = await real.pack(built.payer, [...built.fill.map((f) => SystemProgram.transfer({ fromPubkey: payer, toPubkey: new PublicKey(f.to), lamports: f.lamports })), ...built.instructions], { tables: built.tables });
      return real.simulate(filled);
    },

    fundTask: async (a) => plan(await real.fundTask(a), { memos: [`${TAG}:task:${a.taskId}`], signers: [a.poster], moves: [[escrowOf(a.reviewer, a.taskId).toBase58(), a.lamports]] }),
    stakeSubmission: async (a) => plan(await real.stakeSubmission(a), { memos: [stakeMemo(a.submissionId, a.sha256, a.stock)], signers: [a.contributor], moves: [[stakeOf(a.reviewer, a.submissionId).toBase58(), a.lamports]] }),
    paySubmission: async (a) => plan(await real.paySubmission(a), {
      memos: [`${TAG}:paid:${a.submissionId}`], signers: [a.reviewer],
      moves: [[escrowOf(a.reviewer, a.taskId).toBase58(), -a.reward], [stakeOf(a.reviewer, a.submissionId).toBase58(), -a.stake]],
      tokenGains: a.expect ? [{ owner: a.contributor, mint: a.expect.mint, amount: String(a.expect.units) }] : [],
    }),
    moveStake: async (a) => plan(await real.moveStake(a), { memos: [`${TAG}:${a.word}:${a.submissionId}`], signers: [a.reviewer], moves: [[stakeOf(a.reviewer, a.submissionId).toBase58(), -a.stake]] }),
    refundTask: async (a) => plan(await real.refundTask(a), { memos: [`${TAG}:refund:${a.taskId}`], signers: [a.reviewer], moves: [[escrowOf(a.reviewer, a.taskId).toBase58(), -a.lamports]] }),

    async send(base64) {
      let tx;
      try { tx = VersionedTransaction.deserialize(Buffer.from(String(base64), "base64")); } catch { throw fail(400, "bad-transaction", "That is not a signed Solana transaction."); }
      const effects = plans.get(print(tx));
      if (!effects) throw fail(422, "refused", "The local ledger only takes transactions this server built.");
      for (const [address, lamports] of effects.moves) if ((held.get(address) || 0) + lamports < 0) throw fail(422, "refused", "The local ledger refused: that account does not hold enough.");
      const signature = new PublicKey(randomBytes(32)).toBase58() + new PublicKey(randomBytes(32)).toBase58();
      for (const [address, lamports] of effects.moves) { add(address, lamports); touched.set(address, [...(touched.get(address) || []), signature]); }
      receipts.set(signature, { signature, ok: true, slot: 0, time: Date.now(), memos: effects.memos, signers: effects.signers, tokenGains: effects.tokenGains || [], lamports: Object.fromEntries(effects.moves) });
      return signature;
    },
  };
}
