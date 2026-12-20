// "Who is asking": a wallet signs a short text with the time in it; the server checks the Ed25519
// signature against the address. Nothing is stored and there is no server secret.

import { createPublicKey, verify } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { NAME, TAG, fail } from "./config.mjs";

export const HOURS = 12;
export const textToSign = (address, time) => `${NAME} sign-in\nwallet: ${address}\ntime: ${time}\n${TAG}:hello`;

const SPKI = Buffer.from("302a300506032b6570032100", "hex");

export function whoSigned(headers, now = Date.now()) {
  const address = String(headers["x-wallet"] || ""), time = String(headers["x-time"] || ""), signature = String(headers["x-signature"] || "");
  if (!address || !time || !signature) throw fail(401, "sign-in", "Sign in with your wallet first.");
  let raw;
  try { raw = new PublicKey(address).toBuffer(); } catch { throw fail(401, "sign-in", "That wallet address is not valid."); }
  const at = Date.parse(time);
  if (!Number.isFinite(at) || at > now + 5 * 60_000 || now - at > HOURS * 3_600_000) throw fail(401, "sign-in-old", "Your sign-in is too old. Sign in again.");
  let ok = false;
  try {
    const sig = Buffer.from(signature, "base64");
    ok = sig.length === 64 && verify(null, Buffer.from(textToSign(address, time), "utf8"), createPublicKey({ key: Buffer.concat([SPKI, raw]), format: "der", type: "spki" }), sig);
  } catch { ok = false; }
  if (!ok) throw fail(401, "sign-in", "That signature does not match the wallet.");
  return address;
}
