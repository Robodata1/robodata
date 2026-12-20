import test from "node:test";
import assert from "node:assert/strict";
import { inspect, readLink, linkFile } from "../lib/inspect.mjs";

const of = (name, text) => inspect({ name, bytes: typeof text === "string" ? new TextEncoder().encode(text) : text });
const failed = (r) => r.checks.filter((c) => !c.ok && !c.soft).map((c) => c.check);

test("links: only a plain https address is kept", () => {
  assert.deepEqual(readLink("https://github.com/someone/repo.git").github, { owner: "someone", repo: "repo" });
  assert.equal(readLink("https://example.org/a/b?c=1").github, undefined);
  for (const bad of ["", "ftp://a.b/c", "http://a.b/c", "https://a:b" + "@" + "c.de/", "https://c.de:444/", "https://127.0.0.1/", "https://localhost/", "https://a b.com/", "javascript:alert(1)", "x".repeat(400)]) assert.equal(readLink(bad), null, bad);
  assert.equal(linkFile("https://a.bc/d"), "https://a.bc/d\n");
});

test("links: what GitHub answered decides the report", () => {
  const link = "https://github.com/someone/repo";
  assert.equal(inspect({ link, github: { found: true, private: false, empty: false, branch: "main", pushed: "2026-12-01T00:00:00Z", language: "Python" } }).passed, true);
  assert.deepEqual(failed(inspect({ link, github: { found: false } })), ["GitHub repository"]);
  assert.deepEqual(failed(inspect({ link, github: { found: true, private: true } })), ["GitHub repository"]);
  assert.deepEqual(failed(inspect({ link, github: { found: true, private: false, empty: true, branch: "main" } })), ["The repository holds code"]);
  assert.equal(inspect({ link, github: null }).passed, true, "GitHub silent: not held against the submission");
  assert.equal(inspect({ link: "https://example.org/work" }).passed, true);
  assert.equal(inspect({ link: "nope" }).passed, false);
});

test("text files: json, jsonl, csv, markup, code", () => {
  assert.equal(of("a.json", '{"a":[1,2]}').passed, true);
  assert.deepEqual(failed(of("a.json", "{a:1}")), ["Valid JSON"]);
  assert.equal(of("a.jsonl", '{"a":1}\n\n{"a":2}\n').passed, true);
  assert.deepEqual(failed(of("a.jsonl", '{"a":1}\nnope\n')), ["Every line is valid JSON"]);
  assert.equal(of("a.csv", 'x,y\n1,"two, three"\n3,4\n').passed, true);
  assert.deepEqual(failed(of("a.csv", "x,y\n1\n")), ["Every row has the same columns"]);
  assert.deepEqual(failed(of("a.csv", "x,y\n")), ["A table with rows"]);
  assert.equal(of("a.xml", '<?xml version="1.0"?><!-- c --><mujoco model="k"><worldbody><geom size="1 > 0"/></worldbody></mujoco>').passed, true);
  assert.deepEqual(failed(of("a.xml", "<a><b></a>")), ["Well-formed markup"]);
  assert.deepEqual(failed(of("a.urdf", "<model></model>")), ["A URDF robot"]);
  assert.equal(of("a.urdf", '<robot name="r"><link name="l"/></robot>').passed, true);
  assert.equal(of("a.py", 'def f(x):\n    """a ( docstring"""\n    return [x, "(" ]  # )\n').checks.find((c) => c.soft).ok, true);
  assert.equal(of("a.py", "def f(x:\n    return x\n").passed, true, "an open bracket is only a note");
  assert.equal(of("a.py", "def f(x:\n    return x\n").checks.find((c) => c.soft).ok, false);
  assert.deepEqual(failed(of("a.txt", new Uint8Array([0xff, 0xfe, 0x00, 0x41]))), ["Readable text"]);
  assert.deepEqual(failed(of("a.md", "   \n ")), ["It has content"]);
  assert.deepEqual(failed(of("a.md", "")), ["The file is not empty"]);
  assert.equal(of("a.ipynb", '{"cells":[{"cell_type":"code","source":[]}]}').passed, true);
  assert.deepEqual(failed(of("a.ipynb", '{"cells":[]}')), ["A notebook with cells"]);
});

test("binary files: zip, pdf, png, jpg, glb", () => {
  const empty = new Uint8Array(22); empty.set([0x50, 0x4b, 0x05, 0x06]);
  assert.deepEqual(failed(of("a.zip", empty)), ["The zip holds files"]);
  const zip = new Uint8Array(60); zip.set([0x50, 0x4b, 0x03, 0x04]); zip.set([0x50, 0x4b, 0x05, 0x06], 38); zip[48] = 2;
  assert.equal(of("a.zip", zip).passed, true);
  assert.deepEqual(failed(of("a.zip", "not a zip at all, just text")), ["A readable zip"]);
  assert.equal(of("a.pdf", "%PDF-1.7 ...").passed, true);
  assert.deepEqual(failed(of("a.pdf", "<html>")), ["A PDF document"]);
  const png = new Uint8Array(30); png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); png[19] = 64; png[23] = 32;
  assert.match(of("a.png", png).checks[1].detail, /64 × 32/);
  assert.deepEqual(failed(of("a.jpg", "GIF89a")), ["A JPEG image"]);
  const glb = new Uint8Array(20); glb.set([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 20, 0, 0, 0]);
  assert.equal(of("a.glb", glb).passed, true);
  glb[8] = 99; assert.deepEqual(failed(of("a.glb", glb)), ["The model is complete"]);
});
