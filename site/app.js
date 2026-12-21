// The site: reads the market's API, draws the views, and has the wallet sign what the API builds.
// No key and no transaction is made here: every transaction comes unsigned from the API, already simulated.

import { inspect, readLink, linkFile, askGithub } from "./inspect.mjs";

const API = "api/v1";
// The name of this build. A tab left open asks which build is out when it changes view, and reloads
// itself if it is behind (the name is written at deployment; a local copy never reloads).
const BUILD = "%%BUILD%%";
let asked = 0;
addEventListener("hashchange", async () => {
  if (BUILD.startsWith("%%") || Date.now() - asked < 60000) return;
  asked = Date.now();
  try { const out = (await (await fetch("version.txt", { cache: "no-store" })).text()).trim(); if (/^[0-9a-f]{10}$/.test(out) && out !== BUILD) location.reload(); } catch {}
});
const $ = (s, el = document) => el.querySelector(s), $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const short = (a) => (a && a.length > 12 ? a.slice(0, 4) + "…" + a.slice(-4) : a || "");
const num = (v, d = 4) => Number(v).toLocaleString("en-US", { maximumFractionDigits: d });
const sol = (v) => num(v, 4) + " SOL";
const txLink = (sig, label) => `<a class="tx mono" href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">${label || short(sig)}</a>`;
const acctLink = (a, label) => `<a class="tx mono" href="https://solscan.io/account/${esc(a)}" target="_blank" rel="noopener">${label || short(a)}</a>`;
const when = (t) => new Date(t).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const b64 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const sleep = (ms) => new Promise((go) => setTimeout(go, ms));

function toast(html, bad) {
  const el = document.createElement("div"); el.className = "toast" + (bad ? " bad" : ""); el.innerHTML = html;
  $("#toasts").append(el); setTimeout(() => el.remove(), bad ? 9000 : 6000);
}
class Failure extends Error { constructor(body, status) { super(body && body.message ? body.message : "The server did not answer."); this.code = body && body.error; this.status = status; this.details = body && body.details; } }
async function api(method, path, { json, bytes, auth } = {}) {
  const headers = { ...(auth ? await signIn() : {}), ...(json ? { "content-type": "application/json" } : {}), ...(bytes ? { "content-type": "application/octet-stream" } : {}) };
  let res;
  try { res = await fetch(API + path, { method, headers, body: bytes || (json ? JSON.stringify(json) : undefined) }); }
  catch { throw new Failure({ message: "The server is out of reach. Check your connection." }, 0); }
  if ((res.headers.get("content-type") || "").includes("json")) { const body = await res.json(); if (!res.ok) throw new Failure(body, res.status); return body; }
  if (!res.ok) throw new Failure(null, res.status);
  return res;
}
const say = (e) => { console.warn(e); toast(esc(e && e.message ? e.message : "Something went wrong."), true); };

// ---------------------------------------------------------------- wallet (Wallet Standard)
const wallets = [];
const W = { wallet: null, account: null, get address() { return this.account ? this.account.address : ""; } };
const registry = { register: (...ws) => { for (const w of ws) if (w && w.features && w.features["standard:connect"] && !wallets.includes(w)) wallets.push(w); return () => {}; } };
addEventListener("wallet-standard:register-wallet", (e) => { try { e.detail(registry); } catch {} });
try { dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: registry })); } catch {}
const usable = () => wallets.filter((w) => w.features["solana:signTransaction"] && (w.chains || []).some((c) => String(c).startsWith("solana:")));

async function connectWith(wallet, silent) {
  const out = await wallet.features["standard:connect"].connect(silent ? { silent: true } : undefined);
  const account = (out.accounts && out.accounts[0]) || (wallet.accounts && wallet.accounts[0]);
  if (!account) throw new Error("The wallet returned no account.");
  W.wallet = wallet; W.account = account;
  try { localStorage.setItem("market.wallet", wallet.name); } catch {}
  paintWallet(); route();
}
// A phone's own browser (Safari, Chrome) has no wallet extension: the page is opened inside the wallet app instead.
const PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const show = (dialog) => { if (dialog.showModal) dialog.showModal(); else dialog.setAttribute("open", ""); };
const APPS = [
  ["Phantom", (u, r) => "https://phantom.app/ul/browse/" + u + "?ref=" + r],
  ["Solflare", (u, r) => "https://solflare.com/ul/v1/browse/" + u + "?ref=" + r],
  ["Backpack", (u, r) => "https://backpack.app/ul/browse/" + u + "?ref=" + r],
];
function openInWallet() {
  const here = location.href, u = encodeURIComponent(here), r = encodeURIComponent(location.origin);
  $("#open-in-list").innerHTML = APPS.map(([name, link]) => `<a class="w" href="${esc(link(u, r))}" rel="noopener"><span class="g" aria-hidden="true">${name[0]}</span><b>${name}</b><small>Open</small></a>`).join("");
  $("#open-in-copy").onclick = async () => { try { await navigator.clipboard.writeText(here); toast("Link copied. Paste it in your wallet’s browser."); } catch { toast(esc(here)); } };
  show($("#open-in"));
}
async function connect() {
  const list = usable();
  if (!list.length && PHONE) return openInWallet();
  if (!list.length) return toast('No Solana wallet found in this browser. Install <a href="https://phantom.com" target="_blank" rel="noopener">Phantom</a>, Solflare, Backpack or Jupiter, or open this page in your wallet’s browser.', true);
  if (list.length === 1) return connectWith(list[0]).catch(say);
  $("#pick-list").innerHTML = list.map((w, i) => `<button class="w" type="button" data-w="${i}">${w.icon ? `<img src="${esc(w.icon)}" alt="">` : ""}${esc(w.name)}</button>`).join("");
  show($("#pick"));
  $("#pick-list").onclick = (e) => { const b = e.target.closest("[data-w]"); if (!b) return; $("#pick").close(); connectWith(list[+b.dataset.w]).catch(say); };
}
function disconnect() {
  try { W.wallet.features["standard:disconnect"] && W.wallet.features["standard:disconnect"].disconnect(); } catch {}
  W.wallet = null; W.account = null;
  try { localStorage.removeItem("market.wallet"); } catch {}
  paintWallet(); route();
}
function paintWallet() {
  const b = $("#wallet");
  b.textContent = W.address ? short(W.address) : "Connect wallet";
  b.title = W.address ? "Connected: " + W.address + ". Click to disconnect." : "";
  b.classList.toggle("mono", !!W.address);
}
$("#wallet").onclick = () => (W.address ? disconnect() : connect());
const needWallet = () => { if (!W.address) { connect(); throw new Failure({ message: "Connect your wallet first." }); } };

async function signAndSend(transaction) {
  const feature = W.wallet.features["solana:signTransaction"];
  const chain = (W.wallet.chains || []).find((c) => c === "solana:mainnet") || "solana:mainnet";
  const [out] = await feature.signTransaction({ account: W.account, transaction: unb64(transaction), chain });
  return (await api("POST", "/send", { json: { transaction: b64(out.signedTransaction) } })).signature;
}
let health = null;
async function signIn() {
  needWallet();
  const id = "market.in." + W.address;
  try { const had = JSON.parse(sessionStorage.getItem(id) || "null"); if (had && Date.now() - Date.parse(had["x-time"]) < 11 * 3600e3) return had; } catch {}
  const feature = W.wallet.features["solana:signMessage"];
  if (!feature) throw new Failure({ message: "This wallet cannot sign a message. Use another wallet for this step." });
  const time = new Date().toISOString();
  const text = (health || (health = await api("GET", "/health"))).signIn.text.replace("<wallet>", W.address).replace("<ISO time>", time);
  const [out] = await feature.signMessage({ account: W.account, message: new TextEncoder().encode(text) });
  const headers = { "x-wallet": W.address, "x-time": time, "x-signature": b64(out.signature) };
  try { sessionStorage.setItem(id, JSON.stringify(headers)); } catch {}
  return headers;
}
// asks the API to read Solana again until the record has moved on
async function until(path, signature, done, tries = 40) {
  for (let n = 0; n < tries; n++) {
    const out = await api("POST", path, { json: { signature } }).catch(() => null);
    if (out && done(out)) return out;
    await sleep(n < 5 ? 1200 : 2500);
  }
  throw new Failure({ message: "Solana has not confirmed it yet. Reload this page in a minute: nothing is lost." });
}
async function busy(button, label, work) {
  if (button.disabled) return;
  const was = button.innerHTML; button.disabled = true; button.innerHTML = `<span class="spin"></span>${esc(label)}`;
  try { return await work((text) => { button.innerHTML = `<span class="spin"></span>${esc(text)}`; }); }
  catch (e) { say(e); }
  finally { button.disabled = false; button.innerHTML = was; }
}

// ---------------------------------------------------------------- pieces shared by views
const stateWord = { draft: "not funded", open: "open", closing: "closing", closed: "closed", staked: "staked · upload pending", pending: "in review", paid: "paid", rejected: "rejected", returned: "handed back" };
const badge = (s) => `<span class="state ${esc(s)}">${esc(stateWord[s] || s)}</span>`;
function card(t) {
  const share = Math.round((t.places.paid / t.places.total) * 100);
  return `<a class="card" href="#/task/${esc(t.id)}">
    <div class="top"><h3>${esc(t.title)}</h3><span class="tag">your stock</span></div>
    <p class="brief">${esc(t.brief)}</p>
    <div class="pay">${sol(t.reward.sol)}<small>per submission, paid in the stock you choose</small></div>
    <div class="meter" aria-hidden="true"><i style="width:${share}%"></i></div>
    <div class="meta"><span>${t.places.paid} of ${t.places.total} paid${t.status !== "open" ? " · " + esc(stateWord[t.status]) : ""}</span><span>one file · stake ${sol(t.stake.sol)}</span></div>
  </a>`;
}
// The stocks a contributor can choose on a task.
const STOCKS_OF = (t) => (t.payout && t.payout.stocks && t.payout.stocks.length ? t.payout.stocks : [t.stock.symbol]);
const emptyTasks = `<div class="empty">No open task at this minute. <a href="#/post">Post the first one</a> and it shows here as soon as its reward is locked.</div>`;

// ---------------------------------------------------------------- home
let homeDone = false;
async function home() {
  if (homeDone) return refreshHome();
  homeDone = true;
  $("#export-sample").textContent = `GET ${API}/tasks/<task>/export.json

{
  "task":  { "id", "title", "stock", "reward", "places", "escrow", … },
  "submissions": [
    {
      "submission":        submission id,
      "sha256":      SHA-256 of the file, as staked on chain,
      "bytes":       size of the file,
      "name":        name of the file,
      "kind":        archive, data, code, simulation, image or document,
      "contributor": wallet that sent it,
      "staked_tx":   transaction that carried the hash,
      "paid_tx":     payout transaction,
      "stock":       token it was paid in,
      "amount":      how much of it arrived,
      "file":        where the wallet that posted the task reads it
    }
  ]
}

Same rows as CSV:  …/export.csv`;
  agents();
  kit(null);
  robotHome();
  refreshHome();
}

// The robot viewer. Its code is loaded when it is first needed; the file a visitor opens stays in the page.
const robots = () => import("./robot.js");
async function drawRobot(el, text, compact) { const { mount } = await robots(); const v = mount(el, { compact }); v.show(text); return v; }
async function robotHome() {
  const box = $("#robot"), note = $("#robot-report");
  let view;
  try { const m = await robots(); view = m.mount(box); view.show(m.SAMPLE_ARM); $("#robot-sample").onclick = () => { note.innerHTML = ""; view.show(m.SAMPLE_ARM); }; }
  catch (e) { console.warn(e); box.innerHTML = `<div class="empty">The viewer could not start in this browser.</div>`; return; }
  const open = async (file) => {
    if (!file) return;
    if (file.size > 2e6) return toast("This file is over 2 MB. A URDF is a small text file.", true);
    const bytes = new Uint8Array(await file.arrayBuffer()), name = /\.(urdf|xml)$/i.test(file.name) ? file.name.replace(/\.xml$/i, ".urdf") : file.name + ".urdf";
    const report = inspect({ name, bytes });
    note.innerHTML = `<dl class="kv" style="margin-top:18px"><dt>File</dt><dd>${esc(file.name)} · ${size(file.size)}</dd></dl>${reportHtml(report)}`;
    if (report.passed) view.show(new TextDecoder().decode(bytes));
  };
  $("#robot-file").onchange = (e) => { open(e.target.files[0]).catch(say); e.target.value = ""; };
  box.addEventListener("dragover", (e) => { e.preventDefault(); box.classList.add("over"); });
  box.addEventListener("dragleave", () => box.classList.remove("over"));
  box.addEventListener("drop", (e) => { e.preventDefault(); box.classList.remove("over"); open(e.dataTransfer.files[0]).catch(say); });
}

// The agents' door: the page speaks to the MCP server the way an agent does, and shows what comes back.
// What an agent runs. The lines under the second command are the open tasks, read now.
async function kit(h) {
  const out = $("#kit-out"); if (!out) return;
  $("#kit-cmd").textContent = "curl -O " + location.origin + location.pathname.replace(/[^/]*$/, "") + "agent/robodata-agent.mjs";
  $("#kit-copy").onclick = async () => { try { await navigator.clipboard.writeText($("#kit-cmd").textContent); toast("Command copied."); } catch { toast("Select the command and copy it."); } };
  const run = (words) => `<b>$ node robodata-agent.mjs ${esc(words)}</b>`, cut = (t) => (t.length > 40 ? t.slice(0, 39) + "…" : t);
  const lines = [run("wallet"), run("tasks")];
  let first = "<task>";
  try {
    const list = (await api("GET", "/tasks?status=open")).tasks;
    if (list.length) first = list[0].id;
    lines.push(...(list.length ? list.slice(0, 5).map((t) => esc(`${t.id}  ${t.reward.sol} SOL  ${cut(t.title)}`)) : ["No open task at this minute."]));
  } catch { lines.push("The market did not answer."); }
  lines.push(run("task " + first), run("submit " + first + " solution.py --stock NVDAx"), run("status"));
  out.innerHTML = lines.join("\n");
  const n = h && h.totals && h.totals.submissions.byAgents;
  if (n) $("#kit-count").textContent = n + " submission" + (n === 1 ? "" : "s") + " handed in by agents so far.";
}
const MCP = "mcp";
async function agents() {
  const out = $("#mcp-out"), calls = $("#mcp-calls");
  const where = location.origin + location.pathname.replace(/[^/]*$/, "") + MCP;
  $("#mcp-cmd").textContent = "claude mcp add --transport http robodata " + where;
  $("#mcp-copy").onclick = async () => { try { await navigator.clipboard.writeText($("#mcp-cmd").textContent); toast("Command copied."); } catch { toast("Select the command and copy it."); } };
  const samples = [["list_tasks", {}], ["market_status", {}], ["stock_prices", {}], ["check_work", { name: "gripper.py", content: "def can_grasp(width_mm, weight_g):\n    return 0 < width_mm <= 85 and 0 < weight_g <= 500\n" }], ["check_work", { link: "https://github.com/Robodata1/robodata" }]];
  calls.innerHTML = samples.map(([name, args], i) => `<button class="chip" type="button" data-call="${i}">${esc(name)}${args.link ? " · link" : args.name ? " · code" : ""}</button>`).join("");
  const run = async (i) => {
    const [name, args] = samples[i], message = { jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name, arguments: args } };
    $$("[data-call]", calls).forEach((b) => b.classList.toggle("on", b.dataset.call === String(i)));
    out.textContent = "POST " + where + "\n" + JSON.stringify(message) + "\n\n…";
    const started = performance.now();
    try {
      const res = await fetch(MCP, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message) });
      const body = await res.json(), value = body.result ? body.result.structuredContent : body.error;
      const text = JSON.stringify(value, null, 2), lines = text.split("\n");
      out.textContent = "POST " + where + "\n" + JSON.stringify(message) + "\n\n" + res.status + " · " + Math.round(performance.now() - started) + " ms\n" + (lines.length > 70 ? lines.slice(0, 70).join("\n") + "\n… " + (lines.length - 70) + " more lines" : text);
    } catch { out.textContent = "The MCP server did not answer. Try again in a moment."; }
  };
  let ran = false;
  calls.onclick = (e) => { const b = e.target.closest("[data-call]"); if (b) { ran = true; run(Number(b.dataset.call)); } };
  // The first call is made when the section comes into view, so the box shows a real answer.
  if ("IntersectionObserver" in window) {
    const seen = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { seen.disconnect(); if (!ran) { ran = true; run(0); } } }, { threshold: 0.1 });
    seen.observe(out);
  }
  try {
    const told = await (await fetch(API + "/mcp")).json();
    $("#mcp-count").textContent = told.tools.length + " tools · " + told.tools.filter((t) => t.readOnly).length + " only read · the others return an unsigned transaction or carry one your wallet has signed.";
  } catch { $("#mcp-count").textContent = ""; }
}
async function refreshHome() {
  api("GET", "/health").then((h) => {
    health = h; paintName();
    $('[data-stat="open"]').textContent = h.totals.tasks.open;
    $('[data-stat="approved"]').textContent = num(h.totals.submissions.approved, 0);
    $('[data-stat="paid"]').textContent = sol(h.totals.paidOut.sol);
    $('[data-stat="stocks"]').textContent = h.stocks.join(" · ");
    checks(h);
  }).catch(() => checks(null));
  api("GET", "/tasks?status=open").then((r) => { $("#home-tasks").innerHTML = r.tasks.length ? r.tasks.slice(0, 6).map(card).join("") : emptyTasks; }).catch(() => { $("#home-tasks").innerHTML = `<div class="empty">The task list did not load. Reload the page.</div>`; });
  api("GET", "/prices").then(quotes).catch(() => { $("#quotes").innerHTML = `<div class="empty">Raydium did not answer. Reload in a moment.</div>`; });
}
let prices = null;
function quotes(p) {
  prices = p;
  $("#quotes").innerHTML = p.stocks.map((s) => `<button class="quote" type="button" data-stock="${esc(s.symbol)}" aria-label="${esc(s.name)}: what the issuer can do"><b>${esc(s.symbol)}</b><span>${esc(s.name)}</span><em>${num(s.perSol / 10, 5)}</em><span>for 0.1 SOL${s.usd ? " · $" + num(s.usd, 2) + " a share" : ""}</span></button>`).join("");
  const row = $('[data-check="raydium"]');
  if (row && p.stocks[0]) setCheck("raydium", `0.1 SOL buys ${num(p.stocks[0].perSol / 10, 5)} ${esc(p.stocks[0].symbol)} through ${p.stocks[0].pools.map((x) => acctLink(x)).join(" then ")}`, true);
}
$("#quotes").onclick = async (e) => {
  const b = e.target.closest("[data-stock]"); if (!b) return;
  $$(".quote").forEach((q) => q.classList.toggle("on", q === b));
  const box = $("#issuer"); box.hidden = false; box.innerHTML = `<p class="note">Reading ${esc(b.dataset.stock)} on Solana…</p>`;
  try {
    const s = await api("GET", "/stocks/" + b.dataset.stock), who = (v) => (v === "nobody" ? "nobody" : acctLink(v));
    box.innerHTML = `<h3>${esc(s.name)} · ${esc(s.symbol)}</h3><dl class="kv">
      <dt>Token</dt><dd>${acctLink(s.mint, esc(s.mint))}</dd>
      <dt>Can freeze an account</dt><dd>${who(s.controls.freezeAccounts)}</dd>
      <dt>Can pause all transfers</dt><dd>${who(s.controls.pauseTransfers)}${s.controls.pausedNow ? " · paused now" : " · not paused"}</dd>
      <dt>Can move any balance</dt><dd>${who(s.controls.moveAnyBalance)}</dd>
      <dt>Can create more</dt><dd>${who(s.controls.mintMore)}</dd>
      <dt>New accounts start frozen</dt><dd>${s.controls.newAccountsStartFrozen ? "yes" : "no"}</dd></dl>
      <p class="note">Read from the token’s own account on Solana. These are the issuer’s powers over the token, whoever holds it.</p>`;
  } catch (err) { box.innerHTML = `<p class="err">${esc(err.message)}</p>`; }
};
function setCheck(id, html, ok) {
  const row = $(`[data-check="${id}"]`); if (!row) return;
  $(".v", row).innerHTML = html; const s = $(".s", row); s.textContent = ok ? "read " + new Date().toLocaleTimeString("en-GB") : "no answer"; s.classList.toggle("bad", !ok);
}
function checks(h) {
  const rows = [["api", "API"], ["reviewer", "Reviewer wallet"], ["keys", "Keys held by the server"], ["raydium", "Raydium route"], ["accounts", "Task accounts"], ["token", "Stock token controls"], ["agents", "MCP server"], ["kit", "Agent kit"], ["source", "Source code"]];
  if (!$("#check-rows").children.length) $("#check-rows").innerHTML = rows.map(([id, k]) => `<div class="row" data-check="${id}"><span class="k">${k}</span><span class="v">…</span><span class="s"></span></div>`).join("");
  if (!h) return setCheck("api", "The API did not answer.", false);
  setCheck("api", `<a href="${API}/health" target="_blank" rel="noopener">${esc(h.links.api)}/health</a> · ${esc(h.network)}`, true);
  setCheck("reviewer", h.reviewer ? `${acctLink(h.reviewer, esc(h.reviewer))} · signs every payout, rejection and refund` : "No reviewer wallet is named yet, so no reward can be locked.", true);
  setCheck("keys", `${h.keysHeldByServer}. Transactions leave the server unsigned.`, true);
  if (prices) quotes(prices);
  api("GET", "/tasks?status=open").then((r) => setCheck("accounts", r.tasks.length ? `${sol(h.totals.locked.sol)} locked in ${r.tasks.length} account(s): ${r.tasks.slice(0, 4).map((t) => acctLink(t.escrow)).join(", ")}` : "No open task, so nothing is locked.", true)).catch(() => setCheck("accounts", "Not read.", false));
  api("GET", "/stocks/" + h.stocks[0]).then((s) => setCheck("token", `${esc(s.symbol)} ${acctLink(s.mint)} · freeze: ${s.controls.freezeAccounts === "nobody" ? "nobody" : acctLink(s.controls.freezeAccounts)} · pause: ${s.controls.pauseTransfers === "nobody" ? "nobody" : acctLink(s.controls.pauseTransfers)}`, true)).catch(() => setCheck("token", "Not read.", false));
  fetch(API + "/mcp").then((r) => r.json()).then((m) => setCheck("agents", `<a href="${API}/mcp" target="_blank" rel="noopener">${esc(m.endpoint)}</a> · ${m.tools.length} tools · signs ${esc(m.signs.split(":")[0])}`, true)).catch(() => setCheck("agents", "Not read.", false));
  fetch("agent/robodata-agent.mjs").then((r) => (r.ok ? r.text() : Promise.reject())).then((code) => setCheck("kit", `<a href="agent/robodata-agent.mjs" target="_blank" rel="noopener">robodata-agent.mjs</a> · ${code.split("\n").length} lines, no dependency · signs only the stake of its own submission`, true)).catch(() => setCheck("kit", "Not read.", false));
  kit(h);
  const src = LINKS.github || LINKS.source;
  setCheck("source", src ? `<a href="${esc(src)}" target="_blank" rel="noopener">${esc(src.replace(/^https?:\/\//, ""))}</a>` : "Every route is described under Docs.", true);
}

// ---------------------------------------------------------------- tasks
async function tasksView(page) {
  let status = "open";
  page.innerHTML = `<div class="page"><div class="head"><h1 class="t">Tasks</h1><p>Build what the task asks, stake on it, get paid in stock when it is approved.</p></div>
    <div class="filters">${["open", "closing", "closed", "all"].map((s) => `<button class="chip${s === status ? " on" : ""}" data-status="${s}" type="button">${s[0].toUpperCase() + s.slice(1)}</button>`).join("")}</div>
    <div class="cards" id="list"></div></div>`;
  const load = async () => {
    $("#list", page).innerHTML = `<div class="empty">Loading…</div>`;
    try { const r = await api("GET", "/tasks?status=" + status); $("#list", page).innerHTML = r.tasks.length ? r.tasks.map(card).join("") : status === "open" ? emptyTasks : `<div class="empty">Nothing here.</div>`; }
    catch (e) { $("#list", page).innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  };
  $(".filters", page).onclick = (e) => { const b = e.target.closest("[data-status]"); if (!b) return; status = b.dataset.status; $$(".chip", page).forEach((c) => c.classList.toggle("on", c === b)); load(); };
  load();
}

// The files a submission may be; the server keeps the same list (lib/config.mjs) and has the last word.
const FILES = "zip json jsonl csv txt md yaml yml py ipynb js ts urdf xml sdf glb png jpg jpeg pdf".split(" ");
const ACCEPT = FILES.map((x) => "." + x).join(",");
const size = (bytes) => (bytes >= 1e6 ? num(bytes / 1e6, 1) + " MB" : bytes >= 1e3 ? num(bytes / 1e3, 1) + " kB" : bytes + " B");
// How a submission is named in a list, and what the automatic checks said about it.
const what = (c) => (c.kind === "link" ? "a link" : esc(c.name) + " · " + size(c.bytes));
const agentTag = (c) => (c.agent ? ` <span class="tag">agent · ${esc(c.agent)}</span>` : "");
// The reviewer's own mark: a green tick, set with one click on the Review page.
const checkedTag = (c) => (c.checked ? ` <span class="tag seen" title="Marked by the reviewer, ${esc(when(c.checked))}"><svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M3 8.5l3.2 3.2L13 4.8"/></svg>checked</span>` : "");
const checksTag = (k) => (k ? ` <span class="tag${k.passed ? "" : " bad"}">checks ${k.ok}/${k.of}</span>` : "");
const reportHtml = (r) => `<div class="report"><div class="l1">Automatic checks<span class="tag${r.passed ? "" : " bad"}">${r.ok}/${r.of} passed</span></div>${r.checks.map((c) => `<div class="ck ${c.ok ? "ok" : c.soft ? "soft" : "no"}"><i aria-hidden="true">${c.ok ? "✓" : c.soft ? "!" : "✕"}</i><b>${esc(c.check)}</b><span>${esc(c.detail)}</span></div>`).join("")}</div>`;
// The three ways to hand work in. Each one ends as one file, so the same hash, stake and upload apply.
const chooser = (mode) => `<div class="ways"><button class="chip on" type="button" data-way="file">A file</button><button class="chip" type="button" data-way="code">Paste code</button><button class="chip" type="button" data-way="link">A link</button></div>
  <div data-pane="file"><label class="drop"><input type="file" ${PHONE ? "" : `accept="${ACCEPT}"`} data-mode="${mode}"><span>Choose your file</span><small class="note">zip, code, data, simulation file, image or PDF, up to 48 MB</small></label></div>
  <div data-pane="code" class="f" hidden><label>File name<input name="codeName" value="solution.py" maxlength="80" autocomplete="off" spellcheck="false"></label><label>Your code<textarea name="code" class="mono" spellcheck="false" placeholder="Paste your code here"></textarea></label><button class="btn line" type="button" data-act="use-code" data-mode="${mode}">Check it</button></div>
  <div data-pane="link" class="f" hidden><label>Link to your work<input name="link" type="url" inputmode="url" placeholder="https://github.com/you/your-repo" autocomplete="off" spellcheck="false"><small>A public GitHub repository, or any https link the reviewer can open.</small></label><button class="btn line" type="button" data-act="use-link" data-mode="${mode}">Check it</button></div>
  <p class="note" id="sendstate" aria-live="polite"></p>`;
async function fileFacts(file) {
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { sha256, bytes: file.size, name: file.name };
}
async function upload(submission, file, step, bar) {
  const part = 3 * 1024 * 1024;
  for (let n = 0; n < submission.parts.total; n++) {
    step(`Uploading ${n + 1} of ${submission.parts.total}`);
    const bytes = new Uint8Array(await file.slice(n * part, (n + 1) * part).arrayBuffer());
    for (let attempt = 0; ; attempt++) {
      try { await api("PUT", `/submissions/${submission.id}/parts/${n}`, { bytes, auth: true }); break; }
      catch (e) { if (attempt >= 2 || (e.status && e.status < 500 && e.status !== 0)) throw e; await sleep(1500); }
    }
    if (bar) bar.style.width = Math.round(((n + 1) / submission.parts.total) * 100) + "%";
  }
  step("Checking the file");
  return api("POST", `/submissions/${submission.id}/seal`, { auth: true });
}

async function taskView(page, id) {
  page.innerHTML = `<div class="page"><p class="note">Loading…</p></div>`;
  let data;
  try { data = await api("POST", `/tasks/${id}/sync`, { json: {} }); data.buys = (await api("GET", `/tasks/${id}`)).buys; }
  catch (e) { page.innerHTML = `<div class="page"><a class="crumb" href="#/tasks">← Tasks</a><div class="empty">${esc(e.message)}</div></div>`; return; }
  const t = data.task, submissions = data.submissions, mine = W.address ? submissions.filter((c) => c.contributor === W.address) : [];
  const live = mine.find((c) => ["staked", "pending", "paid"].includes(c.status)), isPoster = W.address === t.poster;
  // The stock of the payout is the contributor's choice. The last one picked on this device is offered first.
  let chosen = localStorage.getItem("robodata.stock");
  if (!STOCKS_OF(t).includes(chosen)) chosen = t.stock.symbol;
  const send = () => {
    if (t.status === "draft") return `<p class="p">This task is not funded yet. It opens when its account holds ${sol(t.reward.sol * t.places.total)}.</p>${isPoster ? `<button class="btn fill" data-act="fund" type="button" style="margin-top:14px">Lock ${sol(t.reward.sol * t.places.total)}</button>` : ""}`;
    if (live && live.status === "paid") return `<div class="big">${live.decided.amount ? num(live.decided.amount, 6) + " " + esc(live.decided.symbol) : "Paid"}</div><p class="note">Your submission was approved. Payout ${txLink(live.decided.signature)}. Your stake came back in the same transaction.</p>`;
    if (live && live.status === "pending") return `<p class="p">Your submission is with the reviewer. Your stake of ${sol(live.stake.sol)} waits in ${acctLink(live.stake.account)}.${live.stock ? " If it is approved you are paid in " + esc(live.stock) + "." : ""}</p>`;
    if (live && live.status === "staked") return `<p class="p">Your stake is on chain, ${txLink(live.staked.signature)}. Now send the same work you staked on, exactly as it was.</p>${chooser("resume")}<div class="prog"><i></i></div>`;
    if (t.status !== "open") return `<p class="p">This task does not take submissions any more.</p>`;
    if (isPoster) return `<p class="p">This is your task. The wallet that posted a task cannot send submissions to it.</p>`;
    if (t.places.left <= 0) return `<p class="p">Every paid place is taken.</p>`;
    return `<p class="p">Build it with Claude or any tool you like, then hand it in: a file, code you paste here, or a link to your GitHub repository. One submission per wallet on a task.</p>${chooser("pick")}
      <fieldset class="stockpick" id="stockpick"><legend>Get paid in</legend><div class="tiles">${STOCKS_OF(t).map((s) => `<label><input type="radio" name="stock" value="${esc(s)}"${s === chosen ? " checked" : ""}><span><b>${esc(s)}</b><em data-buys="${esc(s)}">&nbsp;</em></span></label>`).join("")}</div></fieldset>
      <div id="picked" hidden></div><div class="prog"><i></i></div>
      <p class="note">You stake ${sol(t.stake.sol)}. Approved or handed back, it returns to you. Rejected, it goes to the poster.</p>`;
  };
  page.innerHTML = `<div class="page"><a class="crumb" href="#/tasks">← Tasks</a>
    <div class="head"><h1 class="t">${esc(t.title)}</h1>${badge(t.status)}</div>
    <div class="cols"><div>
      <div class="panel"><p class="p" style="white-space:pre-wrap;color:var(--ink)">${esc(t.brief)}</p></div>
      <div class="panel"><dl class="kv">
        <dt>Reward per submission</dt><dd>${sol(t.reward.sol)}</dd>
        <dt>Paid in</dt><dd>the stock each contributor chooses: ${STOCKS_OF(t).map(esc).join(" · ")}</dd>
        <dt>Hand in</dt><dd>a file, pasted code or a link</dd>
        <dt>Places</dt><dd>${t.places.paid} paid · ${t.places.waiting} in review · ${t.places.left} left of ${t.places.total}</dd>
        <dt>Stake per submission</dt><dd>${sol(t.stake.sol)}</dd>
        <dt>Task account</dt><dd>${acctLink(t.escrow, esc(t.escrow))}${t.locked.lamports ? " · holds " + sol(t.locked.sol) : ""}</dd>
        <dt>Posted by</dt><dd>${acctLink(t.poster)}${t.funded && t.funded.signature ? " · funded in " + txLink(t.funded.signature) : ""}</dd>
        <dt>Reviewer</dt><dd>${acctLink(t.reviewer)}</dd>
        ${t.closed ? `<dt>Closed</dt><dd>${t.closed.reason === "filled" ? "every place was paid" : "the rest went back to the poster" + (t.closed.signature ? " in " + txLink(t.closed.signature) : "")}</dd>` : ""}</dl></div>
      <div class="panel"><h3>Submissions</h3>${submissions.length ? `<div class="list">${submissions.map((c) => `<div class="item"><div><div class="l1">${acctLink(c.contributor)} ${badge(c.status)}${agentTag(c)}${checkedTag(c)}</div><div class="l2 mono">${esc(c.sha256.slice(0, 20))}… · ${what(c)}${checksTag(c.checks)}${c.decided && c.decided.amount ? " · " + num(c.decided.amount, 6) + " " + esc(c.decided.symbol) : c.stock && !c.decided ? " · wants " + esc(c.stock) : ""}${c.decided && c.decided.note ? " · “" + esc(c.decided.note) + "”" : ""}</div></div><div class="acts">${c.decided ? txLink(c.decided.signature, "decision") : c.staked ? txLink(c.staked.signature, "stake") : ""}</div></div>`).join("")}</div>` : `<p class="note">No submission yet.</p>`}
        ${t.places.paid ? `<p class="note">Approved submissions: <a href="${API}/tasks/${esc(t.id)}/export.json" target="_blank" rel="noopener">export.json</a> · <a href="${API}/tasks/${esc(t.id)}/export.csv">export.csv</a></p>` : ""}</div>
    </div><div>
      <div class="panel" id="send"><h3>${t.status === "draft" ? "Fund this task" : "Send your work"}</h3>${send()}</div>
      ${isPoster && t.status === "open" ? `<div class="panel"><h3>Your task</h3><p class="p">Closing stops new submissions. Once the submissions in review are decided, the reviewer sends what is left, ${sol(t.locked.sol)}, back to your wallet.</p><button class="btn warn small" data-act="close" type="button" style="margin-top:14px">Close this task</button></div>` : ""}
      ${t.status === "closing" ? `<div class="panel"><p class="p">Closing. ${t.places.waiting ? t.places.waiting + " submission(s) are still in review. " : ""}The rest goes back to ${acctLink(t.poster)} with the reviewer’s signature.</p></div>` : ""}
    </div></div></div>`;

  const panel = $("#send", page), bar = $(".prog i", panel);
  let picked = null;
  // What the reward buys of each stock at this minute, from one reading of the Raydium prices.
  if ($("#stockpick", panel)) {
    $("#stockpick", panel).onchange = (e) => { if (e.target.name === "stock") { chosen = e.target.value; localStorage.setItem("robodata.stock", chosen); const b = $('[data-act="stake"]', panel); if (b) b.textContent = stakeLabel(); } };
    api("GET", "/prices").then((p) => { for (const s of p.stocks) { const el = $(`[data-buys="${s.symbol}"]`, panel); if (el) el.textContent = "≈ " + num(s.perSol * t.reward.sol, 6); } }).catch(() => {});
  }
  const stakeLabel = () => `Stake ${sol(t.stake.sol)} and send · paid in ${chosen}`;
  const state = (text) => { const el = $("#sendstate", panel); if (el) el.textContent = text; };
  // One path for the three ways: the work is hashed and checked here, before anything is staked.
  const take = async (file, mode, link) => {
    if (file.size > 48 * 1024 * 1024) throw new Failure({ message: "This file is over 48 MB. Send a smaller one." });
    const facts = { ...(await fileFacts(file)), ...(link ? { link } : {}) };
    if (mode === "resume") {
      if (facts.sha256 !== live.sha256) throw new Failure({ message: "This is not what you staked on. Send exactly the same work." });
      await upload(live, file, state, bar);
      toast("Uploaded. Your submission is with the reviewer."); return taskView(page, id);
    }
    state("Checking");
    const read = link ? readLink(link) : null;
    const report = link ? inspect({ link, github: read && read.github ? await askGithub(read.github) : undefined }) : inspect({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
    state("");
    picked = { file, facts };
    const box = $("#picked", panel); box.hidden = false;
    box.innerHTML = `<dl class="kv" style="margin-top:16px"><dt>${link ? "Link" : "File"}</dt><dd>${link ? esc(link) : esc(file.name) + " · " + size(file.size)}</dd><dt>SHA-256</dt><dd class="mono">${facts.sha256}</dd></dl>${reportHtml(report)}
      ${!link && report.passed && /\.urdf$/i.test(file.name) ? `<div id="picked-robot"></div>` : ""}
      ${report.passed ? `<button class="btn fill" data-act="stake" type="button" style="margin-top:16px;width:100%">${esc(stakeLabel())}</button>` : `<p class="note">Fix what is marked above, then hand it in again. Nothing was staked.</p>`}`;
    if ($("#picked-robot", box)) drawRobot($("#picked-robot", box), await file.text(), true).catch(console.warn);
  };
  panel.onchange = async (e) => {
    const input = e.target.closest("input[type=file]"); if (!input || !input.files[0]) return;
    try { await take(input.files[0], input.dataset.mode); } catch (err) { state(""); say(err); input.value = ""; }
  };
  panel.addEventListener("click", (e) => {
    const way = e.target.closest("[data-way]"); if (!way) return;
    $$("[data-way]", panel).forEach((w) => w.classList.toggle("on", w === way));
    $$("[data-pane]", panel).forEach((p) => { p.hidden = p.dataset.pane !== way.dataset.way; });
  });
  page.onclick = (e) => {
    const b = e.target.closest("[data-act]"); if (!b || b.tagName !== "BUTTON") return;
    if (b.dataset.act === "use-code") busy(b, "Checking", async () => {
      const name = $('[name="codeName"]', panel).value.trim(), code = $('[name="code"]', panel).value;
      const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
      if (!"py js ts json jsonl csv txt md yaml yml xml urdf sdf ipynb".split(" ").includes(ext)) throw new Failure({ message: "Give the file a name with its ending, for example solution.py, data.json or scene.xml." });
      if (!code.trim()) throw new Failure({ message: "Paste your code first." });
      await take(new File([code], name, { type: "text/plain" }), b.dataset.mode);
    });
    if (b.dataset.act === "use-link") busy(b, "Checking", async () => {
      const read = readLink($('[name="link"]', panel).value);
      if (!read) throw new Failure({ message: "Give one https link, without a login, a port or spaces." });
      await take(new File([linkFile(read.href)], "link.txt", { type: "text/plain" }), b.dataset.mode, read.href);
    });
    if (b.dataset.act === "stake") busy(b, "Preparing", async (step) => {
      needWallet();
      const made = await api("POST", `/tasks/${id}/submissions`, { json: { contributor: W.address, stock: chosen, ...picked.facts } });
      if (!made.simulation.ok) throw new Failure({ message: "Solana would refuse the stake: this wallet needs " + sol(t.stake.sol) + " plus the network fee." });
      step("Sign in your wallet");
      const signature = await signAndSend(made.transaction);
      step("Waiting for Solana");
      const staked = await until(`/submissions/${made.submission.id}/sync`, signature, (o) => o.submission.status !== "draft");
      await upload(staked.submission, picked.file, step, bar);
      toast("Sent. Your submission is with the reviewer."); taskView(page, id);
    });
    if (b.dataset.act === "fund") busy(b, "Preparing", async (step) => {
      needWallet();
      const made = await api("POST", `/tasks/${id}/fund`);
      if (!made.simulation.ok) throw new Failure({ message: "Solana would refuse it: this wallet needs " + sol(made.pay.sol) + " plus the network fee." });
      step("Sign in your wallet"); const signature = await signAndSend(made.transaction);
      step("Waiting for Solana"); await until(`/tasks/${id}/sync`, signature, (o) => o.task.status !== "draft");
      toast("The reward is locked. Your task is open."); taskView(page, id);
    });
    if (b.dataset.act === "close") busy(b, "Closing", async () => { await api("POST", `/tasks/${id}/close`, { auth: true }); toast("Closed to new submissions."); taskView(page, id); });
  };
}

// ---------------------------------------------------------------- companies
async function postView(page) {
  const stocks = (await api("GET", "/stocks").catch(() => ({ stocks: [] }))).stocks;
  page.innerHTML = `<div class="page"><div class="head"><h1 class="t">Post a task</h1><p>Describe the work, lock the reward, get submissions.</p></div>
    <div class="cols"><form class="panel f" id="post" novalidate>
      <label>Task<input name="title" maxlength="80" required placeholder="Build a kitchen scene for a robot arm simulator" autocomplete="off"></label>
      <label>Instructions for contributors<textarea name="brief" maxlength="1200" required placeholder="What to build, which file to hand in, what makes a submission unusable."></textarea><small>20 to 1,200 characters. This is what the reviewer checks submissions against.</small></label>
      <div class="two"><label>Reward per submission, SOL<input name="rewardSol" type="number" inputmode="decimal" min="0.01" max="50" step="0.01" value="0.05" required></label>
        <label>Number of submissions<input name="places" type="number" inputmode="numeric" min="1" max="200" value="10" required></label></div>
      <p class="err" id="post-err" role="alert" hidden></p>
      <button class="btn fill" type="submit">Lock the reward and open the task</button>
    </form>
    <div><div class="panel"><h3>What you lock</h3><div class="big" id="total">–</div><p class="note" id="buys">&nbsp;</p>
      <dl class="kv" style="margin-top:16px"><dt>Stake asked per submission</dt><dd id="stake">–</dd><dt>Where it waits</dt><dd>an account of its own, moved only by the reviewer’s signature</dd><dt>If you close early</dt><dd>what is left comes back to your wallet</dd></dl></div>
      <div class="panel" id="mine"><h3>Your tasks</h3><p class="note">${W.address ? "Loading…" : "Connect your wallet to see the tasks you posted."}</p></div></div></div></div>`;
  const form = $("#post", page), val = (n) => form.elements[n].value;
  let timer;
  const recompute = () => {
    const reward = Number(val("rewardSol")), places = Number(val("places"));
    $("#total", page).textContent = reward > 0 && places > 0 ? sol(reward * places) : "–";
    $("#stake", page).textContent = reward > 0 ? sol(Math.min(0.05, Math.max(0.002, reward * 0.05))) : "–";
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const buys = $("#buys", page); if (!buys) return;   // the view was left before the quote was asked
      if (!(reward >= 0.01 && reward <= 50)) { buys.innerHTML = "&nbsp;"; return; }
      buys.textContent = "Each contributor picks the stock they are paid in" + (stocks.length ? ": " + stocks.map((s) => s.symbol).join(", ") + "." : ".");
    }, 450);
  };
  form.oninput = recompute; recompute();
  form.onsubmit = (e) => {
    e.preventDefault();
    const err = $("#post-err", page); err.hidden = true;
    busy($("button[type=submit]", form), "Preparing", async (step) => {
      try {
        needWallet();
        const made = await api("POST", "/tasks", { json: { poster: W.address, title: val("title"), brief: val("brief"), rewardSol: Number(val("rewardSol")), places: Number(val("places")) } });
        if (!made.simulation.ok) throw new Failure({ message: "Solana would refuse it: this wallet needs " + sol(made.pay.sol) + " plus the network fee." });
        step("Sign in your wallet"); const signature = await signAndSend(made.transaction);
        step("Waiting for Solana"); await until(`/tasks/${made.task.id}/sync`, signature, (o) => o.task.status !== "draft");
        toast("The reward is locked. Your task is open."); location.hash = "#/task/" + made.task.id;
      } catch (e2) { err.textContent = e2.message; err.hidden = false; throw e2; }
    });
  };
  if (W.address) api("GET", "/wallets/" + W.address).then((p) => {
    $("#mine", page).innerHTML = `<h3>Your tasks</h3>` + (p.tasks.length ? `<div class="list">${p.tasks.map((t) => `<a class="item" href="#/task/${esc(t.id)}"><div><div class="l1">${esc(t.title)}</div><div class="l2">${t.places.paid} of ${t.places.total} paid · ${sol(t.reward.sol)} per submission</div></div><div class="acts">${badge(t.status)}</div></a>`).join("")}</div>` : `<p class="note">No task posted from this wallet yet.</p>`);
  }).catch(() => {});
}

// ---------------------------------------------------------------- earnings
async function earningsView(page) {
  if (!W.address) { page.innerHTML = `<div class="page"><div class="head"><h1 class="t">Earnings</h1></div><div class="empty">Connect your wallet to see your submissions and what they paid.<br><br><button class="btn wallet" type="button" id="e-connect">Connect wallet</button></div></div>`; $("#e-connect", page).onclick = connect; return; }
  page.innerHTML = `<div class="page"><p class="note">Loading…</p></div>`;
  const p = await api("GET", "/wallets/" + W.address).catch((e) => { say(e); return { submissions: [], earned: [] }; });
  const sums = {}; for (const e of p.earned) sums[e.symbol] = (sums[e.symbol] || 0) + e.amount;
  page.innerHTML = `<div class="page"><div class="head"><h1 class="t">Earnings</h1><p class="mono">${esc(W.address)}</p></div>
    <div class="panel"><h3>Paid to this wallet</h3>${Object.keys(sums).length ? `<div class="big">${Object.entries(sums).map(([s, a]) => `${num(a, 6)} ${esc(s)}`).join(" · ")}</div><p class="note">${p.earned.length} approved submission(s). The tokens are in your wallet.</p>` : `<p class="note">Nothing yet. <a href="#/tasks">Pick a task</a>.</p>`}</div>
    <div class="panel"><h3>Your submissions</h3>${p.submissions.length ? `<div class="list">${p.submissions.map((c) => `<a class="item" href="#/task/${esc(c.task)}"><div><div class="l1">${esc(c.taskTitle || c.task)}</div><div class="l2">${when(c.created)} · stake ${sol(c.stake.sol)}${c.decided && c.decided.amount ? " · " + num(c.decided.amount, 6) + " " + esc(c.decided.symbol) : ""}${c.decided && c.decided.note ? " · “" + esc(c.decided.note) + "”" : ""}</div></div><div class="acts">${checkedTag(c)}${badge(c.status === "draft" ? "draft" : c.status)}</div></a>`).join("")}</div>` : `<p class="note">No submission sent from this wallet.</p>`}</div></div>`;
}

// ---------------------------------------------------------------- review
async function reviewView(page) {
  page.innerHTML = `<div class="page"><p class="note">Loading…</p></div>`;
  let q;
  try { q = await api("GET", "/review"); } catch (e) { page.innerHTML = `<div class="page"><div class="empty">${esc(e.message)}</div></div>`; return; }
  const me = !!q.reviewer && W.address === q.reviewer;
  page.innerHTML = `<div class="page"><div class="head"><h1 class="t">Review</h1><p>Every submission waiting for a decision. ${q.reviewer ? "Decisions are signed by " + acctLink(q.reviewer) + "." : "Decisions are signed by the reviewer wallet."}</p></div>
    ${me ? "" : `<div class="panel"><p class="p">The queue is public. Opening a submission and deciding need the reviewer wallet${W.address ? "; the wallet connected here is " + short(W.address) : ""}.</p></div>`}
    <div class="panel"><h3>Submissions</h3>${q.submissions.length ? `<div class="list">${q.submissions.map((c) => `<div class="item" data-submission="${esc(c.id)}"><div><div class="l1">${esc(c.taskTitle)} ${badge(c.status)}${agentTag(c)}<span data-seen>${checkedTag(c)}</span></div><div class="l2">${acctLink(c.contributor)} · ${what(c)}${checksTag(c.checks)} · reward ${sol(c.reward.sol)} in ${esc(c.stock)} · <a class="tx" href="#/task/${esc(c.task)}">task</a></div></div>
      <div class="acts">${me ? `${c.checked ? "" : `<button class="btn line small seen" data-act="checked" type="button">Checked</button>`}${c.status === "pending" ? `<button class="btn line small" data-act="watch" type="button">Open</button><button class="btn fill small" data-act="pay" type="button">Pay in ${esc(c.stock)}</button>` : ""}<button class="btn warn small" data-act="reject" type="button">Reject</button><button class="btn line small" data-act="return" type="button">Hand back</button>` : ""}</div>
      ${me ? `<input class="why" data-why aria-label="Reason, shown to the contributor" placeholder="Reason for a rejection, shown to the contributor" maxlength="280" style="grid-column:1/-1;background:#000;border:1px solid var(--line2);border-radius:10px;padding:10px 12px;min-height:44px;font-size:15px">` : ""}</div>`).join("")}</div>` : `<p class="note">No submission is waiting.</p>`}</div>
    ${q.closing.length ? `<div class="panel"><h3>Tasks closing</h3><div class="list">${q.closing.map((t) => `<div class="item" data-task="${esc(t.id)}"><div><div class="l1">${esc(t.title)}</div><div class="l2">${sol(t.locked.sol)} to send back to ${acctLink(t.poster)} · ${t.places.waiting} submission(s) in review</div></div><div class="acts">${me ? `<button class="btn fill small" data-act="refund" type="button">Refund</button>` : ""}</div></div>`).join("")}</div></div>` : ""}</div>`;
  page.onclick = (e) => {
    const b = e.target.closest("button[data-act]"); if (!b) return;
    const item = b.closest(".item"), submission = item.dataset.submission, act = b.dataset.act;
    // one click, no transaction: the reviewer's tick, shown to everyone
    if (act === "checked") return busy(b, "Saving", async () => {
      const out = await api("POST", `/review/submissions/${submission}/checked`, { auth: true });
      const row = q.submissions.find((x) => x.id === submission); row.checked = out.submission.checked;
      $("[data-seen]", item).innerHTML = checkedTag(row); b.hidden = true;
    });
    if (act === "watch") return busy(b, "Loading", async (step) => {
      const c = q.submissions.find((x) => x.id === submission), chunks = [];
      for (let n = 0; n < c.parts.total; n++) { step(`Loading ${n + 1}/${c.parts.total}`); const res = await api("GET", `/submissions/${submission}/parts/${n}`, { auth: true }); chunks.push(await res.arrayBuffer()); }
      // The work is never opened as a page: a picture shows, text is shown as text, a link is shown as a
      // link, and a file can be saved under its name. The automatic checks are run again here, on what
      // was really uploaded.
      const ext = c.name.split(".").pop().toLowerCase(), media = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" }[ext];
      const blob = new Blob(chunks, { type: media || "application/octet-stream" }), url = URL.createObjectURL(blob);
      let box = $(".opened", item); if (!box) { box = document.createElement("div"); box.className = "opened"; item.append(box); }
      box.textContent = "";
      const add = (tag, set) => { const el = document.createElement(tag); set(el); box.append(el); return el; };
      let report;
      if (c.kind === "link") {
        const href = (await blob.text()).trim(), read = readLink(href);
        if (read) add("a", (el) => { el.className = "tx"; el.href = read.href; el.target = "_blank"; el.rel = "noopener noreferrer"; el.textContent = read.href; });
        else add("pre", (el) => { el.textContent = href.slice(0, 400); });
        report = inspect({ link: href, github: read && read.github ? await askGithub(read.github) : undefined });
      } else {
        if (c.kind === "image") add("img", (el) => { el.alt = c.name; el.src = url; });
        else if (c.kind === "data" || c.kind === "code" || ext === "urdf" || ext === "xml" || ext === "sdf") { const text = await blob.slice(0, 12000).text(); add("pre", (el) => { el.textContent = text + (blob.size > 12000 ? "\n…" : ""); }); }
        if (ext === "urdf") { const el = add("div", () => {}); drawRobot(el, await blob.text(), true).catch(console.warn); }
        add("a", (el) => { el.className = "btn line small"; el.href = url; el.download = c.name; el.textContent = "Save " + c.name; });
        report = inspect({ name: c.name, bytes: new Uint8Array(await blob.arrayBuffer()) });
      }
      add("div", (el) => { el.style.width = "100%"; el.innerHTML = reportHtml(report); });
      add("p", (el) => { el.className = "note"; el.textContent = c.kind === "link" ? "This link comes from a stranger. Look at where it goes before you run anything from it." : "This file comes from a stranger. Read it before you run anything from it."; });
    });
    if (act === "refund") return busy(b, "Preparing", async (step) => {
      const made = await api("POST", `/review/tasks/${item.dataset.task}/refund`, { auth: true });
      step("Sign in your wallet"); const signature = await signAndSend(made.transaction);
      step("Waiting for Solana"); await until(`/tasks/${item.dataset.task}/sync`, signature, (o) => o.task.status === "closed");
      toast(`Refunded ${sol(made.refund.sol)}. ${txLink(signature)}`); reviewView(page);
    });
    busy(b, "Preparing", async (step) => {
      const why = $("[data-why]", item).value.trim();
      const made = await api("POST", `/review/submissions/${submission}/${act}`, { auth: true, json: why ? { note: why } : {} });
      step(made.quote ? `Sign: ≈ ${num(made.quote.out, 6)} ${made.quote.symbol}` : "Sign in your wallet");
      const signature = await signAndSend(made.transaction);
      step("Waiting for Solana"); const done = await until(`/submissions/${submission}/sync`, signature, (o) => !["staked", "pending"].includes(o.submission.status));
      toast(`${esc(stateWord[done.submission.status])}${done.submission.decided.amount ? ": " + num(done.submission.decided.amount, 6) + " " + esc(done.submission.decided.symbol) : ""}. ${txLink(signature)}`); reviewView(page);
    });
  };
}

// ---------------------------------------------------------------- docs
async function docsView(page) {
  const base = location.origin + location.pathname.replace(/[^/]*$/, "") + API;
  const R = [
    ["GET", "/health", "What runs, the reviewer address, the rules, the totals."],
    ["GET", "/tasks?status=open|closing|closed|all", "Tasks, with the reward locked for each and the stocks a contributor can choose."],
    ["GET", "/tasks/{task}", "One task and its submissions."],
    ["POST", "/tasks", "Create a task. Returns the unsigned transaction that locks the reward."],
    ["POST", "/tasks/{task}/sync", "Read Solana again for this task."],
    ["POST", "/tasks/{task}/submissions", "Declare a submission: a file (sha256, bytes, name) or a link (sha256, link), and the stock to be paid in (stock). Returns the unsigned stake transaction."],
    ["PUT", "/submissions/{submission}/parts/{n}", "Upload one 3 MB piece of the submission. Signed in as the staking wallet."],
    ["POST", "/submissions/{submission}/seal", "Check the upload against the staked hash, run the automatic checks and queue it for review."],
    ["POST", "/submissions/{submission}/sync", "Read Solana again for this submission."],
    ["GET", "/review", "The public review queue."],
    ["POST", "/review/submissions/{submission}/checked", "Reviewer only. Marks the submission as checked: a note shown to everyone, no transaction."],
    ["POST", "/review/submissions/{submission}/pay|reject|return", "Reviewer only. Returns the unsigned decision transaction."],
    ["POST", "/review/tasks/{task}/refund", "Reviewer only. Returns what is left to the poster."],
    ["GET", "/tasks/{task}/export.json · export.csv", "Approved submissions of a task."],
    ["GET", "/submissions/{submission}/parts/{n}", "A piece of a submission, for the reviewer, the author, and the poster once approved."],
    ["GET", "/wallets/{address}", "Submissions sent and tasks posted by a wallet."],
    ["GET", "/prices", "What 0.1 SOL buys of each stock on Raydium now."],
    ["GET", "/quote?stock=NVDAx&sol=0.05", "What one reward buys."],
    ["GET", "/stocks/{symbol}", "The issuer’s controls over a stock token, read on Solana."],
    ["GET", "/tx/{signature}", "A transaction read back: memos, signers, what moved."],
    ["POST", "/send", "Relay a signed transaction. Only this market’s transactions are carried."],
  ];
  page.innerHTML = `<div class="page docs"><div class="head"><h1 class="t">Docs</h1><p>How the market settles, and every route of its API.</p></div>
    <div class="panel"><h3 style="margin-top:0">Base address</h3><code class="mono">${esc(base)}</code><p class="note">JSON in, JSON out. No key, no account. Errors come as <code>{ "error": code, "message": text }</code>.</p></div>
    <h3>Where the money waits</h3>
    <p>Each task has an account of its own on Solana, and so does each submission’s stake. Their addresses come from the reviewer’s public key and the id, by the System Program’s “create with seed” rule: SHA-256 of the reviewer key, the text <code>task:{id}</code> or <code>submission:{id}</code>, and the System Program’s address. Anyone can recompute them. Only a transaction signed by the reviewer can move what they hold.</p>
    <h3>The five transactions</h3>
    <div class="scroll"><table class="table"><thead><tr><th>Memo</th><th>Signed by</th><th>What it does</th></tr></thead><tbody id="memos"></tbody></table></div>
    <h3>Signing in</h3>
    <p>Uploading, opening a submission and reviewing ask who you are. Your wallet signs a short text with the time in it; send the address, the time and the signature in the headers <code>x-wallet</code>, <code>x-time</code>, <code>x-signature</code> (base64). Nothing is stored. A sign-in lasts 12 hours.</p>
    <h3>Routes</h3>
    <div class="scroll"><table class="table"><thead><tr><th></th><th>Route</th><th>What it does</th></tr></thead><tbody>${R.map(([m, r, d]) => `<tr><td><code>${m}</code></td><td><code>${esc(r)}</code></td><td>${esc(d)}</td></tr>`).join("")}</tbody></table></div>
    <h3>Robots MCP</h3>
    <p>The same market is offered as Model Context Protocol tools at <code>${esc(location.origin + location.pathname.replace(/[^/]*$/, "") + MCP)}</code>: one JSON-RPC message per POST, no session, no key. <a href="${API}/mcp" target="_blank" rel="noopener">${API}/mcp</a> lists the tools. The ones that move SOL return an unsigned transaction; the agent’s wallet signs it and <code>send_signed_transaction</code> carries it.</p>
    <h3>Agents</h3>
    <p>An agent needs a wallet of its own to stake. <a href="agent/robodata-agent.mjs" target="_blank" rel="noopener">robodata-agent.mjs</a> is one file with no dependency that makes one and works a task from start to finish: <code>wallet</code>, <code>tasks</code>, <code>task</code>, <code>check</code>, <code>submit</code>, <code>status</code>. It reads each transaction before signing and signs only the stake of its own submission, never above 0.05 SOL. A submission can carry an <code>agent</code> name (a field of <code>POST /tasks/{task}/submissions</code>); it is shown next to the work and is a label, not a proof.</p>
    <h3>Robot viewer</h3>
    <p>A URDF file is read by <a href="source/lib/urdf.mjs.txt" target="_blank" rel="noopener">urdf.mjs</a>, the same file in the page and on the server. In the page it draws the robot in dots and moves its joints inside their limits: <a href="#/viewer">open the viewer</a>. On the server it is an automatic check: a URDF that is not one robot holding together is refused before any stake. Boxes, cylinders and spheres are drawn; mesh files are not loaded.</p>
    <h3>Automatic review</h3>
    <p>Approving is a transaction signed by the reviewer wallet, and this server holds no key. The reviewer can run <a href="source/scripts/reviewer.mjs.txt" target="_blank" rel="noopener">reviewer.mjs</a> on their own machine: it pays a code file that holds what the task’s instructions name (the functions, the number of tests, the language), hands the stake back with the reason when it does not, and leaves the rest for a person. It reads the work, it does not run it, and it pays at most 1 SOL in 24 hours. Before signing it reads the transaction and asks Solana to simulate it: only this task’s reward and this submission’s stake may move, and the stock must arrive in the contributor’s own token account.</p>
    <h3>Try it</h3>
    <pre class="code" id="curl">curl ${esc(base)}/health</pre><pre class="code" id="live" style="margin-top:10px">…</pre></div>`;
  try {
    const h = health || (health = await api("GET", "/health")), p = h.rules.memoPrefix;
    $("#memos", page).innerHTML = [
      [`${p}task:{task}`, "the poster", "locks reward × submissions in the task account"],
      [`${p}submission:{submission}:{sha256}:{stock}`, "the contributor", "puts the stake in the submission account and writes the file’s hash and the stock chosen for the payout"],
      [`${p}paid:{submission}`, "the reviewer", "reward out of the task account, Raydium swap, stock to the contributor, stake back"],
      [`${p}rejected:{submission}`, "the reviewer", "stake to the poster"],
      [`${p}returned:{submission}`, "the reviewer", "stake back to the contributor, submission not judged"],
      [`${p}refund:{task}`, "the reviewer", "what is left in the task account back to the poster"],
    ].map(([a, b, c]) => `<tr><td><code>${esc(a)}</code></td><td>${b}</td><td>${c}</td></tr>`).join("");
    $("#live", page).textContent = JSON.stringify(h, null, 2);
  } catch (e) { $("#live", page).textContent = e.message; }
}

// ---------------------------------------------------------------- router
const LINKS = { x: "", github: "", source: "", ca: "" };
function paintName() { if (health) $$("[data-name]").forEach((el) => { el.textContent = health.name.toLowerCase(); }); }
function paintLinks() {
  for (const [id, url] of [["x-link", LINKS.x], ["x-foot", LINKS.x], ["gh-link", LINKS.github || LINKS.source], ["gh-foot", LINKS.github || LINKS.source]]) { const a = $("#" + id); if (url) a.href = url; else a.removeAttribute("href"); }
  // The token's contract address, when there is one: shown short, copied whole.
  const ca = $("#ca"), has = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(LINKS.ca || "");
  ca.hidden = !has; $("#bar").classList.toggle("has-ca", has);
  if (has) {
    $("span", ca).textContent = short(LINKS.ca); ca.title = LINKS.ca; ca.setAttribute("aria-label", "Copy the contract address " + LINKS.ca);
    ca.onclick = async () => { try { await navigator.clipboard.writeText(LINKS.ca); toast("Contract address copied."); } catch { toast(esc(LINKS.ca)); } };
  }
}
async function route() {
  const [name, arg] = location.hash.replace(/^#\/?/, "").split("/");
  const views = { tasks: tasksView, task: taskView, post: postView, earnings: earningsView, review: reviewView, docs: docsView };
  const page = $("#page"), isHome = !views[name];
  $('[data-view="home"]').hidden = !isHome; page.hidden = isHome;
  $$("[data-nav]").forEach((a) => a.classList.toggle("on", a.dataset.nav === (name === "task" ? "tasks" : name)));
  if (isHome) { page.innerHTML = ""; await home(); if (name === "mcp" || name === "agents" || name === "viewer") for (const wait of [0, 500, 1400]) setTimeout(() => { if (location.hash === "#/" + name) $("#" + name).scrollIntoView(); }, wait); return; }
  page.onclick = null; page.innerHTML = "";
  scrollTo(0, 0);
  try { await views[name](page, arg); } catch (e) { say(e); }
}
addEventListener("hashchange", route);
fetch("links.json").then((r) => (r.ok ? r.json() : {})).then((l) => { Object.assign(LINKS, l); paintLinks(); }).catch(() => {}).finally(() => { paintLinks(); });
paintWallet(); route();
// a wallet connected on an earlier visit comes back without a prompt
setTimeout(() => { let name = ""; try { name = localStorage.getItem("market.wallet") || ""; } catch {} const w = usable().find((x) => x.name === name); if (w && !W.address) connectWith(w, true).catch(() => {}); }, 400);
