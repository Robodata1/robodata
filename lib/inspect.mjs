// The automatic checks run on every submission. The same file runs in the browser, before a stake is
// placed, and on the server, when the upload is sealed. No dependency, no network except one optional
// question to GitHub about a public repository.
//
// A check says whether the file is what it claims to be (it opens, it parses, it is not empty). It does
// not say whether the work answers the task: that stays the reviewer's decision.

import { readRobot } from "./urdf.mjs";

const TEXT = ["json", "jsonl", "csv", "txt", "md", "yaml", "yml", "py", "ipynb", "js", "ts", "urdf", "xml", "sdf"];
const row = (check, ok, detail, soft = false) => ({ check, ok, detail, ...(soft ? { soft: true } : {}) });
const starts = (bytes, sig) => sig.every((b, i) => bytes[i] === b);
const u32 = (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const u16 = (b, at) => b[at] | (b[at + 1] << 8);

// ---- links -------------------------------------------------------------------------------------

// A link is kept only if it is a plain https address: no login in it, no port, no bare IP address.
export function readLink(given) {
  const text = String(given || "").trim();
  if (!text || text.length > 300 || /\s/.test(text)) return null;
  let url; try { url = new URL(text); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const github = url.hostname.toLowerCase() === "github.com" && parts.length >= 2 && /^[\w.-]+$/.test(parts[0]) && /^[\w.-]+$/.test(parts[1])
    ? { owner: parts[0], repo: parts[1].replace(/\.git$/, "") } : null;
  return { href: url.href, host: url.hostname.toLowerCase(), ...(github ? { github } : {}) };
}
// What a link submission stores as its file: the address and a line break. Its SHA-256 is what is staked.
export const linkFile = (href) => href + "\n";

// Asks GitHub about a public repository. Returns null when GitHub cannot be asked (no answer, limit).
export async function askGithub({ owner, repo }, fetcher = globalThis.fetch) {
  if (!fetcher) return null;
  try {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 4000);
    const res = await fetcher(`https://api.github.com/repos/${owner}/${repo}`, { headers: { accept: "application/vnd.github+json" }, signal: stop.signal });
    clearTimeout(timer);
    if (res.status === 404) return { found: false };
    if (!res.ok) return null;
    const r = await res.json();
    return { found: true, private: !!r.private, empty: !r.size, branch: r.default_branch || "", pushed: r.pushed_at || "", language: r.language || "", fork: !!r.fork };
  } catch { return null; }
}

// ---- small readers -----------------------------------------------------------------------------

function balanced(text, ext) {
  const open = { "(": ")", "[": "]", "{": "}" }, close = new Set([")", "]", "}"]), stack = [];
  const py = ext === "py";
  for (let i = 0; i < text.length; i++) {
    const c = text[i], two = text.slice(i, i + 2), three = text.slice(i, i + 3);
    if (py && c === "#") { i = text.indexOf("\n", i); if (i < 0) break; continue; }
    if (!py && two === "//") { i = text.indexOf("\n", i); if (i < 0) break; continue; }
    if (!py && two === "/*") { i = text.indexOf("*/", i + 2); if (i < 0) return false; i++; continue; }
    if (py && (three === '"""' || three === "'''")) { i = text.indexOf(three, i + 3); if (i < 0) return false; i += 2; continue; }
    if (c === '"' || c === "'" || (!py && c === "`")) {
      let j = i + 1;
      while (j < text.length && text[j] !== c) { if (text[j] === "\\") j++; if (c !== "`" && text[j] === "\n") break; j++; }
      i = j; continue;
    }
    if (open[c]) stack.push(open[c]);
    else if (close.has(c)) { if (stack.pop() !== c) return false; }
  }
  return stack.length === 0;
}

function csvRows(text) {
  const rows = []; let cells = 1, quoted = false, any = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"') { if (text[i + 1] === '"') i++; else quoted = false; } continue; }
    if (c === '"') { quoted = true; any = true; }
    else if (c === ",") { cells++; any = true; }
    else if (c === "\n") { if (any || cells > 1) rows.push(cells); cells = 1; any = false; }
    else if (c !== "\r") any = true;
  }
  if (any || cells > 1) rows.push(cells);
  return rows;
}

function markup(text) {
  const stack = []; let root = "";
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>/g;
  const clean = text.replace(/<!--[\s\S]*?-->/g, "").replace(/<\?[\s\S]*?\?>/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "").replace(/<!DOCTYPE[^>]*>/gi, "");
  let m, count = 0;
  while ((m = tag.exec(clean))) {
    count++;
    if (m[1]) { if (stack.pop() !== m[2]) return { ok: false, root, count }; }
    else { if (!root) root = m[2]; if (!m[4]) stack.push(m[2]); }
  }
  return { ok: count > 0 && stack.length === 0, root, count };
}

function zipEntries(bytes) {
  if (!starts(bytes, [0x50, 0x4b, 0x03, 0x04]) && !starts(bytes, [0x50, 0x4b, 0x05, 0x06])) return null;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 66000); at--) {
    if (bytes[at] === 0x50 && bytes[at + 1] === 0x4b && bytes[at + 2] === 0x05 && bytes[at + 3] === 0x06) return u16(bytes, at + 10);
  }
  return null;
}

// ---- the report --------------------------------------------------------------------------------

// file: { name, bytes: Uint8Array }, or { link } for a link. github: answer of askGithub, undefined when
// it was not asked, null when it could not be reached.
export function inspect({ name = "", bytes, link, github }) {
  const checks = [];
  if (link !== undefined) {
    const read = readLink(link);
    checks.push(row("A plain https link", !!read, read ? read.host : "Give one https address, without a login, a port or spaces."));
    if (read && read.github) {
      const where = `${read.github.owner}/${read.github.repo}`;
      if (github === undefined) checks.push(row("GitHub repository", true, `${where} · not asked yet`, true));
      else if (github === null) checks.push(row("GitHub repository", true, `${where} · GitHub did not answer, so it was not checked`, true));
      else if (!github.found) checks.push(row("GitHub repository", false, `${where} was not found. It must exist and be public.`));
      else if (github.private) checks.push(row("GitHub repository", false, `${where} is private. Make it public so it can be read.`));
      else {
        checks.push(row("GitHub repository", true, `${where} · public · branch ${github.branch}${github.language ? " · " + github.language : ""}`));
        checks.push(row("The repository holds code", !github.empty, github.empty ? "It is empty." : `last push ${String(github.pushed).slice(0, 10)}`));
      }
    } else if (read) checks.push(row("Opened by the reviewer", true, "A link outside GitHub is not opened by the server.", true));
    return finish(checks);
  }

  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  checks.push(row("The file is not empty", bytes.length > 0, bytes.length.toLocaleString("en-US") + " bytes"));
  if (!bytes.length) return finish(checks);

  if (TEXT.includes(ext)) {
    let text = null;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch {}
    const plain = text !== null && !text.includes("\u0000");
    checks.push(row("Readable text", plain, plain ? text.split("\n").length.toLocaleString("en-US") + " lines" : "It is not UTF-8 text."));
    if (!plain) return finish(checks);
    if (!text.trim()) { checks.push(row("It has content", false, "Only blank space.")); return finish(checks); }
    if (ext === "json" || ext === "ipynb") {
      let value, ok = true; try { value = JSON.parse(text); } catch { ok = false; }
      checks.push(row("Valid JSON", ok, ok ? (Array.isArray(value) ? value.length + " items" : typeof value === "object" && value ? Object.keys(value).length + " keys" : typeof value) : "It does not parse."));
      if (ok && ext === "ipynb") { const cells = value && Array.isArray(value.cells) ? value.cells.length : -1; checks.push(row("A notebook with cells", cells > 0, cells > 0 ? cells + " cells" : "No cells found.")); }
    } else if (ext === "jsonl") {
      const lines = text.split("\n").filter((l) => l.trim()); let bad = 0, first = 0;
      lines.forEach((l, i) => { try { JSON.parse(l); } catch { if (!bad) first = i + 1; bad++; } });
      checks.push(row("Every line is valid JSON", bad === 0, bad ? `${bad} of ${lines.length} lines do not parse, the first is line ${first}.` : lines.length + " records"));
    } else if (ext === "csv") {
      const rows = csvRows(text), cols = rows[0] || 0, off = rows.filter((n) => n !== cols).length;
      checks.push(row("A table with rows", rows.length >= 2, rows.length >= 2 ? `${rows.length - 1} rows · ${cols} columns` : "A header and at least one row are needed."));
      if (rows.length >= 2) checks.push(row("Every row has the same columns", off === 0, off ? `${off} rows do not have ${cols} cells.` : cols + " cells in each row"));
    } else if (ext === "xml" || ext === "urdf" || ext === "sdf") {
      const m = markup(text);
      checks.push(row("Well-formed markup", m.ok, m.ok ? `root <${m.root}> · ${m.count} tags` : "A tag is not closed, or is closed in the wrong order."));
      if (m.ok && ext === "urdf") checks.push(row("A URDF robot", m.root === "robot", m.root === "robot" ? "root <robot>" : `The root is <${m.root}>, a URDF starts with <robot>.`));
      if (m.ok && ext === "urdf" && m.root === "robot") {
        // the robot is read the way the viewer reads it: one base, every link reached, every joint between two links
        const robot = readRobot(text);
        checks.push(row("The robot holds together", robot.ok, robot.ok ? `${robot.links.length} link${robot.links.length === 1 ? "" : "s"} · ${robot.joints.length} joint${robot.joints.length === 1 ? "" : "s"} · ${robot.moving} that move${robot.moving === 1 ? "s" : ""} · base "${robot.root}"` : robot.problems[0]));
      }
      if (m.ok && ext === "sdf") checks.push(row("An SDF world or model", m.root === "sdf", m.root === "sdf" ? "root <sdf>" : `The root is <${m.root}>, an SDF starts with <sdf>.`));
    } else if (ext === "py" || ext === "js" || ext === "ts") {
      const ok = balanced(text, ext);
      checks.push(row("Brackets are closed", ok, ok ? "every ( [ { has its pair" : "A bracket or a quote looks left open.", true));
    }
    return finish(checks);
  }

  if (ext === "zip") {
    const n = zipEntries(bytes);
    checks.push(row("A readable zip", n !== null, n !== null ? n + " entries" : "The archive does not open."));
    if (n !== null) checks.push(row("The zip holds files", n > 0, n > 0 ? n + " entries" : "It is empty."));
  } else if (ext === "pdf") {
    const ok = starts(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]);
    checks.push(row("A PDF document", ok, ok ? "starts with %PDF-" : "It does not start like a PDF."));
  } else if (ext === "png") {
    const ok = starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    checks.push(row("A PNG image", ok, ok && bytes.length > 24 ? `${u32be(bytes, 16)} × ${u32be(bytes, 20)} px` : "It does not start like a PNG."));
  } else if (ext === "jpg" || ext === "jpeg") {
    const ok = starts(bytes, [0xff, 0xd8, 0xff]);
    checks.push(row("A JPEG image", ok, ok ? "starts like a JPEG" : "It does not start like a JPEG."));
  } else if (ext === "glb") {
    const ok = starts(bytes, [0x67, 0x6c, 0x54, 0x46]) && bytes.length >= 12, whole = ok && u32(bytes, 8) === bytes.length;
    checks.push(row("A binary glTF model", ok, ok ? "version " + u32(bytes, 4) : "It does not start like a .glb."));
    if (ok) checks.push(row("The model is complete", whole, whole ? "its length matches its header" : "The file is shorter or longer than its header says."));
  }
  return finish(checks);
}
const u32be = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

function finish(checks) {
  const hard = checks.filter((c) => !c.soft);
  return { passed: hard.every((c) => c.ok), ok: hard.filter((c) => c.ok).length, of: hard.length, checks };
}
