// The HTTP face of the market. One function takes a plain request and returns a plain response,
// so the same code runs under the local server and under a hosted function.

import { NAME, TAG, CLUSTER, RULES, SOL, fail, FILE_TYPES } from "./config.mjs";
import { STOCKS, stockOf } from "./stocks.mjs";
import { whoSigned, textToSign, HOURS } from "./proof.mjs";
import { memosOf, NETWORK_FEE, key } from "./solana.mjs";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const json = (status, value, extra = {}) => ({ status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra }, body: JSON.stringify(value) });

export function app({ mk, sol, ray, site = "", links = {}, now = Date.now, identify = whoSigned }) {
  // ---- small helpers -----------------------------------------------------------------------------
  const hits = new Map();
  function limit(ip, group, perMinute) {
    const id = group + "|" + ip, minute = Math.floor(now() / 60_000);
    const had = hits.get(id);
    if (!had || had.minute !== minute) { hits.set(id, { minute, n: 1 }); if (hits.size > 5000) hits.clear(); return; }
    if (++had.n > perMinute) throw fail(429, "slow-down", "Too many requests. Wait a minute.");
  }
  const kept = new Map();
  async function cached(name, ms, make) {
    const had = kept.get(name);
    if (had && now() - had.at < ms) return had.value;
    const value = await make();
    kept.set(name, { at: now(), value });
    return value;
  }
  function body(req) {
    if (!req.body || !req.body.length) return {};
    try { const v = JSON.parse(req.body.toString("utf8")); if (v && typeof v === "object" && !Array.isArray(v)) return v; } catch {}
    throw fail(400, "bad-json", "The request body must be a JSON object.");
  }

  // ---- live readings -----------------------------------------------------------------------------
  const prices = () => cached("prices", 60_000, async () => {
    const probe = SOL / 10;
    const [usd, ...rows] = await Promise.all([
      ray.quote({ mint: USDC, lamports: probe }).then((q) => Number(q.out) / 1e6 * 10).catch(() => 0),
      ...STOCKS.map((s) => ray.quote({ mint: s.mint, lamports: probe }).then((q) => ({ s, q })).catch(() => null)),
    ]);
    const stocks = [];
    for (const row of rows) {
      if (!row) continue;
      const perSol = Number(row.q.out) / 10 ** row.s.decimals * 10;
      stocks.push({ symbol: row.s.symbol, name: row.s.name, mint: row.s.mint, perSol: +perSol.toFixed(6), ...(usd && perSol ? { usd: +(usd / perSol).toFixed(2) } : {}), pools: row.q.pools.map((p) => p.pool) });
    }
    if (!stocks.length) throw fail(502, "raydium-away", "Raydium did not answer. Try again in a moment.");
    return { source: "Raydium trade API, quoted for 0.1 SOL", time: new Date(now()).toISOString(), ...(usd ? { solUsd: +usd.toFixed(2) } : {}), stocks };
  });

  // What the issuer of a stock token can do to it, read from the token's own account on Solana.
  const issuer = (symbol) => cached("issuer:" + symbol, 600_000, async () => {
    const stock = stockOf(symbol);
    if (!stock) throw fail(404, "no-stock", "No such stock here.");
    const got = await sol.ask((c) => c.getParsedAccountInfo(key(stock.mint)));
    const info = got.value && got.value.data && got.value.data.parsed ? got.value.data.parsed.info : null;
    if (!info) throw fail(502, "solana-away", "Solana did not return the token.");
    const ext = Object.fromEntries((info.extensions || []).map((e) => [e.extension, e.state || {}]));
    return {
      symbol: stock.symbol, name: stock.name, mint: stock.mint, program: got.value.owner.toBase58(), decimals: info.decimals, supply: info.supply,
      controls: {
        mintMore: info.mintAuthority || "nobody", freezeAccounts: info.freezeAuthority || "nobody",
        moveAnyBalance: ext.permanentDelegate ? ext.permanentDelegate.delegate || "nobody" : "nobody",
        pauseTransfers: ext.pausableConfig ? ext.pausableConfig.authority || "nobody" : "nobody",
        pausedNow: !!(ext.pausableConfig && ext.pausableConfig.paused),
        newAccountsStartFrozen: !!(ext.defaultAccountState && ext.defaultAccountState.accountState === "frozen"),
      },
      ...(ext.tokenMetadata && ext.tokenMetadata.uri ? { metadata: ext.tokenMetadata.uri } : {}),
    };
  });

  const health = async () => {
    const totals = await mk.totals();
    return {
      name: NAME,
      summary: `${NAME} is a market for robot training data on Solana: ${totals.tasks.open} open task(s), ${totals.submissions.approved} submission(s) approved and paid in tokenized stock through Raydium.`,
      network: "solana " + CLUSTER,
      settlement: sol.local ? "local ledger (development run on this machine)" : "solana " + CLUSTER,
      ...(mk.reviewer ? { reviewer: mk.reviewer } : {}),
      keysHeldByServer: 0,
      payout: "one transaction signed by the reviewer wallet: reward out of the task account, Raydium swap into the stock, stock to the contributor, stake back",
      stocks: STOCKS.map((s) => s.symbol),
      agentKit: { file: site + "/agent/robodata-agent.mjs", skill: site + "/agent/SKILL.md", signs: "only the stake of its own submission, from its own wallet file, after reading the transaction" },
      stockChosenBy: "the contributor, when staking on a submission; the choice is written in the stake's memo",
      rules: {
        rewardSol: { min: RULES.rewardMin / SOL, max: RULES.rewardMax / SOL }, submissionsPerTask: { max: RULES.slotsMax },
        stake: "5% of the reward, at least 0.002 SOL, at most 0.05 SOL", submissionBytes: { max: RULES.submissionBytesMax, part: RULES.partBytes },
        submissionBytesMin: RULES.submissionBytesMin, submissionFiles: FILE_TYPES, networkFeeLamports: NETWORK_FEE, memoPrefix: TAG + ":",
      },
      totals,
      agents: { mcp: site + "/mcp", describedAt: site + "/api/v1/mcp", account: "none", signs: "nothing: tools return unsigned transactions for the agent's own wallet" },
      signIn: { text: textToSign("<wallet>", "<ISO time>"), headers: ["x-wallet", "x-time", "x-signature (base64, Ed25519)"], validHours: HOURS },
      links: { site, api: site + "/api/v1", ...links },
      time: new Date(now()).toISOString(),
    };
  };

  // ---- routes ------------------------------------------------------------------------------------
  async function route(req) {
    const { method, ip } = req, q = req.query;
    const parts = req.path.replace(/^\/+|\/+$/g, "").split("/");
    if (parts[0] !== "v1") throw fail(404, "no-route", "No such route. Start at /v1/health.");
    const [, a, b, c, d, e] = parts;
    const GET = method === "GET", POST = method === "POST";
    limit(ip, "all", 240);

    if (GET && a === "health" && !b) return json(200, await health());
    if (GET && a === "stats" && !b) return json(200, await mk.totals());
    if (GET && a === "prices" && !b) return json(200, await prices());
    if (GET && a === "stocks" && !b) return json(200, { stocks: STOCKS });
    if (GET && a === "stocks" && b && !c) return json(200, await issuer(b));
    if (GET && a === "quote" && !b) {
      const stock = stockOf(String(q.get("stock") || ""));
      if (!stock) throw fail(400, "bad-stock", "Pick one of: " + STOCKS.map((s) => s.symbol).join(", ") + ".");
      const lamports = Math.round(Number(q.get("sol")) * SOL);
      if (!Number.isFinite(lamports) || lamports < RULES.rewardMin || lamports > RULES.rewardMax) throw fail(400, "bad-reward", `Give sol from ${RULES.rewardMin / SOL} to ${RULES.rewardMax / SOL}.`);
      limit(ip, "quote", 40);
      const quoted = await ray.quote({ mint: stock.mint, lamports: lamports - NETWORK_FEE });
      return json(200, { stock: stock.symbol, mint: stock.mint, rewardSol: lamports / SOL, swapInSol: (lamports - NETWORK_FEE) / SOL, out: +(Number(quoted.out) / 10 ** stock.decimals).toFixed(8), atLeast: +(Number(quoted.least) / 10 ** stock.decimals).toFixed(8), slippageBps: quoted.slippageBps, pools: quoted.pools, source: "Raydium trade API", time: new Date(now()).toISOString() });
    }

    if (a === "tasks") {
      if (GET && !b) {
        const status = ["open", "closing", "closed", "all"].includes(q.get("status")) ? q.get("status") : "open";
        const tasks = await mk.listTasks({ status });
        const withWorth = await Promise.all(tasks.slice(0, 40).map(async (t) => ({ ...t, buys: await mk.worth(t.stock.symbol, t.reward.lamports) || undefined })));
        return json(200, { status, tasks: [...withWorth, ...tasks.slice(40)] });
      }
      if (POST && !b) { limit(ip, "create", 6); return json(201, await mk.createTask(body(req))); }
      if (GET && b && !c) { const out = await mk.getTask(b); return json(200, { ...out, buys: await mk.worth(out.task.stock.symbol, out.task.reward.lamports) || undefined }); }
      if (POST && c === "fund" && !d) { limit(ip, "build", 20); return json(200, await mk.fundTaskAgain(b)); }
      if (POST && c === "sync" && !d) { limit(ip, "sync", 60); return json(200, await mk.syncTask(b, body(req))); }
      if (POST && c === "close" && !d) return json(200, await mk.closeTask(b, identify(req.headers, now())));
      if (POST && c === "submissions" && !d) { limit(ip, "create", 6); return json(201, await mk.createSubmission(b, body(req))); }
      if (GET && (c === "export.json" || c === "export.csv") && !d) {
        const data = await mk.exportTask(b);
        if (c === "export.json") return json(200, data);
        return { status: 200, headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="task-${b}.csv"`, "cache-control": "no-store" }, body: mk.csv(data.submissions) };
      }
    }

    if (a === "submissions" && b) {
      if (GET && !c) return json(200, await mk.getSubmission(b));
      if (POST && c === "stake" && !d) { limit(ip, "build", 20); return json(200, await mk.stakeSubmissionAgain(b)); }
      if (POST && c === "sync" && !d) { limit(ip, "sync", 60); return json(200, await mk.syncSubmission(b, body(req))); }
      if (POST && c === "seal" && !d) return json(200, await mk.sealSubmission(b, identify(req.headers, now())));
      if (c === "parts" && d && !e) {
        const who = identify(req.headers, now());
        if (method === "PUT") { limit(ip, "upload", 120); return json(200, await mk.putPart(b, d, req.body, who)); }
        if (GET) { const part = await mk.getPart(b, d, who); return { status: 200, headers: { "content-type": "application/octet-stream", "content-disposition": "attachment", "x-content-type-options": "nosniff", "x-submission-name": part.name, "cache-control": "private, max-age=3600" }, body: part.bytes }; }
      }
    }

    if (a === "review") {
      if (GET && !b) return json(200, await mk.queue());
      if (POST && b === "submissions" && c && d === "checked" && !e) { limit(ip, "checked", 60); return json(200, await mk.markChecked(c, identify(req.headers, now()))); }
      if (POST && b === "submissions" && c && ["pay", "reject", "return"].includes(d) && !e) { limit(ip, "build", 20); return json(200, await mk.decide(c, d, identify(req.headers, now()), body(req))); }
      if (POST && b === "tasks" && c && d === "refund" && !e) { limit(ip, "build", 20); return json(200, await mk.refund(c, identify(req.headers, now()))); }
    }

    if (GET && a === "wallets" && b && !c) return json(200, await mk.person(b));
    if (GET && a === "tx" && b && !c) {
      limit(ip, "tx", 30);
      const r = await sol.receipt(b);
      if (!r) throw fail(404, "no-transaction", "Solana does not show that transaction yet.");
      return json(200, { ...r, ours: r.memos.filter((m) => m.startsWith(TAG + ":")) });
    }
    if (POST && a === "send" && !b) {
      limit(ip, "send", 20);
      const tx = String(body(req).transaction || "");
      if (!memosOf(tx).some((m) => m.startsWith(TAG + ":"))) throw fail(403, "not-ours", "This relay only carries transactions built by this market.");
      return json(200, { signature: await sol.send(tx) });
    }
    throw fail(404, "no-route", "No such route. Start at /v1/health.");
  }

  return async function handle(req) {
    if (req.method === "OPTIONS") return { status: 204, headers: {}, body: "" };
    try { return await route(req); }
    catch (e) {
      if (e && e.status && e.code) return json(e.status, { error: e.code, message: e.message, ...(e.more ? { details: e.more } : {}) });
      console.error("unexpected", e);
      return json(500, { error: "server", message: "Something failed on the server. Try again." });
    }
  };
}
