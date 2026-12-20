// Records and submission pieces live as small files under one root. Two homes, same five calls:
// a folder on disk (local runs and tests) and a private Vercel Blob store (hosted).
// A write may be tied to the version that was read, so two requests cannot both change one record.

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fail } from "./config.mjs";

const clean = (name) => {
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9/_.-]{0,140}$/.test(name) || name.includes("..") || name.includes("//")) throw fail(400, "bad-key", "Bad record name.");
  return name;
};

export function diskStore(root) {
  const file = (name) => path.join(root, ...clean(name).split("/"));
  const version = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 24);
  return {
    home: "disk",
    async read(name) {
      try { const bytes = fs.readFileSync(file(name)); return { bytes, version: version(bytes) }; }
      catch (e) { if (e.code === "ENOENT" || e.code === "EISDIR") return null; throw e; }
    },
    // expect: a version string (write only if unchanged), false (write only if absent), or undefined (always write)
    async write(name, bytes, { expect } = {}) {
      const target = file(name), body = Buffer.from(bytes);
      const now = fs.existsSync(target) ? version(fs.readFileSync(target)) : null;
      if (expect === false && now !== null) return false;
      if (typeof expect === "string" && now !== expect) return false;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const temp = target + "." + randomBytes(4).toString("hex") + ".tmp";
      fs.writeFileSync(temp, body); fs.renameSync(temp, target);
      return true;
    },
    async names(folder) {
      const dir = file(folder);
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.endsWith(".tmp")).map((e) => folder + "/" + e.name).sort();
    },
    async folders(folder) {
      const dir = file(folder);
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => folder + "/" + e.name).sort();
    },
    async remove(name) { try { fs.rmSync(file(name)); } catch {} },
  };
}

export function blobStore({ prefix = "market", sdk } = {}) {
  let lib = sdk || null;
  const api = async () => (lib ||= await import("@vercel/blob"));
  const at = (name) => prefix + "/" + clean(name);
  const missing = (e) => /not.?found|404/i.test(String(e && (e.name + " " + e.message)));
  return {
    home: "blob",
    async read(name) {
      const { get } = await api();
      let got;
      try { got = await get(at(name), { access: "private", useCache: false }); }
      catch (e) { if (missing(e)) return null; throw e; }
      if (!got || got.statusCode !== 200) return null;
      const bytes = Buffer.from(await new Response(got.stream).arrayBuffer());
      // a read may hand back a weak tag (W/"..."); the conditional write wants it bare
      return { bytes, version: String(got.blob.etag || "").replace(/^W\//, "") };
    },
    async write(name, bytes, { expect, type = "application/octet-stream" } = {}) {
      const { put } = await api();
      const rule = typeof expect === "string" ? { ifMatch: expect, allowOverwrite: true } : expect === false ? { allowOverwrite: false } : { allowOverwrite: true };
      try { await put(at(name), Buffer.from(bytes), { access: "private", addRandomSuffix: false, contentType: type, ...rule }); return true; }
      catch (e) { if (/precondition|already exists/i.test(String(e && (e.name + " " + e.message)))) return false; throw e; }
    },
    async names(folder) {
      const { list } = await api(), out = [], base = at(folder) + "/";
      let cursor;
      do {
        const page = await list({ prefix: base, cursor, limit: 1000 });
        for (const b of page.blobs) { const rest = b.pathname.slice(base.length); if (rest && !rest.includes("/")) out.push(folder + "/" + rest); }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return out.sort();
    },
    async folders(folder) {
      const { list } = await api(), base = at(folder) + "/";
      const page = await list({ prefix: base, mode: "folded", limit: 1000 });
      return (page.folders || []).map((f) => folder + "/" + f.slice(base.length).replace(/\/$/, "")).sort();
    },
    async remove(name) { const { del } = await api(); await del(at(name)).catch(() => {}); },
  };
}

export async function load(store, name) {
  const got = await store.read(name);
  return got ? { value: JSON.parse(got.bytes.toString("utf8")), version: got.version } : null;
}
export const save = (store, name, value, options) => store.write(name, Buffer.from(JSON.stringify(value)), { type: "application/json", ...options });

// Read a record, let `edit` change it, write it back only if nobody wrote in between; otherwise start again.
// `edit` returns the new record, or undefined to leave it as it is.
export async function amend(store, name, edit, { fresh } = {}) {
  for (let turn = 0; turn < 7; turn++) {
    const had = await load(store, name);
    if (!had && !fresh) return null;
    const next = await edit(had ? had.value : fresh());
    if (next === undefined) return had ? had.value : null;
    if (await save(store, name, next, { expect: had ? had.version : false })) return next;
    await new Promise((go) => setTimeout(go, 30 + Math.random() * 90 * (turn + 1)));
  }
  throw fail(503, "busy", "That record is being changed by someone else. Try again.");
}
