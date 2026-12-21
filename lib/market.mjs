// The market itself: tasks, submissions, review, payout, export.
// A record only ever moves forward because Solana shows that the matching transaction happened:
// the server builds unsigned transactions, wallets sign them, and every step is read back from the chain.

import { createHash, randomBytes } from "node:crypto";
import { RULES, TAG, SOL, stakeFor, fail, FILE_TYPES, kindOf } from "./config.mjs";
import { inspect, readLink, linkFile, askGithub } from "./inspect.mjs";
import { load, save, amend } from "./store.mjs";
import { escrowOf, stakeOf, stakeMemo, key, NETWORK_FEE } from "./solana.mjs";
import { STOCKS, stockOf } from "./stocks.mjs";

const newId = (bytes) => BigInt("0x" + randomBytes(bytes).toString("hex")).toString(36).padStart(8, "0").slice(-8);
const text = (value, min, max, what) => {
  const s = String(value ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  if (s.length < min || s.length > max) throw fail(400, "bad-" + what, `The ${what} must be ${min} to ${max} characters.`);
  return s;
};
const whole = (value, min, max, what) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw fail(400, "bad-" + what, `The ${what} must be a whole number from ${min} to ${max}.`);
  return n;
};
const inSol = (lamports) => +(lamports / SOL).toFixed(9);
const TASK_ID = /^[a-z0-9]{8}$/, SUBMISSION_ID = /^[a-z0-9]{8}-[a-f0-9]{6}$/;
// The name a file keeps: its last part only, plain characters, a known ending.
function fileName(given) {
  const base = String(given || "").split(/[\\/]/).pop().normalize("NFKD").replace(/[^A-Za-z0-9._ -]/g, "_").replace(/\s+/g, " ").trim().slice(-80).replace(/^[. ]+/, "");
  const ext = base.includes(".") ? base.split(".").pop().toLowerCase() : "";
  if (!base || !kindOf(ext)) throw fail(400, "bad-type", "Send one file of a listed type: " + Object.values(FILE_TYPES).flat().join(", ") + ".");
  return { name: base, ext, kind: kindOf(ext) };
}

export function market({ store, sol, ray, reviewer, now = Date.now, publicBase = "", lookup = askGithub }) {
  // A market can run before its reviewer wallet is named: it reads and quotes, and locks nothing.
  const reviewerKey = reviewer ? key(reviewer, "reviewer address").toBase58() : "";
  const needReviewer = () => { if (!reviewerKey) throw fail(503, "no-reviewer", "This market has no reviewer wallet yet, so it cannot lock a reward. Tasks open as soon as the reviewer wallet is named."); };
  const taskAt = (id) => { if (!TASK_ID.test(String(id))) throw fail(404, "no-task", "No such task."); return `tasks/${id}.json`; };
  const submissionAt = (id) => { if (!SUBMISSION_ID.test(String(id))) throw fail(404, "no-submission", "No such submission."); return `submissions/${id.slice(0, 8)}/${id}.json`; };
  const partAt = (id, n) => `files/${id}/${String(n).padStart(3, "0")}.bin`;
  const fresh = (record) => now() - record.created < RULES.draftMinutes * 60_000;
  const seen = new Map();
  const remember = async (name, ms, make) => {
    const had = seen.get(name);
    if (had && now() - had.at < ms) return had.value;
    const value = await make();
    seen.set(name, { at: now(), value });
    return value;
  };
  const forget = () => seen.clear();

  // ---- what the outside sees ---------------------------------------------------------------------

  function taskView(t) {
    const stock = stockOf(t.stock);
    const left = Math.max(0, t.slots - t.paid);
    return {
      id: t.id, title: t.title, brief: t.brief, status: t.status,
      // Each contributor chooses the stock of their own payout. `stock` is the one used when they name none.
      payout: { chosenBy: "contributor", stocks: STOCKS.map((s) => s.symbol) },
      stock: { symbol: stock.symbol, name: stock.name, mint: stock.mint },
      reward: { lamports: t.reward, sol: inSol(t.reward) },
      stake: { lamports: t.stake, sol: inSol(t.stake) },
      places: { total: t.slots, paid: t.paid, waiting: t.waiting, left },
      locked: { lamports: t.status === "open" || t.status === "closing" ? left * t.reward : 0, sol: inSol(t.status === "open" || t.status === "closing" ? left * t.reward : 0) },
      poster: t.poster, reviewer: t.reviewer, escrow: t.escrow, created: t.created,
      ...(t.funded ? { funded: t.funded } : {}),
      ...(t.closed ? { closed: t.closed } : {}),
    };
  }
  function submissionView(c) {
    return {
      id: c.id, task: c.task, status: c.status, contributor: c.contributor,
      sha256: c.sha256, bytes: c.bytes, name: c.name, kind: c.kind,
      ...(c.stock ? { stock: c.stock } : {}),
      ...(c.agent ? { agent: c.agent } : {}),
      ...(c.report ? { checks: { passed: c.report.passed, ok: c.report.ok, of: c.report.of } } : {}),
      ...(c.checked ? { checked: c.checked } : {}),
      parts: { total: c.parts, received: c.received },
      stake: { lamports: c.stake, sol: inSol(c.stake), account: c.stakeAccount },
      created: c.created,
      ...(c.staked ? { staked: c.staked } : {}),
      ...(c.sealed ? { sealed: c.sealed } : {}),
      ...(c.decided ? { decided: c.decided } : {}),
    };
  }

  // ---- reading -----------------------------------------------------------------------------------

  async function taskRecord(id) {
    const got = await load(store, taskAt(id));
    if (!got) throw fail(404, "no-task", "No such task.");
    return got.value;
  }
  async function submissionRecord(id) {
    const got = await load(store, submissionAt(id));
    if (!got) throw fail(404, "no-submission", "No such submission.");
    return got.value;
  }
  const allTasks = () => remember("tasks", 4000, async () => {
    const names = await store.names("tasks");
    const rows = await Promise.all(names.map((n) => load(store, n).catch(() => null)));
    return rows.filter(Boolean).map((r) => r.value).filter((t) => t.status !== "draft").sort((a, b) => b.created - a.created);
  });
  const submissionsOf = (taskId) => remember("submissions:" + taskId, 3000, async () => {
    const names = await store.names("submissions/" + taskId);
    const rows = await Promise.all(names.map((n) => load(store, n).catch(() => null)));
    return rows.filter(Boolean).map((r) => r.value).filter((c) => c.status !== "draft").sort((a, b) => a.created - b.created);
  });

  async function listTasks({ status = "open" } = {}) {
    const tasks = await allTasks();
    const rank = { open: 0, closing: 1, closed: 2 };
    return tasks.filter((t) => status === "all" || t.status === status).sort((a, b) => rank[a.status] - rank[b.status] || b.created - a.created).map(taskView);
  }
  async function getTask(id) {
    const t = await taskRecord(id);
    if (t.status === "draft") return { task: taskView(t), submissions: [] };
    return { task: taskView(t), submissions: (await submissionsOf(id)).map(submissionView) };
  }
  async function getSubmission(id) {
    const c = await submissionRecord(id);
    return { submission: submissionView(c), task: taskView(await taskRecord(c.task)) };
  }

  // What a reward buys of the task's stock at this minute, on Raydium.
  async function worth(symbol, reward) {
    const stock = stockOf(symbol);
    try {
      const q = await remember("worth:" + stock.symbol + ":" + reward, 60_000, () => ray.quote({ mint: stock.mint, lamports: reward - NETWORK_FEE }));
      return { symbol: stock.symbol, amount: +(Number(q.out) / 10 ** stock.decimals).toFixed(8), units: q.out, pools: q.pools.length };
    } catch { return null; }
  }

  // A wallet's page lists what it sent and what it posted. A record that lacks one of the two lists
  // is read as an empty one.
  const lists = (p) => ({ submissions: p.submissions || [], tasks: p.tasks || [] });
  async function person(address) {
    const who = key(address).toBase58();
    const got = await load(store, `people/${who}.json`);
    const index = lists(got ? got.value : {});
    const submissions = (await Promise.all(index.submissions.slice(-60).map((id) => load(store, submissionAt(id)).catch(() => null)))).filter(Boolean).map((r) => r.value).filter((c) => c.status !== "draft" || fresh(c));
    const tasks = (await Promise.all(index.tasks.slice(-40).map((id) => load(store, taskAt(id)).catch(() => null)))).filter(Boolean).map((r) => r.value).filter((t) => t.status !== "draft" || fresh(t));
    const titles = new Map();
    for (const c of submissions) if (!titles.has(c.task)) { const t = await load(store, taskAt(c.task)).catch(() => null); titles.set(c.task, t ? t.value : null); }
    return {
      address: who,
      submissions: submissions.reverse().map((c) => ({ ...submissionView(c), taskTitle: titles.get(c.task) ? titles.get(c.task).title : "", stock: c.stock || (titles.get(c.task) ? titles.get(c.task).stock : "") })),
      tasks: tasks.reverse().map(taskView),
      earned: submissions.filter((c) => c.status === "paid" && c.decided && c.decided.amount).map((c) => ({ submission: c.id, symbol: c.decided.symbol, amount: c.decided.amount, signature: c.decided.signature })),
    };
  }
  const note = (address, kind, id) => amend(store, `people/${address}.json`, (kept) => { const p = lists(kept); return p[kind].includes(id) ? undefined : { ...p, [kind]: [...p[kind], id].slice(-400) }; }, { fresh: () => ({ submissions: [], tasks: [] }) });

  // ---- tasks -------------------------------------------------------------------------------------

  // The stock a record names, or the fallback when it names none. A name that is not listed is refused.
  function pick(given, fallback) {
    if (given === undefined || given === null || given === "") return stockOf(fallback);
    const stock = stockOf(String(given));
    if (!stock) throw fail(400, "bad-stock", "Pick one of the listed stocks: " + STOCKS.map((s) => s.symbol).join(", ") + ".");
    return stock;
  }
  const paidIn = (task, submission) => stockOf(submission.stock || task.stock);

  async function createTask(input) {
    const poster = key(input.poster, "wallet address").toBase58();
    needReviewer();
    // A task no longer fixes the stock: each contributor picks their own. One may still be named, as the
    // stock used for a contributor who names none.
    const stock = pick(input.stock, STOCKS[0].symbol);
    const reward = Math.round(Number(input.rewardSol) * SOL);
    if (!Number.isFinite(reward) || reward < RULES.rewardMin || reward > RULES.rewardMax) throw fail(400, "bad-reward", `The reward per submission must be from ${inSol(RULES.rewardMin)} to ${inSol(RULES.rewardMax)} SOL.`);
    const id = newId(6);
    const task = {
      id, status: "draft", created: now(),
      title: text(input.title, 4, 80, "title"), brief: text(input.brief, 20, 1200, "instructions"),
      stock: stock.symbol, mint: stock.mint, reward, stake: stakeFor(reward),
      slots: whole(input.places, 1, RULES.slotsMax, "number of submissions"),
      poster, reviewer: reviewerKey, escrow: escrowOf(reviewerKey, id).toBase58(),
      paid: 0, waiting: 0,
    };
    if (!(await save(store, taskAt(id), task, { expect: false }))) throw fail(503, "busy", "Try again.");
    await note(poster, "tasks", id);
    return { task: taskView(task), ...(await fundingOf(task)) };
  }
  async function fundingOf(task) {
    const total = task.reward * task.slots;
    const built = await sol.fundTask({ reviewer: task.reviewer, taskId: task.id, poster: task.poster, lamports: total });
    const check = await sol.simulate(built);
    return { pay: { lamports: total, sol: inSol(total), to: task.escrow, memo: `${TAG}:task:${task.id}` }, transaction: built.transaction, simulation: { ok: check.ok, ...(check.ok ? { units: check.units } : { error: check.error }) } };
  }
  async function fundTaskAgain(id) {
    const task = await taskRecord(id);
    if (task.status !== "draft") throw fail(409, "funded", "This task is already funded.");
    return { task: taskView(task), ...(await fundingOf(task)) };
  }

  // Finds, among the transactions of an account, the one that carries a given memo.
  async function findMemo(account, wanted, hint) {
    const tried = new Set();
    const look = async (signature) => {
      if (!signature || tried.has(signature)) return null;
      tried.add(signature);
      const r = await sol.receipt(signature).catch(() => null);
      return r && r.ok && r.memos.some((m) => wanted(m)) ? r : null;
    };
    const direct = await look(hint);
    if (direct) return direct;
    for (const signature of await sol.history(account, 10).catch(() => [])) { const r = await look(signature); if (r) return r; }
    return null;
  }

  async function recount(taskId) {
    seen.delete("submissions:" + taskId);
    const submissions = await submissionsOf(taskId);
    const paid = submissions.filter((c) => c.status === "paid"), paidIn = {};
    for (const c of paid) if (c.decided && c.decided.symbol) paidIn[c.decided.symbol] = (paidIn[c.decided.symbol] || 0) + 1;
    return { paid: paid.length, waiting: submissions.filter((c) => c.status === "staked" || c.status === "pending").length, paidIn, byAgents: submissions.filter((c) => c.agent && ["staked", "pending", "paid"].includes(c.status)).length };
  }

  async function syncTask(id, { signature } = {}) {
    let task = await taskRecord(id);
    if (task.status === "draft") {
      const held = await sol.balance(task.escrow);
      if (held >= task.reward * task.slots) {
        const r = await findMemo(task.escrow, (m) => m === `${TAG}:task:${id}`, signature);
        task = await amend(store, taskAt(id), (t) => (t.status !== "draft" ? undefined : { ...t, status: "open", funded: { lamports: held, time: r && r.time ? r.time : now(), ...(r ? { signature: r.signature, by: r.signers[0] } : {}) } }));
        forget();
      }
    } else if (task.status === "open" || task.status === "closing") {
      const counts = await recount(id);
      let closed = null;
      if (counts.paid >= task.slots) closed = { reason: "filled", time: now() };
      else if (task.status === "closing" && counts.waiting === 0) {
        const held = await sol.balance(task.escrow);
        if (held === 0) {
          const r = await findMemo(task.escrow, (m) => m === `${TAG}:refund:${id}`, signature);
          if (r && r.signers.includes(task.reviewer)) closed = { reason: "refunded", time: r.time || now(), signature: r.signature, lamports: (task.slots - counts.paid) * task.reward };
        }
      }
      task = await amend(store, taskAt(id), (t) => {
        if (t.status === "closed") return undefined;
        const next = { ...t, ...counts, ...(closed ? { status: "closed", closed } : {}) };
        return JSON.stringify(next) === JSON.stringify(t) ? undefined : next;
      });
      forget();
    } else if (task.status === "closed" && task.waiting > 0) {
      // the submissions left waiting when the task filled up are counted down as they are decided
      const counts = await recount(id);
      if (counts.waiting !== task.waiting) { await amend(store, taskAt(id), (t) => (t.waiting === counts.waiting ? undefined : { ...t, waiting: counts.waiting })); forget(); }
    }
    return getTask(id);
  }

  async function closeTask(id, who) {
    const task = await taskRecord(id);
    if (who !== task.poster && who !== task.reviewer) throw fail(403, "not-yours", "Only the wallet that posted this task can close it.");
    if (task.status !== "open") throw fail(409, "not-open", "This task is not open.");
    await amend(store, taskAt(id), (t) => (t.status === "open" ? { ...t, status: "closing", closing: { time: now(), by: who } } : undefined));
    forget();
    return getTask(id);
  }

  // ---- submissions -------------------------------------------------------------------------------------

  async function createSubmission(taskId, input) {
    const task = await taskRecord(taskId);
    if (task.status !== "open") throw fail(409, "not-open", "This task does not take submissions any more.");
    const contributor = key(input.contributor, "wallet address").toBase58();
    if (contributor === task.poster || contributor === task.reviewer) throw fail(403, "own-task", "The poster and the reviewer cannot send submissions to this task.");
    const stock = pick(input.stock, task.stock);
    // Work handed in by an AI agent says so, with a short name of its choosing. It is a label, not a proof.
    const agent = input.agent === undefined || input.agent === null || input.agent === "" ? "" : text(input.agent, 1, 40, "agent name").replace(/[^A-Za-z0-9 ._-]/g, "").trim();
    const sha256 = String(input.sha256 || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw fail(400, "bad-hash", "Send the SHA-256 of the submission, 64 hex characters.");
    // A submission is a file, or a link. A link is kept as a one-line file, so the same hash, stake and
    // upload apply to it; only the reviewer and its author can read it before it is approved.
    const link = input.link === undefined ? null : readLink(input.link);
    if (input.link !== undefined && !link) throw fail(400, "bad-link", "Give one plain https link, without a login, a port or spaces.");
    if (link && createHash("sha256").update(linkFile(link.href)).digest("hex") !== sha256) throw fail(400, "bad-hash", "For a link, the SHA-256 is the one of the address followed by a line break.", { address: link.href });
    const bytes = link ? Buffer.byteLength(linkFile(link.href)) : whole(input.bytes, RULES.submissionBytesMin, RULES.submissionBytesMax, "submission size in bytes");
    const file = link ? { name: "link.txt", kind: "link" } : fileName(input.name);
    const counts = await recount(taskId), left = task.slots - counts.paid;
    if (left <= 0) throw fail(409, "full", "Every paid place of this task is taken.");
    if (counts.waiting >= left * RULES.waitingPerSlot) throw fail(409, "queue-full", "Enough submissions are already waiting for review on this task. Come back later.");
    const mine = (await submissionsOf(taskId)).find((c) => c.contributor === contributor && ["staked", "pending", "paid"].includes(c.status));
    if (mine) throw fail(409, "already", "This wallet already has a submission on this task.", { submission: mine.id });
    const duplicate = (await submissionsOf(taskId)).find((c) => c.sha256 === sha256 && ["staked", "pending", "paid"].includes(c.status));
    if (duplicate) throw fail(409, "same-file", "This exact file was already sent to this task.");
    const id = taskId + "-" + randomBytes(3).toString("hex");
    const submission = {
      id, task: taskId, status: "draft", created: now(), contributor, sha256, bytes, name: file.name, kind: file.kind, stock: stock.symbol, ...(agent ? { agent } : {}),
      parts: Math.ceil(bytes / RULES.partBytes), received: 0,
      stake: task.stake, stakeAccount: stakeOf(task.reviewer, id).toBase58(),
    };
    if (!(await save(store, submissionAt(id), submission, { expect: false }))) throw fail(503, "busy", "Try again.");
    await note(contributor, "submissions", id);
    return { submission: submissionView(submission), task: taskView(task), ...(await stakingOf(task, submission)) };
  }
  async function stakingOf(task, submission) {
    const built = await sol.stakeSubmission({ reviewer: task.reviewer, submissionId: submission.id, contributor: submission.contributor, lamports: submission.stake, sha256: submission.sha256, stock: submission.stock });
    const check = await sol.simulate(built);
    return { pay: { lamports: submission.stake, sol: inSol(submission.stake), to: submission.stakeAccount, memo: stakeMemo(submission.id, submission.sha256, submission.stock) }, transaction: built.transaction, simulation: { ok: check.ok, ...(check.ok ? { units: check.units } : { error: check.error }) } };
  }
  async function stakeSubmissionAgain(id) {
    const submission = await submissionRecord(id);
    if (submission.status !== "draft") throw fail(409, "staked", "This submission is already staked.");
    const task = await taskRecord(submission.task);
    if (task.status !== "open") throw fail(409, "not-open", "This task does not take submissions any more.");
    return { submission: submissionView(submission), task: taskView(task), ...(await stakingOf(task, submission)) };
  }

  async function syncSubmission(id, { signature } = {}) {
    let submission = await submissionRecord(id);
    const task = await taskRecord(submission.task);
    if (submission.status === "draft") {
      if ((await sol.balance(submission.stakeAccount)) >= submission.stake) {
        const r = await findMemo(submission.stakeAccount, (m) => m === stakeMemo(id, submission.sha256, submission.stock), signature);
        if (r) {
          submission = await amend(store, submissionAt(id), (c) => (c.status !== "draft" ? undefined : { ...c, status: "staked", staked: { signature: r.signature, time: r.time || now(), by: r.signers[0] } }));
          await syncTask(submission.task).catch(() => {});
        }
      }
    } else if (submission.status === "staked" || submission.status === "pending") {
      const words = { paid: "paid", rejected: "rejected", returned: "returned" };
      const r = await findMemo(submission.stakeAccount, (m) => Object.keys(words).some((w) => m === `${TAG}:${w}:${id}`), signature);
      if (r && r.signers.includes(task.reviewer)) {
        const word = Object.keys(words).find((w) => r.memos.includes(`${TAG}:${w}:${id}`));
        const decided = { signature: r.signature, time: r.time || now(), ...(submission.review && submission.review.kind === word && submission.review.note ? { note: submission.review.note } : {}) };
        if (word === "paid") {
          const stock = paidIn(task, submission);
          const gain = r.tokenGains.find((g) => g.owner === submission.contributor && g.mint === stock.mint);
          Object.assign(decided, { symbol: stock.symbol, mint: stock.mint, reward: task.reward, ...(gain ? { units: gain.amount, amount: +(Number(gain.amount) / 10 ** stock.decimals).toFixed(8) } : {}) });
        }
        submission = await amend(store, submissionAt(id), (c) => (c.status !== "staked" && c.status !== "pending" ? undefined : { ...c, status: word, decided }));
        if (word !== "paid") for (let n = 0; n < submission.parts; n++) await store.remove(partAt(id, n));
        await syncTask(submission.task).catch(() => {});
      }
    }
    forget();
    return getSubmission(id);
  }

  // The submission travels in pieces. Only the staking wallet may send them, and only after the stake is on chain.
  async function putPart(id, n, bytes, who) {
    const submission = await submissionRecord(id);
    if (who !== submission.contributor) throw fail(403, "not-yours", "Only the wallet that staked on this submission can upload it.");
    if (submission.status !== "staked") throw fail(409, submission.status === "draft" ? "stake-first" : "sealed", submission.status === "draft" ? "Stake on the submission first." : "This submission is already uploaded.");
    const index = whole(n, 0, submission.parts - 1, "part number");
    const want = index < submission.parts - 1 ? RULES.partBytes : submission.bytes - RULES.partBytes * (submission.parts - 1);
    if (!Buffer.isBuffer(bytes) || bytes.length !== want) throw fail(400, "bad-part", `Part ${index} must be exactly ${want} bytes.`);
    await store.write(partAt(id, index), bytes);
    const have = (await store.names("files/" + id)).length;
    await amend(store, submissionAt(id), (c) => (c.status === "staked" && c.received !== have ? { ...c, received: have } : undefined));
    return { submission: id, part: index, received: have, total: submission.parts };
  }
  async function sealSubmission(id, who) {
    const submission = await submissionRecord(id);
    if (who !== submission.contributor) throw fail(403, "not-yours", "Only the wallet that staked on this submission can upload it.");
    if (submission.status === "pending") return getSubmission(id);
    if (submission.status !== "staked") throw fail(409, "stake-first", "Stake on the submission first.");
    const hash = createHash("sha256"), pieces = [];
    for (let n = 0; n < submission.parts; n++) {
      const part = await store.read(partAt(id, n));
      if (!part) throw fail(409, "missing-part", `Part ${n} of ${submission.parts} has not arrived.`, { part: n });
      hash.update(part.bytes); pieces.push(part.bytes);
    }
    if (hash.digest("hex") !== submission.sha256) {
      for (let n = 0; n < submission.parts; n++) await store.remove(partAt(id, n));
      await amend(store, submissionAt(id), (c) => ({ ...c, received: 0 }));
      throw fail(422, "hash-mismatch", "The uploaded file is not the one whose SHA-256 was staked on. Upload the same file again.");
    }
    // The automatic checks: does the file open, parse, hold something; does the repository exist.
    let report;
    if (submission.kind === "link") {
      const href = Buffer.concat(pieces).toString("utf8").trim(), read = readLink(href);
      report = inspect({ link: href, github: read && read.github ? await lookup(read.github).catch(() => null) : undefined });
    } else report = inspect({ name: submission.name, bytes: new Uint8Array(Buffer.concat(pieces)) });
    await amend(store, submissionAt(id), (c) => (c.status === "staked" ? { ...c, status: "pending", received: c.parts, sealed: { time: now() }, report } : undefined));
    forget();
    return getSubmission(id);
  }
  async function getPart(id, n, who) {
    const submission = await submissionRecord(id);
    const task = await taskRecord(submission.task);
    const allowed = who === task.reviewer || who === submission.contributor || (who === task.poster && submission.status === "paid");
    if (!allowed) throw fail(403, "not-yours", "Submissions open for the reviewer, for the wallet that sent them, and for the poster once they are approved.");
    const part = await store.read(partAt(id, whole(n, 0, submission.parts - 1, "part number")));
    if (!part) throw fail(404, "no-part", "That part is not stored.");
    return { bytes: part.bytes, name: submission.name };
  }

  // ---- review ------------------------------------------------------------------------------------

  async function queue() {
    // A task whose last place was just paid is closed, but a submission may still wait on it: it stays
    // in the queue until it is handed back or rejected, so that its stake is never left behind.
    const tasks = (await allTasks()).filter((t) => t.status === "open" || t.status === "closing" || t.waiting > 0);
    const rows = [];
    for (const t of tasks) for (const c of await submissionsOf(t.id)) if (c.status === "pending" || c.status === "staked") rows.push({ ...submissionView(c), taskTitle: t.title, stock: c.stock || t.stock, reward: { lamports: t.reward, sol: inSol(t.reward) }, poster: t.poster });
    return { ...(reviewerKey ? { reviewer: reviewerKey } : {}), submissions: rows.sort((a, b) => a.created - b.created), closing: tasks.filter((t) => t.status === "closing").map(taskView) };
  }

  const reviewerOnly = (who, task) => { if (who !== task.reviewer) throw fail(403, "not-reviewer", "Only the reviewer wallet can do this."); };

  // The reviewer marks a submission as checked. It is a note shown to everyone, so that a contributor
  // knows the work reached the reviewer. Nothing moves and nothing is written on chain: it is not a decision.
  async function markChecked(id, who) {
    const submission = await submissionRecord(id), task = await taskRecord(submission.task);
    reviewerOnly(who, task);
    if (submission.status !== "pending" && submission.status !== "staked") throw fail(409, "not-waiting", "This submission is not waiting for a decision.");
    if (submission.checked) return { submission: submissionView(submission) };
    const time = now();
    await amend(store, submissionAt(id), (c) => (c.checked ? undefined : { ...c, checked: time }));
    forget();
    return { submission: submissionView({ ...submission, checked: time }) };
  }

  async function decide(id, kind, who, { note: words } = {}) {
    const submission = await submissionRecord(id), task = await taskRecord(submission.task);
    reviewerOnly(who, task);
    if (!["pay", "reject", "return"].includes(kind)) throw fail(400, "bad-decision", "Choose pay, reject or return.");
    if (submission.status !== "pending" && !(submission.status === "staked" && kind !== "pay")) throw fail(409, "not-waiting", kind === "pay" ? "Only an uploaded submission can be paid." : "This submission is not waiting for a decision.");
    const review = { kind: { pay: "paid", reject: "rejected", return: "returned" }[kind], time: now(), ...(words ? { note: text(words, 1, 280, "note") } : {}) };
    await amend(store, submissionAt(id), (c) => ({ ...c, review }));
    let built, quote = null;
    if (kind === "pay") {
      if (task.status !== "open" && task.status !== "closing") throw fail(409, "not-open", "This task is closed.");
      if ((await sol.balance(task.escrow)) < task.reward) throw fail(409, "escrow-empty", "The task's account no longer holds a full reward.");
      const stock = paidIn(task, submission);
      const plan = await sol.payoutPlan({ mint: stock.mint, contributor: submission.contributor, reward: task.reward });
      const quoted = await ray.quote({ mint: stock.mint, lamports: plan.swapIn, fresh: true });
      const swap = await ray.swap(sol.ask, { quoted, wallet: task.reviewer, outputAccount: plan.account.address.toBase58() });
      built = await sol.paySubmission({ reviewer: task.reviewer, taskId: task.id, submissionId: id, contributor: submission.contributor, reward: task.reward, stake: submission.stake, plan, swap, expect: { mint: stock.mint, units: quoted.least } });
      quote = { symbol: stock.symbol, swapIn: { lamports: plan.swapIn, sol: inSol(plan.swapIn) }, out: +(Number(quoted.out) / 10 ** stock.decimals).toFixed(8), atLeast: +(Number(quoted.least) / 10 ** stock.decimals).toFixed(8), pools: quoted.pools, opensTokenAccount: plan.opens, accountRent: plan.rent, networkFee: NETWORK_FEE };
    } else {
      built = await sol.moveStake({ reviewer: task.reviewer, submissionId: id, to: kind === "reject" ? task.poster : submission.contributor, stake: submission.stake, word: review.kind });
    }
    const check = await sol.simulate(built);
    if (!check.ok) throw fail(422, "would-fail", "Solana would refuse this transaction right now: " + check.error, { logs: check.logs });
    return { submission: submissionView(submission), decision: review.kind, ...(quote ? { quote } : {}), memo: `${TAG}:${review.kind}:${id}`, transaction: built.transaction, simulation: { ok: true, units: check.units } };
  }

  async function refund(id, who) {
    const task = await taskRecord(id);
    reviewerOnly(who, task);
    if (task.status !== "closing") throw fail(409, "not-closing", "The poster has not asked to close this task.");
    const counts = await recount(id);
    if (counts.waiting > 0) throw fail(409, "submissions-waiting", "Decide the " + counts.waiting + " submission(s) still waiting on this task first.");
    const held = await sol.balance(task.escrow);
    const built = await sol.refundTask({ reviewer: task.reviewer, taskId: id, poster: task.poster, lamports: held });
    const check = await sol.simulate(built);
    if (!check.ok) throw fail(422, "would-fail", "Solana would refuse this transaction right now: " + check.error, { logs: check.logs });
    return { task: taskView(task), refund: { lamports: held, sol: inSol(held), to: task.poster }, memo: `${TAG}:refund:${id}`, transaction: built.transaction, simulation: { ok: true, units: check.units } };
  }

  // ---- export and totals -------------------------------------------------------------------------

  async function exportTask(id) {
    const task = await taskRecord(id);
    const submissions = (await submissionsOf(id)).filter((c) => c.status === "paid");
    return {
      task: taskView(task),
      submissions: submissions.map((c) => ({
        submission: c.id, sha256: c.sha256, bytes: c.bytes, name: c.name, kind: c.kind, checks_passed: c.report ? c.report.passed : "", contributor: c.contributor,
        staked_tx: c.staked ? c.staked.signature : "", paid_tx: c.decided.signature, paid_at: new Date(c.decided.time).toISOString(),
        stock: c.decided.symbol, amount: c.decided.amount ?? "", reward_sol: inSol(task.reward),
        parts: c.parts, file: `${publicBase}/v1/submissions/${c.id}/parts/{n}`,
      })),
    };
  }
  function csv(rows) {
    if (!rows.length) return "submission,sha256,bytes,name,kind,checks_passed,contributor,staked_tx,paid_tx,paid_at,stock,amount,reward_sol,parts,file\n";
    const cols = Object.keys(rows[0]);
    const cell = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    return cols.join(",") + "\n" + rows.map((r) => cols.map((c) => cell(r[c])).join(",")).join("\n") + "\n";
  }

  const totals = () => remember("totals", 8000, async () => {
    const tasks = await allTasks();
    const open = tasks.filter((t) => t.status === "open");
    const byStock = {};
    let approved = 0, paidOut = 0;
    for (const t of tasks) { approved += t.paid; paidOut += t.paid * t.reward; for (const [symbol, n] of Object.entries(t.paidIn || (t.paid ? { [t.stock]: t.paid } : {}))) byStock[symbol] = (byStock[symbol] || 0) + n; }
    return {
      tasks: { open: open.length, all: tasks.length },
      submissions: { approved, waiting: tasks.reduce((n, t) => n + (t.status === "closed" ? 0 : t.waiting), 0), byAgents: tasks.reduce((n, t) => n + (t.byAgents || 0), 0) },
      locked: { lamports: open.reduce((n, t) => n + (t.slots - t.paid) * t.reward, 0), sol: inSol(open.reduce((n, t) => n + (t.slots - t.paid) * t.reward, 0)) },
      paidOut: { lamports: paidOut, sol: inSol(paidOut) },
      paidByStock: byStock,
    };
  });

  return {
    reviewer: reviewerKey, listTasks, getTask, getSubmission, worth, person, createTask, fundTaskAgain, syncTask, closeTask,
    createSubmission, stakeSubmissionAgain, syncSubmission, putPart, sealSubmission, getPart, queue, markChecked, decide, refund, exportTask, csv, totals,
  };
}
