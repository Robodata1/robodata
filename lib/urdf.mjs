// Reads a URDF file, the usual description of a robot: its links (the rigid parts), its joints (how
// one part moves on another) and the shapes that draw each part. The same file runs in the browser,
// where the robot viewer draws it, and on the server, where the automatic checks use it.
// No dependency. Mesh files are not loaded: a part drawn by a mesh shows as its skeleton only.

const LIMIT = { links: 600, bytes: 2_000_000 };

// ---- markup ------------------------------------------------------------------------------------

function tree(text) {
  const clean = text.replace(/<!--[\s\S]*?-->/g, "").replace(/<\?[\s\S]*?\?>/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "").replace(/<!DOCTYPE[^>]*>/gi, "");
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>/g, attr = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const stack = []; let root = null, m;
  while ((m = tag.exec(clean))) {
    if (m[1]) { const open = stack.pop(); if (!open || open.tag !== m[2]) return null; continue; }
    const node = { tag: m[2], at: {}, kids: [] }; let a;
    attr.lastIndex = 0;
    while ((a = attr.exec(m[3]))) node.at[a[1]] = a[2] !== undefined ? a[2] : a[3];
    if (stack.length) stack[stack.length - 1].kids.push(node); else if (!root) root = node; else return null;
    if (!m[4]) stack.push(node);
  }
  return stack.length ? null : root;
}
const kid = (node, name) => node.kids.find((k) => k.tag === name);
const kids = (node, name) => node.kids.filter((k) => k.tag === name);

// ---- the robot ---------------------------------------------------------------------------------

// Returns { ok, name, root, links, joints, moving, meshes, problems }. ok is false when the file is
// not one robot that holds together: then problems says why, in plain words.
export function readRobot(text) {
  const problems = [], bad = (why) => { if (problems.length < 6 && !problems.includes(why)) problems.push(why); };
  const empty = { ok: false, name: "", root: "", links: [], joints: [], moving: 0, meshes: 0, problems };
  if (typeof text !== "string" || text.length > LIMIT.bytes) { bad("The file is too large to read as a robot."); return empty; }
  const top = tree(text);
  if (!top) { bad("The markup does not close properly."); return empty; }
  if (top.tag !== "robot") { bad(`The root is <${top.tag}>, a URDF starts with <robot>.`); return empty; }

  const nums = (given, n, fallback, what) => {
    if (given === undefined || given === "") return fallback;
    const out = String(given).trim().split(/\s+/).map(Number);
    if (out.length !== n || out.some((v) => !Number.isFinite(v))) { bad(`${what} does not read as ${n === 1 ? "a number" : n + " numbers"}: "${String(given).slice(0, 30)}".`); return fallback; }
    return out;
  };
  const origin = (node, what) => { const o = node && kid(node, "origin"); return { xyz: nums(o && o.at.xyz, 3, [0, 0, 0], what + " origin"), rpy: nums(o && o.at.rpy, 3, [0, 0, 0], what + " rotation") }; };

  let meshes = 0;
  const links = [], seen = new Set();
  for (const node of kids(top, "link")) {
    const name = node.at.name || "";
    if (!name) { bad("A link has no name."); continue; }
    if (seen.has(name)) { bad(`Two links are named "${name}".`); continue; }
    seen.add(name);
    const drawn = kids(node, "visual").length ? kids(node, "visual") : kids(node, "collision");
    const shapes = [];
    for (const v of drawn) {
      const g = kid(v, "geometry"); if (!g) continue;
      const at = origin(v, `Link "${name}"`), box = kid(g, "box"), cyl = kid(g, "cylinder"), ball = kid(g, "sphere");
      if (box) { const size = nums(box.at.size, 3, null, `The box of "${name}"`); if (size && size.every((s) => s > 0)) shapes.push({ kind: "box", size, ...at }); else bad(`The box of "${name}" needs three sizes above zero.`); }
      else if (cyl) { const [radius] = nums(cyl.at.radius, 1, [0], `The cylinder of "${name}"`), [length] = nums(cyl.at.length, 1, [0], `The cylinder of "${name}"`); if (radius > 0 && length > 0) shapes.push({ kind: "cylinder", radius, length, ...at }); else bad(`The cylinder of "${name}" needs a radius and a length above zero.`); }
      else if (ball) { const [radius] = nums(ball.at.radius, 1, [0], `The sphere of "${name}"`); if (radius > 0) shapes.push({ kind: "sphere", radius, ...at }); else bad(`The sphere of "${name}" needs a radius above zero.`); }
      else if (kid(g, "mesh")) meshes++;
    }
    links.push({ name, shapes });
    if (links.length > LIMIT.links) { bad("More than " + LIMIT.links + " links."); break; }
  }
  if (!links.length) bad("The robot has no link.");

  const TYPES = ["revolute", "continuous", "prismatic", "fixed", "floating", "planar"];
  const joints = [], named = new Set(), parentOf = new Map();
  for (const node of kids(top, "joint")) {
    const name = node.at.name || "", type = node.at.type || "";
    if (!name) { bad("A joint has no name."); continue; }
    if (named.has(name)) { bad(`Two joints are named "${name}".`); continue; }
    named.add(name);
    if (!TYPES.includes(type)) { bad(`Joint "${name}" has the type "${type}", which a URDF does not know.`); continue; }
    const parent = (kid(node, "parent") || { at: {} }).at.link || "", child = (kid(node, "child") || { at: {} }).at.link || "";
    if (!seen.has(parent)) { bad(`Joint "${name}" hangs from "${parent}", which is not a link of this robot.`); continue; }
    if (!seen.has(child)) { bad(`Joint "${name}" carries "${child}", which is not a link of this robot.`); continue; }
    if (parent === child) { bad(`Joint "${name}" joins "${child}" to itself.`); continue; }
    if (parentOf.has(child)) { bad(`Link "${child}" hangs from two joints, "${parentOf.get(child)}" and "${name}".`); continue; }
    parentOf.set(child, name);
    let axis = nums((kid(node, "axis") || { at: {} }).at.xyz, 3, [1, 0, 0], `The axis of "${name}"`);
    const long = Math.hypot(...axis);
    if (!long) { bad(`The axis of "${name}" is 0 0 0.`); axis = [1, 0, 0]; } else axis = axis.map((v) => v / long);
    const lim = kid(node, "limit"), mimic = kid(node, "mimic"), moves = type === "revolute" || type === "continuous" || type === "prismatic";
    let lower = lim ? nums(lim.at.lower, 1, [0], `The lower limit of "${name}"`)[0] : 0, upper = lim ? nums(lim.at.upper, 1, [0], `The upper limit of "${name}"`)[0] : 0;
    if (type === "continuous") { lower = -Math.PI; upper = Math.PI; }
    else if (moves && !(upper > lower)) { if (lim && upper < lower) bad(`The limits of "${name}" are upside down.`); }
    joints.push({ name, type, parent, child, ...origin(node, `Joint "${name}"`), axis, lower, upper, moves: moves && upper > lower,
      ...(mimic && mimic.at.joint ? { mimic: { joint: mimic.at.joint, times: nums(mimic.at.multiplier, 1, [1], `The mimic of "${name}"`)[0], plus: nums(mimic.at.offset, 1, [0], `The mimic of "${name}"`)[0] } } : {}) });
  }
  for (const j of joints) if (j.mimic && !named.has(j.mimic.joint)) { bad(`Joint "${j.name}" copies "${j.mimic.joint}", which is not a joint of this robot.`); delete j.mimic; }

  // one robot: one link that hangs from nothing, and every other link reached from it
  const roots = links.filter((l) => !parentOf.has(l.name)).map((l) => l.name);
  let root = roots[0] || "";
  if (links.length && roots.length === 0) bad("Every link hangs from another one: the joints go round in a loop.");
  if (roots.length > 1) bad(`${roots.length} links hang from nothing (${roots.slice(0, 3).map((r) => `"${r}"`).join(", ")}${roots.length > 3 ? ", …" : ""}). A robot has one base.`);
  if (roots.length === 1) {
    const reached = new Set([root]), from = new Map();
    for (const j of joints) { if (!from.has(j.parent)) from.set(j.parent, []); from.get(j.parent).push(j.child); }
    for (const walk = [root]; walk.length;) for (const next of from.get(walk.pop()) || []) if (!reached.has(next)) { reached.add(next); walk.push(next); }
    if (reached.size !== links.length) bad(`${links.length - reached.size} link(s) are not reached from the base "${root}".`);
  }
  const own = joints.filter((j) => j.moves && !j.mimic).length;
  return { ok: problems.length === 0, name: top.at.name || "", root, links, joints, moving: own, meshes, problems };
}

// ---- where every part is -----------------------------------------------------------------------

// A placement is 12 numbers: a rotation (9, row by row) and a position (3).
const SAME = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
function join(a, b) {
  const o = new Array(12);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    o[9 + r] = a[r * 3] * b[9] + a[r * 3 + 1] * b[10] + a[r * 3 + 2] * b[11] + a[9 + r];
  }
  return o;
}
// fixed-axis roll, pitch, yaw, as a URDF writes them
function placed([x, y, z], [roll, pitch, yaw]) {
  const cr = Math.cos(roll), sr = Math.sin(roll), cp = Math.cos(pitch), sp = Math.sin(pitch), cy = Math.cos(yaw), sy = Math.sin(yaw);
  return [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr, sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr, -sp, cp * sr, cp * cr, x, y, z];
}
function turned([x, y, z], angle) {
  const c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
  return [t * x * x + c, t * x * y - s * z, t * x * z + s * y, t * x * y + s * z, t * y * y + c, t * y * z - s * x, t * x * z - s * y, t * y * z + s * x, t * z * z + c, 0, 0, 0];
}
export const moved = (m, [x, y, z]) => [m[0] * x + m[1] * y + m[2] * z + m[9], m[3] * x + m[4] * y + m[5] * z + m[10], m[6] * x + m[7] * y + m[8] * z + m[11]];

// The value a joint really takes: kept inside its limits, or copied from the joint it mimics.
export function valueOf(robot, joint, values) {
  if (joint.mimic) { const lead = robot.joints.find((j) => j.name === joint.mimic.joint); return lead && lead !== joint && !lead.mimic ? valueOf(robot, lead, values) * joint.mimic.times + joint.mimic.plus : 0; }
  if (!joint.moves) return 0;
  const v = Number(values && values[joint.name]) || 0;
  return joint.type === "continuous" ? v : Math.min(joint.upper, Math.max(joint.lower, v));
}

// values: { joint name: angle in radians, or distance in metres }. Returns Map link name → placement.
export function pose(robot, values = {}) {
  const at = new Map([[robot.root, SAME]]), from = new Map();
  for (const j of robot.joints) { if (!from.has(j.parent)) from.set(j.parent, []); from.get(j.parent).push(j); }
  for (const walk = [robot.root]; walk.length;) {
    const link = walk.pop();
    for (const j of from.get(link) || []) {
      if (at.has(j.child)) continue;
      const v = valueOf(robot, j, values);
      let m = join(at.get(link), placed(j.xyz, j.rpy));
      if (j.type === "prismatic") m = join(m, [1, 0, 0, 0, 1, 0, 0, 0, 1, j.axis[0] * v, j.axis[1] * v, j.axis[2] * v]);
      else if (v) m = join(m, turned(j.axis, v));
      at.set(j.child, m); walk.push(j.child);
    }
  }
  return at;
}

// ---- the dots ----------------------------------------------------------------------------------

// Every part as dots on its surface, in the part's own frame: x y z kind, four numbers a dot.
// kind 0 is the surface, 1 the line that runs to the next joint, 2 the ring around a joint that moves.
// `dots` is how many surface dots to aim for over the whole robot.
export function cloud(robot, dots = 5200) {
  let area = 0;
  for (const l of robot.links) for (const s of l.shapes) area += s.kind === "box" ? 2 * (s.size[0] * s.size[1] + s.size[1] * s.size[2] + s.size[0] * s.size[2]) : s.kind === "cylinder" ? 2 * Math.PI * s.radius * (s.length + s.radius) : 4 * Math.PI * s.radius * s.radius;
  let reach = 0;
  for (const j of robot.joints) reach += Math.hypot(...j.xyz);
  const step = area > 0 ? Math.sqrt(area / dots) : Math.max(reach, 0.1) / 160;
  const size = Math.max(Math.cbrt(area) * 0.5, reach / Math.max(1, robot.joints.length), step * 4);
  const out = new Map(robot.links.map((l) => [l.name, []]));
  const even = (span) => Math.max(1, Math.round(span / step));
  for (const l of robot.links) {
    const into = out.get(l.name);
    for (const s of l.shapes) {
      const m = placed(s.xyz, s.rpy), put = (p) => { const w = moved(m, p); into.push(w[0], w[1], w[2], 0); };
      if (s.kind === "box") {
        const [a, b, c] = s.size.map((v) => v / 2);
        const face = (u, v, fixed, how) => { const nu = even(u * 2), nv = even(v * 2); for (let i = 0; i <= nu; i++) for (let k = 0; k <= nv; k++) { const x = -u + (2 * u * i) / nu, y = -v + (2 * v * k) / nv; put(how(x, y, fixed)); put(how(x, y, -fixed)); } };
        face(a, b, c, (x, y, f) => [x, y, f]); face(a, c, b, (x, z, f) => [x, f, z]); face(b, c, a, (y, z, f) => [f, y, z]);
      } else if (s.kind === "cylinder") {
        const around = Math.max(8, even(2 * Math.PI * s.radius)), up = even(s.length);
        for (let k = 0; k <= up; k++) for (let i = 0; i < around; i++) { const t = (i + (k % 2) / 2) / around * 2 * Math.PI; put([Math.cos(t) * s.radius, Math.sin(t) * s.radius, -s.length / 2 + (s.length * k) / up]); }
        for (let ring = even(s.radius) - 1; ring >= 0; ring--) { const r = (s.radius * ring) / even(s.radius), n = Math.max(1, even(2 * Math.PI * r)); for (let i = 0; i < n; i++) { const t = (i / n) * 2 * Math.PI; put([Math.cos(t) * r, Math.sin(t) * r, s.length / 2]); put([Math.cos(t) * r, Math.sin(t) * r, -s.length / 2]); } }
      } else {
        const n = Math.max(12, Math.round((4 * Math.PI * s.radius * s.radius) / (step * step)));
        for (let i = 0; i < n; i++) { const z = 1 - (2 * (i + 0.5)) / n, r = Math.sqrt(1 - z * z), t = i * 2.399963; put([Math.cos(t) * r * s.radius, Math.sin(t) * r * s.radius, z * s.radius]); }
      }
    }
  }
  for (const j of robot.joints) {
    const far = Math.hypot(...j.xyz), n = Math.min(60, Math.round(far / (step * 1.6))), bone = out.get(j.parent);
    for (let i = 1; i < n; i++) bone.push((j.xyz[0] * i) / n, (j.xyz[1] * i) / n, (j.xyz[2] * i) / n, 1);
    if (!j.moves) continue;
    // a ring around the axis, in the frame of the part the joint carries
    const [x, y, z] = j.axis, side = Math.abs(z) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    let u = [y * side[2] - z * side[1], z * side[0] - x * side[2], x * side[1] - y * side[0]]; const lu = Math.hypot(...u); u = u.map((v) => v / lu);
    const w = [y * u[2] - z * u[1], z * u[0] - x * u[2], x * u[1] - y * u[0]], r = size * 0.16, ring = out.get(j.child);
    for (let i = 0; i < 22; i++) { const t = (i / 22) * 2 * Math.PI, c = Math.cos(t) * r, s = Math.sin(t) * r; ring.push(u[0] * c + w[0] * s, u[1] * c + w[1] * s, u[2] * c + w[2] * s, 2); }
  }
  return new Map([...out].map(([name, list]) => [name, Float32Array.from(list)]));
}

// A small arm with a two-finger gripper, drawn with boxes, cylinders and spheres only. It is what the
// viewer shows before a file is opened.
export const SAMPLE_ARM = `<?xml version="1.0"?>
<robot name="sample_arm">
  <link name="base"><visual><origin xyz="0 0 0.03"/><geometry><cylinder radius="0.11" length="0.06"/></geometry></visual></link>
  <link name="shoulder"><visual><origin xyz="0 0 0.07"/><geometry><cylinder radius="0.075" length="0.14"/></geometry></visual></link>
  <link name="upper_arm">
    <visual><geometry><sphere radius="0.07"/></geometry></visual>
    <visual><origin xyz="0 0 0.19"/><geometry><box size="0.085 0.085 0.3"/></geometry></visual>
  </link>
  <link name="forearm">
    <visual><geometry><sphere radius="0.06"/></geometry></visual>
    <visual><origin xyz="0 0 0.16"/><geometry><box size="0.07 0.07 0.26"/></geometry></visual>
  </link>
  <link name="wrist"><visual><origin xyz="0 0 0.045"/><geometry><cylinder radius="0.045" length="0.09"/></geometry></visual></link>
  <link name="hand">
    <visual><geometry><sphere radius="0.045"/></geometry></visual>
    <visual><origin xyz="0 0 0.055"/><geometry><box size="0.15 0.05 0.03"/></geometry></visual>
  </link>
  <link name="finger_left"><visual><origin xyz="0 0 0.045"/><geometry><box size="0.016 0.04 0.09"/></geometry></visual></link>
  <link name="finger_right"><visual><origin xyz="0 0 0.045"/><geometry><box size="0.016 0.04 0.09"/></geometry></visual></link>

  <joint name="turn" type="continuous"><parent link="base"/><child link="shoulder"/><origin xyz="0 0 0.06"/><axis xyz="0 0 1"/></joint>
  <joint name="shoulder_lift" type="revolute"><parent link="shoulder"/><child link="upper_arm"/><origin xyz="0 0 0.14"/><axis xyz="0 1 0"/><limit lower="-1.6" upper="1.6" effort="40" velocity="2"/></joint>
  <joint name="elbow" type="revolute"><parent link="upper_arm"/><child link="forearm"/><origin xyz="0 0 0.36"/><axis xyz="0 1 0"/><limit lower="-2.3" upper="2.3" effort="30" velocity="2"/></joint>
  <joint name="wrist_roll" type="revolute"><parent link="forearm"/><child link="wrist"/><origin xyz="0 0 0.3"/><axis xyz="0 0 1"/><limit lower="-3" upper="3" effort="10" velocity="3"/></joint>
  <joint name="wrist_bend" type="revolute"><parent link="wrist"/><child link="hand"/><origin xyz="0 0 0.11"/><axis xyz="0 1 0"/><limit lower="-1.9" upper="1.9" effort="10" velocity="3"/></joint>
  <joint name="grip" type="prismatic"><parent link="hand"/><child link="finger_left"/><origin xyz="-0.062 0 0.07"/><axis xyz="1 0 0"/><limit lower="0" upper="0.05" effort="20" velocity="0.1"/></joint>
  <joint name="grip_mirror" type="prismatic"><parent link="hand"/><child link="finger_right"/><origin xyz="0.062 0 0.07"/><axis xyz="-1 0 0"/><limit lower="0" upper="0.05" effort="20" velocity="0.1"/><mimic joint="grip"/></joint>
</robot>
`;
