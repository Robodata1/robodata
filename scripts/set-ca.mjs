// Writes the token's contract address into the site's links, after reading it on Solana.
//   node scripts/set-ca.mjs <mint address>          check it, then write it
//   node scripts/set-ca.mjs <mint address> --dry    check only
//   node scripts/set-ca.mjs --clear                 take it off the site
// The site then shows it in the bar, next to the X and GitHub icons. Rebuild and send the site afterwards.
import { readFileSync, writeFileSync } from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";

const file = new URL("../site/links.json", import.meta.url);
const links = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2), dry = args.includes("--dry");
const save = () => writeFileSync(file, "{ " + Object.entries(links).map(([k, v]) => JSON.stringify(k) + ": " + JSON.stringify(v)).join(", ") + " }\n");

if (args.includes("--clear")) { links.ca = ""; save(); console.log("Contract address removed from the site's links."); process.exit(0); }
const given = args.find((a) => !a.startsWith("--"));
if (!given) { console.error("Give the token's mint address."); process.exit(1); }
let mint;
try { mint = new PublicKey(given); } catch { console.error("This is not a Solana address."); process.exit(1); }

const PROGRAMS = { TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "Token", TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: "Token-2022" };
const endpoints = (process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com,https://solana-rpc.publicnode.com").split(",");
let info = null, last = new Error("no endpoint");
for (const url of endpoints) {
  try { info = (await new Connection(url, "confirmed").getParsedAccountInfo(mint)).value; last = null; break; } catch (e) { last = e; }
}
if (last) { console.error("Solana did not answer: " + String(last.message).slice(0, 200)); process.exit(1); }
const parsed = info && info.data && info.data.parsed;
if (!info || !PROGRAMS[info.owner.toBase58()] || !parsed || parsed.type !== "mint") { console.error("This address is not a token mint on Solana mainnet. Nothing was written."); process.exit(1); }
const m = parsed.info;
console.log("Token mint  " + mint.toBase58());
console.log("Program     " + PROGRAMS[info.owner.toBase58()]);
console.log("Supply      " + (Number(m.supply) / 10 ** m.decimals).toLocaleString("en-US") + "  (" + m.decimals + " decimals)");
console.log("Can mint    " + (m.mintAuthority || "nobody"));
console.log("Can freeze  " + (m.freezeAuthority || "nobody"));
if (dry) { console.log("Checked only, nothing was written."); process.exit(0); }
links.ca = mint.toBase58(); save();
console.log("Written to site/links.json. Now: node scripts/deploy.mjs, then send the site.");
