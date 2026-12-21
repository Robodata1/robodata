// Assembles the folder that is sent to the host. Nothing is sent by this script.
//
//   node scripts/deploy.mjs [https://public-address] [reviewer-address]
//
// Both are remembered in data/ (private) and written into lib/site.json of the output: the hosted
// function never takes its address from a request. The reviewer is a public address; no key is asked.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { NAME, TAG } from "../lib/config.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const folder = TAG;
const out = path.join(root, "..", "..", "online", folder);
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const kept = (f) => { try { return read(f).trim(); } catch { return ""; } };

const site = (process.argv[2] || kept("data/site.txt")).replace(/\/+$/, "");
const reviewer = process.argv[3] || kept("data/reviewer.txt");
if (!/^https:\/\/[a-z0-9.-]+$/.test(site)) { console.error("Give the public address: node scripts/deploy.mjs https://example.com <reviewer-address>"); process.exit(1); }
if (reviewer) try { if (!PublicKey.isOnCurve(new PublicKey(reviewer).toBytes())) throw 0; } catch { console.error("Give the reviewer wallet's public address (a normal wallet address) as the second argument."); process.exit(1); }
if (reviewer === "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM") { console.error("That is the stand-in address of development runs. Give the real reviewer wallet."); process.exit(1); }

let links = {};
try { links = JSON.parse(read("site/links.json")); } catch { /* none */ }
if (!links.github && !links.source) links.source = site + "/source/";

let banned = [];
try { banned = read("data/never-publish.txt").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")); } catch { console.error("data/never-publish.txt is missing: refusing to assemble."); process.exit(1); }
// written in pieces so that this line does not look like a secret itself
const SECRET = new RegExp("(-----BEGIN [A-Z ]*PRIVATE " + "KEY-----|\\bgh" + "p_[A-Za-z0-9]{30,}|\\bvercel_blob" + "_rw_[A-Za-z0-9_]+|\\[\\s*(\\d{1,3}\\s*,\\s*){63}\\d{1,3}\\s*\\])");
const refused = [], files = [];
const add = (target, content) => {
  if (typeof content === "string") {
    const low = content.toLowerCase();
    for (const w of banned) if (low.includes(w.toLowerCase())) refused.push(target + ' contains "' + w + '"');
    if (SECRET.test(content)) refused.push(target + " looks like it holds a secret");
  }
  files.push([target, content]);
};

add("api/index.mjs", read("api/index.mjs"));
const LIB = ["app.mjs", "config.mjs", "inspect.mjs", "market.mjs", "mcp.mjs", "proof.mjs", "raydium.mjs", "solana.mjs", "stocks.mjs", "store.mjs", "urdf.mjs"];
for (const f of LIB) add("lib/" + f, read("lib/" + f));
add("lib/site.json", JSON.stringify({ site, reviewer, links: Object.fromEntries(Object.entries(links).filter(([, v]) => v)) }, null, 2) + "\n");

// A picture is kept an hour by browsers, so each one is asked for under a name that changes with its
// content: a new picture is seen at once, never mixed with the old one.
const assets = fs.readdirSync(path.join(root, "site", "assets"));
const stamp = (text) => assets.reduce((t, f) => t.replaceAll("assets/" + f, () => "assets/" + f + "?v=" + crypto.createHash("sha256").update(fs.readFileSync(path.join(root, "site", "assets", f))).digest("hex").slice(0, 10)), text);
// The page's own files get the same treatment, and the page learns the name of this build: a tab left
// open asks for version.txt when it changes view, and reloads itself when a newer build is out.
const tag = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 10);
const made = Object.fromEntries(["index.html", "style.css", "app.js", "hero.js", "robot.js"].map((f) => [f, stamp(read("site/" + f).replaceAll("%%SITE%%", site))]));
// the robot reader is asked for under a name that changes with it, by the checks and by the viewer alike
const reader = read("lib/urdf.mjs");
const checks = read("lib/inspect.mjs").replaceAll('"./urdf.mjs"', () => '"./urdf.mjs?v=' + tag(reader) + '"');
made["robot.js"] = made["robot.js"].replaceAll('"./urdf.mjs"', () => '"./urdf.mjs?v=' + tag(reader) + '"');
const build = tag(Object.values(made).join("") + checks + reader + assets.map((f) => tag(fs.readFileSync(path.join(root, "site", "assets", f)))).join(""));
made["app.js"] = made["app.js"].replaceAll("%%BUILD%%", build).replaceAll('"./inspect.mjs"', () => '"./inspect.mjs?v=' + tag(checks) + '"').replaceAll('"./robot.js"', () => '"./robot.js?v=' + tag(made["robot.js"]) + '"');
for (const f of ["style.css", "app.js", "hero.js"]) made["index.html"] = made["index.html"].replaceAll('"' + f + '"', () => '"' + f + "?v=" + tag(made[f]) + '"');
for (const [f, text] of Object.entries(made)) add("public/" + f, text);
add("public/inspect.mjs", checks);
add("public/urdf.mjs", reader);
add("public/version.txt", build);
// the agent kit: one file an agent runs, and the skill that tells an agent how to use it
add("public/agent/robodata-agent.mjs", read("agent/robodata-agent.mjs").replaceAll("https://www.robodata-o.com", site));
add("public/agent/SKILL.md", read("agent/SKILL.md").replaceAll("https://www.robodata-o.com", site));
add("public/links.json", JSON.stringify(links, null, 2) + "\n");
for (const f of fs.readdirSync(path.join(root, "site", "assets"))) add("public/assets/" + f, fs.readFileSync(path.join(root, "site", "assets", f)));

const sources = ["README.md", "package.json", "api/index.mjs", ...LIB.map((f) => "lib/" + f), "lib/devchain.mjs", "lib/serve.mjs", "scripts/check-mainnet.mjs", "scripts/check-live.mjs", "scripts/deploy.mjs", "scripts/reviewer.mjs", "test/reviewer.test.mjs", "agent/robodata-agent.mjs", "agent/SKILL.md", "test/agent.test.mjs", "test/fakes.mjs", "test/market.test.mjs", "test/mcp.test.mjs", "site/index.html", "site/style.css", "site/app.js", "site/hero.js", "site/robot.js", "test/urdf.test.mjs", "test/inspect.test.mjs"];
const rows = [];
for (const f of sources) { const text = read(f); add("public/source/" + f + ".txt", text); rows.push(`<li><a href="${f}.txt">${f}</a><span>${text.split("\n").length.toLocaleString("en-US")} lines</span></li>`); }
add("public/source/index.html", `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${NAME} · source</title><link rel="icon" href="../assets/logo.png">
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500&family=DM+Mono:wght@400&display=swap" rel="stylesheet">
<style>
body{margin:0;background:#000;color:#F3F5FA;font-family:Outfit,system-ui,sans-serif;font-size:17px;line-height:1.55}
main{max-width:760px;margin:0 auto;padding:56px 20px 80px}
h1{font-weight:300;font-size:40px;letter-spacing:-.02em;margin:0 0 10px}
p{color:#A9B0C0;margin:0 0 14px}a{color:#F3F5FA;text-underline-offset:3px;text-decoration-color:#2F6BFF}
ul{list-style:none;padding:0;margin:28px 0 0;border-top:1px solid #1B1F2A}
li{display:flex;justify-content:space-between;gap:16px;align-items:center;min-height:48px;border-bottom:1px solid #1B1F2A;font-family:"DM Mono",monospace;font-size:14px}
li a{padding:12px 0;flex:1}li span{color:#7E8799;font-size:12px;white-space:nowrap}
</style></head><body><main>
<p><a href="../">← ${NAME.toLowerCase()}</a></p>
<h1>Source</h1>
<p>The code that runs this market, file by file, as it is deployed. The server holds no key: read <a href="lib/solana.mjs.txt">lib/solana.mjs</a> for the transactions it builds and <a href="lib/market.mjs.txt">lib/market.mjs</a> for the rules.</p>
<ul>
${rows.join("\n")}
</ul>
</main></body></html>
`);

const pkg = JSON.parse(read("package.json"));
add("package.json", JSON.stringify({ name: folder, version: pkg.version, private: true, type: "module", engines: { node: ">=20" }, dependencies: pkg.dependencies, overrides: pkg.overrides }, null, 2) + "\n");
add("vercel.json", JSON.stringify({
  $schema: "https://openapi.vercel.sh/vercel.json",
  framework: null, buildCommand: "", outputDirectory: "public", cleanUrls: false,
  functions: { "api/index.mjs": { includeFiles: "lib/**", maxDuration: 60, memory: 1024 } },
  rewrites: [{ source: "/mcp", destination: "/api/index?__path=mcp" }, { source: "/api/:path*", destination: "/api/index?__path=:path*" }],
  headers: [
    { source: "/assets/(.*)", headers: [{ key: "cache-control", value: "public, max-age=3600" }] },
    { source: "/source/(.*)\\.txt", headers: [{ key: "content-type", value: "text/plain; charset=utf-8" }] },
    { source: "/agent/(.*)", headers: [{ key: "content-type", value: "text/plain; charset=utf-8" }, { key: "cache-control", value: "no-cache" }, { key: "access-control-allow-origin", value: "*" }] },
  ],
}, null, 2) + "\n");

if (refused.length) { console.error("Refused. Nothing was written:\n  " + refused.join("\n  ")); process.exit(1); }
for (const entry of fs.existsSync(out) ? fs.readdirSync(out) : []) { if (entry !== ".vercel") fs.rmSync(path.join(out, entry), { recursive: true, force: true }); }
let bytes = 0;
for (const [target, content] of files) { const file = path.join(out, target); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); bytes += Buffer.byteLength(content); }
fs.writeFileSync(path.join(root, "data", "site.txt"), site + "\n");
if (reviewer) fs.writeFileSync(path.join(root, "data", "reviewer.txt"), reviewer + "\n");
console.log(`Assembled ${files.length} files, ${(bytes / 1e6).toFixed(2)} MB, for ${site} (${reviewer ? "reviewer " + reviewer : "NO REVIEWER: the market reads and quotes, and locks nothing"})`);
console.log("Folder: online/" + folder);
