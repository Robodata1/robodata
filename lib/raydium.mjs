// Raydium: what a reward in SOL buys of a tokenized stock right now, and the instructions of that swap.
// The route comes from Raydium's own trade API and only crosses Raydium pools.

import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

export const WSOL = "So11111111111111111111111111111111111111112";
const HOST = "https://transaction-v1.raydium.io";
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

export function raydium({ fetcher = fetch, host = HOST, slippageBps = 100, hold = 8000 } = {}) {
  const kept = new Map();

  async function call(path, init) {
    let last;
    for (let turn = 0; turn < 3; turn++) {
      try {
        const r = await fetcher(host + path, { ...init, signal: AbortSignal.timeout(12000) });
        const body = await r.json().catch(() => null);
        if (r.ok && body && body.success) return body;
        last = (body && body.msg) || ("status " + r.status);
        if (body && /ROUTE_NOT_FOUND|INSUFFICIENT|NOT_FOUND/i.test(String(body.msg))) break;
      } catch (e) { last = e.message; }
      await new Promise((go) => setTimeout(go, 300 * (turn + 1)));
    }
    throw fail(502, "raydium-away", "Raydium did not give a route. Try again in a moment. (" + String(last).slice(0, 100) + ")");
  }

  // The full answer is kept: the transaction request needs it back unchanged.
  async function quote({ mint, lamports, fresh = false }) {
    const id = mint + ":" + lamports, had = kept.get(id);
    if (!fresh && had && Date.now() - had.at < hold) return had.value;
    const answer = await call(`/compute/swap-base-in?inputMint=${WSOL}&outputMint=${mint}&amount=${lamports}&slippageBps=${slippageBps}&txVersion=V0`);
    const d = answer.data;
    const value = {
      in: String(d.inputAmount), out: String(d.outputAmount), least: String(d.otherAmountThreshold),
      impact: Number(d.priceImpactPct) || 0, slippageBps,
      pools: d.routePlan.map((hop) => ({ pool: hop.poolId, from: hop.inputMint, to: hop.outputMint })),
      answer,
    };
    kept.set(id, { at: Date.now(), value });
    if (kept.size > 400) kept.delete(kept.keys().next().value);
    return value;
  }

  // The instructions of the swap, with the bought stock sent straight to `outputAccount`.
  async function swap(connectionAsk, { quoted, wallet, outputAccount, priority = 20000 }) {
    const body = await call("/transaction/swap-base-in", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        computeUnitPriceMicroLamports: String(priority), swapResponse: quoted.answer, txVersion: "V0",
        wallet: String(wallet), wrapSol: true, unwrapSol: false, outputAccount: String(outputAccount),
      }),
    });
    const list = body.data || [];
    if (list.length !== 1) throw fail(422, "route-too-long", "The route to this stock takes more than one transaction. Pick another stock.");
    const tx = VersionedTransaction.deserialize(Buffer.from(list[0].transaction, "base64"));
    const tables = [];
    for (const lookup of tx.message.addressTableLookups || []) {
      const got = await connectionAsk((c) => c.getAddressLookupTable(lookup.accountKey));
      if (!got.value) throw fail(502, "raydium-away", "A lookup table of the route is missing.");
      tables.push(got.value);
    }
    const message = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: tables });
    if (!message.payerKey.equals(new PublicKey(wallet))) throw fail(502, "raydium-away", "Raydium built the swap for another wallet.");
    return { instructions: message.instructions, tables };
  }

  return { quote, swap };
}
