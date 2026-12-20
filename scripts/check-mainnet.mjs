// Builds the market's real transactions against Solana mainnet and Raydium and simulates them. Sends nothing.
//   node scripts/check-mainnet.mjs
// The reviewer, poster and contributor here are public addresses that hold SOL; nobody signs.

import { SystemProgram, PublicKey } from "@solana/web3.js";
import { chain, escrowOf, memo } from "../lib/solana.mjs";
import { devChain } from "../lib/devchain.mjs";
import { raydium } from "../lib/raydium.mjs";
import { STOCKS } from "../lib/stocks.mjs";
import { SOL, stakeFor } from "../lib/config.mjs";

const endpoints = (process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com,https://solana-rpc.publicnode.com").split(",");
const real = chain({ endpoints }), sol = devChain(real), ray = raydium();
const reviewer = process.env.CHECK_REVIEWER || "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const poster = process.env.CHECK_POSTER || "AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2";
const contributor = process.env.CHECK_CONTRIBUTOR || "FWznbcNXWQuHTawe9RxvQ2LdCENssh12dsznf4RiouN5";
const fresh = process.env.CHECK_FRESH || "7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj";
let bad = 0;
const step = async (name, run) => {
  try { const note = await run(); console.log("ok   " + name + (note ? "  " + note : "")); }
  catch (e) { bad++; console.log("FAIL " + name + "  " + String(e.message || e).slice(0, 400)); }
};
const pass = async (built) => { const sim = await sol.simulate(built); if (!sim.ok) throw new Error(sim.error + " " + sim.logs.join(" | ")); return sim; };

const taskId = Date.now().toString(36).slice(-8).padStart(8, "0"), submissionId = taskId + "-a1b2c3";
const reward = Math.round(0.05 * SOL), stake = stakeFor(reward);

await step("fund a task (3 submissions)", async () => {
  const built = await sol.fundTask({ reviewer, taskId, poster, lamports: reward * 3 });
  const sim = await pass(built);
  return "task account " + escrowOf(reviewer, taskId).toBase58() + " · " + sim.units + " units";
});
await step("stake on a submission", async () => { await pass(await sol.stakeSubmission({ reviewer, submissionId, contributor, lamports: stake, sha256: "ab".repeat(32) })); return (stake / SOL) + " SOL"; });

for (const stock of STOCKS) {
  await step("pay a submission in " + stock.symbol, async () => {
    const plan = await sol.payoutPlan({ mint: stock.mint, contributor, reward });
    const quoted = await ray.quote({ mint: stock.mint, lamports: plan.swapIn });
    const swap = await ray.swap(sol.ask, { quoted, wallet: reviewer, outputAccount: plan.account.address.toBase58() });
    const built = await sol.paySubmission({ reviewer, taskId, submissionId, contributor, reward, stake, plan, swap });
    const sim = await pass(built);
    return (plan.swapIn / SOL) + " SOL -> " + (Number(quoted.out) / 10 ** stock.decimals) + " " + stock.symbol + " · " + quoted.pools.length + " pool(s) · " + sim.units + " units · " + Buffer.from(built.transaction, "base64").length + " bytes";
  });
}

await step("pay a wallet that never held the stock (its token account is opened from the reward)", async () => {
  const stock = STOCKS[0];
  const plan = await sol.payoutPlan({ mint: stock.mint, contributor: fresh, reward });
  if (!plan.opens) return "skipped: that address already has the account";
  const quoted = await ray.quote({ mint: stock.mint, lamports: plan.swapIn });
  const swap = await ray.swap(sol.ask, { quoted, wallet: reviewer, outputAccount: plan.account.address.toBase58() });
  const sim = await pass(await sol.paySubmission({ reviewer, taskId, submissionId, contributor: fresh, reward, stake, plan, swap }));
  return "account rent " + (plan.rent / SOL) + " SOL · " + sim.units + " units";
});

await step("reject a submission (stake to the poster)", async () => { await pass(await sol.moveStake({ reviewer, submissionId, to: poster, stake, word: "rejected" })); });
await step("return a submission (stake back)", async () => { await pass(await sol.moveStake({ reviewer, submissionId, to: contributor, stake, word: "returned" })); });
await step("refund a task", async () => { await pass(await sol.refundTask({ reviewer, taskId, poster, lamports: reward * 2 })); });

await step("nobody but the reviewer can move a task account", async () => {
  const escrow = escrowOf(reviewer, taskId), thief = new PublicKey(contributor);
  const steal = SystemProgram.transfer({ fromPubkey: escrow, basePubkey: thief, toPubkey: thief, lamports: reward, seed: "task:" + taskId, programId: SystemProgram.programId });
  const built = await real.pack(contributor, [SystemProgram.transfer({ fromPubkey: thief, toPubkey: escrow, lamports: reward }), steal, memo("check")]);
  const sim = await real.simulate(built);
  if (sim.ok) throw new Error("it went through");
  return "refused by the System Program: " + sim.error;
});

await step("read real transactions back (history, memos, signers, token movements)", async () => {
  const pool = "38rXq2BuwdNcfnwydw6S2srpNK9N4gVzf39f69suPMsF";
  const signatures = await real.history(pool, 6);
  if (!signatures.length) throw new Error("no history");
  let read = 0, gains = 0;
  for (const signature of signatures.slice(0, 4)) { const r = await real.receipt(signature); if (r && r.ok && r.signers.length) { read++; gains += r.tokenGains.length; } }
  if (read < 3) throw new Error("only " + read + " of 4 read");
  return read + " of 4 read · " + gains + " token movements seen";
});

console.log(bad ? "\n" + bad + " check(s) failed" : "\nall checks passed, nothing was sent");
process.exit(bad ? 1 : 0);
