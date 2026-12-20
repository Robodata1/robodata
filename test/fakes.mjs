// A chain and a Raydium that live in memory, for tests that must not touch the network.
import { PublicKey, Keypair } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { chain, memo } from "../lib/solana.mjs";
import { devChain } from "../lib/devchain.mjs";

export function offlineChain() {
  const stub = {
    getLatestBlockhash: async () => ({ blockhash: new PublicKey(Buffer.alloc(32, 7)).toBase58(), lastValidBlockHeight: 1 }),
    simulateTransaction: async () => ({ value: { err: null, unitsConsumed: 1234, logs: [] } }),
  };
  const real = chain({ endpoints: ["http://127.0.0.1:1"], connections: [stub] });
  real.tokenAccount = async (mint, owner) => {
    const mintKey = new PublicKey(mint);
    return { address: getAssociatedTokenAddressSync(mintKey, new PublicKey(owner), true, TOKEN_2022_PROGRAM_ID), program: TOKEN_2022_PROGRAM_ID, mintKey, exists: true, rent: 0 };
  };
  return devChain(real);
}
export const offlineRaydium = () => ({
  quote: async ({ mint, lamports }) => ({ in: String(lamports), out: String(Math.round(lamports / 25)), least: String(Math.round(lamports / 25.3)), impact: 0, slippageBps: 100, pools: [{ pool: "pool", from: "SOL", to: mint }], answer: {} }),
  swap: async () => ({ instructions: [memo("swap happens here")], tables: [] }),
});
export const wallet = () => Keypair.generate();
