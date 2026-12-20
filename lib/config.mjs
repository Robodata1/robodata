// The few values everything else reads. The name is written here once.

export const NAME = "Robodata";
// Prefix of every memo the market writes on Solana, and of the text a wallet signs to prove who it is.
export const TAG = "robodata";
export const CLUSTER = "mainnet-beta";

export const SOL = 1_000_000_000;
export const RULES = {
  rewardMin: 10_000_000,        // 0.01 SOL per approved submission
  rewardMax: 50 * SOL,
  slotsMax: 200,
  submissionBytesMin: 10,
  submissionBytesMax: 48 * 1024 * 1024,
  partBytes: 3 * 1024 * 1024,   // a submission travels in pieces of this size
  draftMinutes: 120,            // an unfunded task or an unstaked submission is forgotten after this
  waitingPerSlot: 3,            // submissions that may wait for review, per paid place left
};
// The stake a contributor puts on a submission: 5% of the reward, never under 0.002 SOL, never over 0.05 SOL.
export const stakeFor = (reward) => Math.min(50_000_000, Math.max(2_000_000, Math.round(reward * 0.05)));

// What a submission may be: work made on a computer, handed in as one file. Pages and programs that a
// browser or a system would run by themselves (html, svg, exe) are left out on purpose, and so is video:
// this market takes work that was built, not footage.
export const FILE_TYPES = {
  archive: ["zip"],
  data: ["json", "jsonl", "csv", "txt", "md", "yaml", "yml"],
  code: ["py", "ipynb", "js", "ts"],
  simulation: ["urdf", "xml", "sdf", "glb"],
  image: ["png", "jpg", "jpeg"],
  document: ["pdf"],
};
export const kindOf = (ext) => Object.keys(FILE_TYPES).find((k) => FILE_TYPES[k].includes(ext)) || "";

export const fail = (status, code, message, more) => Object.assign(new Error(message), { status, code, ...(more ? { more } : {}) });
