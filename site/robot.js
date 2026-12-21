// The robot viewer: a URDF file drawn in dots, with its joints under your hand. The file is read here,
// in the page, by the same reader the automatic checks use. Nothing is sent anywhere.

import { readRobot, pose, cloud, valueOf, SAMPLE_ARM } from "./urdf.mjs";
export { SAMPLE_ARM, readRobot };

const still = matchMedia("(prefers-reduced-motion: reduce)").matches || new URLSearchParams(location.search).has("still");
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const INK = "#F4F1EA", SKY = "#7DA2FF", BLUE = "#2F6BFF";

// Puts a viewer in `box`. Returns { show(text) → the robot as read, stop() }.
export function mount(box, { compact = false } = {}) {
  box.classList.add("rv"); if (compact) box.classList.add("compact");
  box.innerHTML = `<div class="rv-stage"><canvas aria-label="The robot, drawn in dots" role="img"></canvas><p class="rv-hint">Drag to turn it</p></div><div class="rv-side"><div class="rv-facts"></div><div class="rv-joints"></div></div>`;
  const canvas = box.querySelector("canvas"), ctx = canvas.getContext("2d"), facts = box.querySelector(".rv-facts"), list = box.querySelector(".rv-joints");
  let robot = null, dots = null, values = {}, own = [], below = new Map(), active = "", centre = [0, 0, 0], radius = 1;
  let yaw = -0.9, pitch = 0.32, drag = null, sway = !still, turning = !still, seen = true, raf = 0, last = 0, t0 = performance.now(), w = 0, h = 0, dpr = 1;

  function show(text) {
    const read = readRobot(text);
    if (!read.ok) { robot = null; facts.innerHTML = `<b>This file does not draw</b><span>${esc(read.problems[0] || "It is not one robot.")}</span>`; list.innerHTML = ""; draw(); return read; }
    robot = read; dots = cloud(robot, compact ? 3200 : 5600); values = {}; active = ""; sway = !still; turning = !still; t0 = performance.now();
    own = robot.joints.filter((j) => j.moves && !j.mimic);
    // which parts a joint carries, itself and everything further out
    const from = new Map(); for (const j of robot.joints) { if (!from.has(j.parent)) from.set(j.parent, []); from.get(j.parent).push(j.child); }
    below = new Map(robot.joints.map((j) => { const set = new Set([j.child]); for (const walk = [j.child]; walk.length;) for (const n of from.get(walk.pop()) || []) if (!set.has(n)) { set.add(n); walk.push(n); } return [j.name, set]; }));
    // the size of the robot at rest, to frame it
    const at = pose(robot, {}); let lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (const [name, pts] of dots) { const m = at.get(name); if (!m) continue; for (let i = 0; i < pts.length; i += 4) { const x = m[0] * pts[i] + m[1] * pts[i + 1] + m[2] * pts[i + 2] + m[9], y = m[3] * pts[i] + m[4] * pts[i + 1] + m[5] * pts[i + 2] + m[10], z = m[6] * pts[i] + m[7] * pts[i + 1] + m[8] * pts[i + 2] + m[11]; lo = [Math.min(lo[0], x), Math.min(lo[1], y), Math.min(lo[2], z)]; hi = [Math.max(hi[0], x), Math.max(hi[1], y), Math.max(hi[2], z)]; } }
    if (lo[0] > hi[0]) { lo = [-0.1, -0.1, -0.1]; hi = [0.1, 0.1, 0.1]; }
    centre = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
    radius = Math.max(0.02, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2);
    for (const j of own) values[j.name] = rest(j, 0);
    facts.innerHTML = `<b>${esc(robot.name || "robot")}</b><span>${robot.links.length} link${robot.links.length === 1 ? "" : "s"} · ${robot.joints.length} joint${robot.joints.length === 1 ? "" : "s"} · ${own.length} you can move${robot.meshes ? ` · ${robot.meshes} mesh part${robot.meshes === 1 ? "" : "s"} shown as lines` : ""}</span>`;
    list.innerHTML = own.length ? own.slice(0, compact ? 6 : 24).map((j, i) => `<label class="rv-j"><span>${esc(j.name)}</span><output>${say(j, values[j.name])}</output><input type="range" data-j="${i}" min="${j.lower}" max="${j.upper}" step="${(j.upper - j.lower) / 400}" value="${values[j.name]}" aria-label="${esc(j.name)}"></label>`).join("") + (own.length > (compact ? 6 : 24) ? `<p class="rv-more">and ${own.length - (compact ? 6 : 24)} more joints</p>` : "") : `<p class="rv-more">No joint of this robot moves.</p>`;
    kick(); return read;
  }
  const say = (j, v) => (j.type === "prismatic" ? (v * 1000).toFixed(0) + " mm" : ((v * 180) / Math.PI).toFixed(0) + "°");
  // a quiet pose that bends every joint a little, and the slow sway around it until a slider is touched
  const rest = (j, t) => { const mid = (j.lower + j.upper) / 2, half = (j.upper - j.lower) / 2, i = own.indexOf(j), span = j.type === "continuous" ? 0.45 : j.type === "prismatic" ? half : Math.min(half, 1.1) * 0.62; return mid + span * Math.sin(t * (0.5 + (i % 3) * 0.13) + 0.9 + i * 1.7); };

  list.addEventListener("input", (e) => {
    const input = e.target.closest("input[data-j]"); if (!input) return;
    const j = own[+input.dataset.j]; sway = false; active = j.name; values[j.name] = +input.value;
    input.previousElementSibling.textContent = say(j, values[j.name]); kick();
  });
  list.addEventListener("pointerover", (e) => { const input = e.target.closest(".rv-j"); if (input) { active = own[+input.querySelector("input").dataset.j].name; kick(); } });
  list.addEventListener("pointerleave", () => { if (sway) { active = ""; kick(); } });

  canvas.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY, yaw, pitch, touch: e.pointerType === "touch" }; turning = false; canvas.setPointerCapture(e.pointerId); box.classList.add("held"); });
  canvas.addEventListener("pointermove", (e) => { if (!drag) return; yaw = drag.yaw + (e.clientX - drag.x) * 0.009; if (!drag.touch) pitch = Math.max(-0.2, Math.min(1.35, drag.pitch + (e.clientY - drag.y) * 0.007)); kick(); });
  const drop = () => { drag = null; };
  canvas.addEventListener("pointerup", drop); canvas.addEventListener("pointercancel", drop);

  function size() {
    const r = canvas.getBoundingClientRect(); dpr = Math.min(2, devicePixelRatio || 1);
    const nw = Math.round(r.width * dpr), nh = Math.round(r.height * dpr);
    if (nw !== canvas.width || nh !== canvas.height) { canvas.width = nw; canvas.height = nh; }
    w = nw; h = nh;
  }
  function draw() {
    size(); ctx.clearRect(0, 0, w, h);
    if (!robot || !w) return;
    const t = (performance.now() - t0) / 1000;
    if (sway) for (const j of own) { values[j.name] = rest(j, t); const input = list.querySelector(`input[data-j="${own.indexOf(j)}"]`); if (input) { input.value = values[j.name]; input.previousElementSibling.textContent = say(j, values[j.name]); } }
    const at = pose(robot, values), lit = active ? below.get(active) : null;
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch), fit = (Math.min(w, h) * 0.47) / radius, base = Math.max(1, dpr * (compact ? 1.05 : 1.25));
    // nine heaps of dots, each drawn in one go: surface, line and ring, each far, middle and near
    const heaps = Array.from({ length: 12 }, () => []);
    for (const [name, pts] of dots) {
      const m = at.get(name); if (!m) continue; const hot = lit && lit.has(name) ? 9 : 0;
      for (let i = 0; i < pts.length; i += 4) {
        const x = m[0] * pts[i] + m[1] * pts[i + 1] + m[2] * pts[i + 2] + m[9] - centre[0], y = m[3] * pts[i] + m[4] * pts[i + 1] + m[5] * pts[i + 2] + m[10] - centre[1], z = m[6] * pts[i] + m[7] * pts[i + 1] + m[8] * pts[i + 2] + m[11] - centre[2];
        const a = x * cy - y * sy, b = x * sy + y * cy, depth = b * cp + z * sp, up = z * cp - b * sp;   // depth: toward the eye when negative
        const near = depth < -radius * 0.25 ? 2 : depth > radius * 0.25 ? 0 : 1, kind = pts[i + 3];
        heaps[kind === 0 && hot ? 9 + near : kind * 3 + near].push(w / 2 + a * fit, h / 2 - up * fit);
      }
    }
    const paint = (heap, colour, alpha, r) => { if (!heap.length) return; ctx.globalAlpha = alpha; ctx.fillStyle = colour; ctx.beginPath(); for (let i = 0; i < heap.length; i += 2) { ctx.moveTo(heap[i] + r, heap[i + 1]); ctx.arc(heap[i], heap[i + 1], r, 0, 6.2832); } ctx.fill(); };
    paint(heaps[0], INK, 0.34, base * 0.72); paint(heaps[3], INK, 0.2, base * 0.6); paint(heaps[6], BLUE, 0.55, base * 0.8); paint(heaps[9], SKY, 0.5, base * 0.78);
    paint(heaps[1], INK, 0.62, base * 0.9); paint(heaps[4], INK, 0.3, base * 0.6); paint(heaps[7], BLUE, 0.85, base * 0.95); paint(heaps[10], SKY, 0.8, base * 0.95);
    paint(heaps[2], INK, 0.96, base * 1.08); paint(heaps[5], INK, 0.42, base * 0.62); paint(heaps[8], SKY, 1, base * 1.1); paint(heaps[11], SKY, 1, base * 1.15);
    ctx.globalAlpha = 1;
  }
  function frame(now) {
    raf = 0;
    if (!canvas.isConnected) return stop();
    if (now - last >= 32) { if (turning && !drag) yaw += 0.0042 * Math.min(3, (now - last) / 33); last = now; draw(); }
    if (seen && !document.hidden && (sway || turning) && robot) raf = requestAnimationFrame(frame);
  }
  const kick = () => { if (!raf) raf = requestAnimationFrame((now) => { last = 0; frame(now); }); };
  const watch = new IntersectionObserver(([e]) => { seen = e.isIntersecting; if (seen) kick(); });
  watch.observe(canvas);
  const grow = new ResizeObserver(kick); grow.observe(canvas);
  const back = () => { if (!document.hidden) kick(); };
  document.addEventListener("visibilitychange", back);
  function stop() { cancelAnimationFrame(raf); raf = 0; watch.disconnect(); grow.disconnect(); document.removeEventListener("visibilitychange", back); }
  return { show, stop };
}
