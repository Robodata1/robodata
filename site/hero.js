// The two hands of the hero. The picture was cut into its own dots (assets/hands.webp is the sheet of
// dots, assets/hands.bin says where each one sits). Here every dot is drawn back at its place, so at rest
// this is the picture itself; then the dots lean, pulse and step aside under the pointer.

const canvas = document.getElementById("hands");
const still = matchMedia("(prefers-reduced-motion: reduce)").matches || new URLSearchParams(location.search).has("still");
const PAD = 58;            // room above and below the picture, in picture pixels, for dots that move out

const VERT = `#version 300 es
precision highp float;
layout(location=0) in vec2 aCorner;
layout(location=1) in vec4 aBox;      // x y w h in the picture
layout(location=2) in vec4 aMore;     // u v flags seed
uniform vec2 uView;                   // picture size shown, in picture pixels
uniform vec2 uSheet;
uniform float uTime, uIntro, uWave, uPad;
uniform vec3 uP0, uP1, uP2;           // pointer positions (picture pixels) and strength
out vec2 vUV; out float vGain;
vec2 rnd(float s){ return fract(sin(vec2(s*127.1, s*311.7))*43758.5453); }
void main(){
  vec2 size = aBox.zw, c = aBox.xy + size*.5;
  float blue = mod(aMore.z, 2.), loose = floor(aMore.z/2.), seed = aMore.w;
  // the two hands lean toward each other, then ease back
  float reach = sin(uTime*.5)*.5+.5;
  vec2 off = vec2(mix(1.,-1.,blue)*reach*9., sin(uTime*.37+blue*1.9)*2.6);
  // a pulse travels from the human hand to the gripper
  float band = exp(-pow((c.x-uWave)/110.,2.));
  float scale = 1.+band*.2;
  float glow = band*.5;
  // the dots step aside under the pointer and come back behind it
  vec3 P[3] = vec3[3](uP0,uP1,uP2);
  float R[3] = float[3](150.,190.,230.);
  float K[3] = float[3](26.,13.,7.);
  for(int i=0;i<3;i++){
    vec2 d = c+off-P[i].xy; float l = length(d);
    float f = smoothstep(R[i],0.,l)*P[i].z;
    off += d/(l+.001)*f*f*K[i];
    scale += f*.1; glow += f*.22;
  }
  // loose dots (the sparks between the fingers, the dust at the wrist) drift and blink
  off += loose*vec2(cos(uTime*1.1+seed*6.3),sin(uTime*1.5+seed*9.1))*(4.+band*9.);
  scale *= 1.+loose*(.3*sin(uTime*2.6+seed*21.)+band*.7);
  // arrival: every dot flies in from a little further out, the nearest to the gap last
  float k = clamp(uIntro*1.7-seed*.7,0.,1.); k = 1.-pow(1.-k,3.);
  off += ((rnd(seed)-.5)*vec2(520.,300.)+vec2(mix(-240.,240.,blue),0.))*(1.-k);
  vec2 p = c+off+(aCorner-.5)*size*scale;
  p.y += uPad;
  gl_Position = vec4(p.x/uView.x*2.-1., 1.-p.y/uView.y*2., 0., 1.);
  vUV = (aMore.xy+aCorner*size)/uSheet;
  vGain = (1.+glow)*k;
}`;
const FRAG = `#version 300 es
precision mediump float;
uniform sampler2D uTex; in vec2 vUV; in float vGain; out vec4 o;
void main(){ o = vec4(texture(uTex,vUV).rgb*vGain, 1.); }`;

async function start() {
  if (!canvas) return;
  const [table, sheet] = await Promise.all([
    fetch("assets/hands.bin").then((r) => r.arrayBuffer()),
    new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = "assets/hands.webp"; }),
  ]);
  const dv = new DataView(table), count = dv.getUint32(0, true), W = dv.getUint16(4, true), H = dv.getUint16(6, true), SW = dv.getUint16(8, true), SH = dv.getUint16(10, true);
  canvas.style.aspectRatio = `${W} / ${H + PAD * 2}`;
  const piece = (n, k) => dv.getUint16(20 + n * 14 + k * 2, true);

  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, premultipliedAlpha: false, powerPreference: "low-power" });
  if (!gl) return flat();

  function flat() {           // no WebGL: the picture, drawn once from the same pieces
    const size = () => {
      const r = canvas.getBoundingClientRect(), d = Math.min(devicePixelRatio || 1, 2.5);
      canvas.width = Math.round(r.width * d); canvas.height = Math.round(r.height * d);
      const g = canvas.getContext("2d"), s = canvas.width / W;
      g.fillStyle = "#000"; g.fillRect(0, 0, canvas.width, canvas.height); g.globalCompositeOperation = "lighter";
      for (let n = 0; n < count; n++) g.drawImage(sheet, piece(n, 4), piece(n, 5), piece(n, 2), piece(n, 3), piece(n, 0) * s, (piece(n, 1) + PAD) * s, piece(n, 2) * s, piece(n, 3) * s);
    };
    size(); new ResizeObserver(size).observe(canvas);
  }

  const shader = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const prog = gl.createProgram();
  try { gl.attachShader(prog, shader(gl.VERTEX_SHADER, VERT)); gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FRAG)); gl.linkProgram(prog); if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog)); }
  catch (e) { console.warn(e); return; }
  gl.useProgram(prog);

  const data = new Float32Array(count * 8);
  // the order dots arrive in: by distance from the gap between the two fingertips
  let gap = W / 2;
  { let whiteMax = 0, blueMin = W; for (let n = 0; n < count; n++) { const f = piece(n, 6), x = piece(n, 0); if (f & 2) continue; if (f & 1) { if (x < blueMin) blueMin = x; } else if (x + piece(n, 2) > whiteMax) whiteMax = x + piece(n, 2); } gap = (whiteMax + blueMin) / 2; }
  for (let n = 0; n < count; n++) {
    const x = piece(n, 0), y = piece(n, 1), w = piece(n, 2), h = piece(n, 3);
    const far = Math.min(1, Math.abs(x + w / 2 - gap) / (W * 0.55));
    data.set([x, y, w, h, piece(n, 4), piece(n, 5), piece(n, 6), Math.min(0.999, (1 - far) * 0.82 + Math.random() * 0.17)], n * 8);
  }
  const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0); gl.vertexAttribDivisor(1, 1);
  gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16); gl.vertexAttribDivisor(2, 1);

  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, sheet);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); gl.clearColor(0, 0, 0, 1);

  const U = Object.fromEntries(["uView", "uSheet", "uTime", "uIntro", "uWave", "uPad", "uP0", "uP1", "uP2"].map((n) => [n, gl.getUniformLocation(prog, n)]));
  gl.uniform2f(U.uView, W, H + PAD * 2); gl.uniform2f(U.uSheet, SW, SH); gl.uniform1f(U.uPad, PAD);

  // the canvas holds exactly as many pixels as it shows, or it would be blurred
  let box = canvas.getBoundingClientRect();
  function fit() {
    box = canvas.getBoundingClientRect();
    const d = Math.min(devicePixelRatio || 1, 2.5), w = Math.min(3600, Math.round(box.width * d)), h = Math.round(w * (H + PAD * 2) / W);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; gl.viewport(0, 0, w, h); }
  }
  new ResizeObserver(() => { fit(); if (still || !running) draw(performance.now()); }).observe(canvas);
  addEventListener("scroll", () => { box = canvas.getBoundingClientRect(); }, { passive: true });

  const target = { x: -9999, y: -9999, on: 0 }, follow = [0.3, 0.1, 0.045].map((ease) => ({ x: -9999, y: -9999, z: 0, ease }));
  const point = (e) => {
    const s = W / box.width, x = (e.clientX - box.left) * s, y = (e.clientY - box.top) * s - PAD;
    target.on = x > -120 && x < W + 120 && y > -160 && y < H + 160 ? 1 : 0;
    if (target.on) { target.x = x; target.y = y; for (const f of follow) if (f.z < 0.02) { f.x = x; f.y = y; } }
  };
  addEventListener("pointermove", point, { passive: true });
  addEventListener("pointerdown", point, { passive: true });
  document.addEventListener("pointerleave", () => { target.on = 0; });
  // a finger does not hover: when it lifts, or when the page starts to scroll under it, the dots come back
  for (const end of ["pointerup", "pointercancel"]) addEventListener(end, (e) => { if (e.pointerType !== "mouse") target.on = 0; }, { passive: true });

  const t0 = performance.now();
  let running = false, visible = true, last = 0;
  function draw(now) {
    const t = (now - t0) / 1000;
    for (const f of follow) { f.x += (target.x - f.x) * f.ease; f.y += (target.y - f.y) * f.ease; f.z += (target.on - f.z) * (target.on ? 0.2 : 0.06); }
    const cycle = t % 7.5, wave = cycle < 4.6 ? -260 + (cycle / 4.6) * (W + 520) : -9999;
    gl.uniform1f(U.uTime, still ? 0 : t);
    gl.uniform1f(U.uIntro, still ? 1 : Math.min(1, t / 1.7));
    gl.uniform1f(U.uWave, still ? -9999 : wave);
    gl.uniform3f(U.uP0, follow[0].x, follow[0].y, still ? 0 : follow[0].z);
    gl.uniform3f(U.uP1, follow[1].x, follow[1].y, still ? 0 : follow[1].z);
    gl.uniform3f(U.uP2, follow[2].x, follow[2].y, still ? 0 : follow[2].z);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
  }
  function loop(now) {
    if (!running) return;
    requestAnimationFrame(loop);
    if (now - last < 31) return;      // 30 pictures a second is plenty, and keeps the fan quiet
    last = now; draw(now);
  }
  const wake = () => { const go = visible && !document.hidden && !still; if (go && !running) { running = true; requestAnimationFrame(loop); } else if (!go) running = false; };
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; wake(); }, { rootMargin: "80px" }).observe(canvas);
  document.addEventListener("visibilitychange", wake);
  fit(); draw(performance.now()); wake();
  canvas.dataset.ready = String(count);
}
start().catch((e) => console.warn("hero", e));
