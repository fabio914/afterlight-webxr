// WebXR driver for Afterlight · Piscine des Ormes.
//
// The demo renders through its own pipeline (scene -> volumetrics -> TAA resolve
// -> exposure -> bloom -> lens/tonemap pass to the canvas). We keep all of it: each
// XR frame we run that pipeline once per eye with the eye's pose/projection, then
// blit the canvas into the eye's viewport of the XR framebuffer. Per-eye TAA
// history is kept separately so the two eyes don't smear into each other.
//
// Needs window.afterlight (the demo's debug hook), which server.mjs always exposes.

const params = new URLSearchParams(location.search);
const EYE_HEIGHT = 1.58;          // the demo's standing eye height
const SNAP = Math.PI / 6;         // 30 degree snap turns

// ---------------------------------------------------------------- UI
const ui = document.createElement('div');
ui.id = 'xr-ui';
ui.innerHTML = `
  <style>
    #xr-ui{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);z-index:10000;display:flex;gap:10px;align-items:center;
      padding:10px 12px;border-radius:999px;background:rgba(17,17,15,.78);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
      color:#efe6d6;font:13px/1.2 -apple-system,system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.45)}
    #xr-ui button{all:unset;cursor:pointer;padding:10px 18px;border-radius:999px;background:#ffcb79;color:#181512;font-weight:600;letter-spacing:.02em}
    #xr-ui button[disabled]{opacity:.35;cursor:default}
    #xr-ui select{background:transparent;color:inherit;border:1px solid rgba(239,230,214,.25);border-radius:999px;padding:7px 10px;font:inherit}
    #xr-ui label{display:flex;gap:6px;align-items:center;opacity:.85}
    #xr-status{opacity:.7;max-width:280px}
    body.active #xr-ui{display:none}
  </style>
  <button id="xr-enter" disabled>Enter VR</button>
  <label>Quality <select id="xr-quality">
    <option value="low" selected>Performance</option><option value="balanced">Balanced</option><option value="high">Native</option>
  </select></label>
  <label>Target <select id="xr-fps">
    <option value="0">Fixed res</option><option value="30">30 fps</option><option value="45" selected>45 fps</option><option value="60">60 fps</option>
  </select></label>
  <label>Max per eye <select id="xr-px">
    <option value="0.5">0.5 MP</option><option value="0.8">0.8 MP</option><option value="1.2">1.2 MP</option>
    <option value="1.8" selected>1.8 MP</option><option value="2.6">2.6 MP</option><option value="9">Full</option>
  </select></label>
  <label>Mode <select id="xr-mode">
    <option value="draw" selected>Scene</option><option value="clear">Colour test</option><option value="blit">Scene (blit)</option>
  </select></label>
  <span id="xr-status">Loading the pool…</span>`;
document.body.appendChild(ui);
const $ = (id) => document.getElementById(id);
const status = (msg) => { $('xr-status').textContent = msg; console.info('[xr]', msg); };
// Diagnostics go to the Mac's terminal (server.mjs prints them), since the
// headset's console is hard to watch while you're inside the session.
const rlog = (...a) => {
  const msg = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  console.info('[xr]', msg);
  fetch('/xr/log', { method: 'POST', body: msg, keepalive: true }).catch(() => {});
};
window.addEventListener('error', (e) => rlog('window error:', e.message, e.filename + ':' + e.lineno));
window.addEventListener('unhandledrejection', (e) => rlog('unhandled rejection:', String(e.reason && (e.reason.stack || e.reason))));
if (params.get('xrout')) document.getElementById('xr-mode').value = params.get('xrout');
const DEPTH = params.get('xrdepth') !== '0';
const FB_SCALE = Number(params.get('xrfb') || 0.5);   // XR framebuffer scale; the scene is upscaled into it anyway
let OUT = 'draw';   // draw | blit | clear (debug), from the Mode menu
if (params.get('xrq')) $('xr-quality').value = params.get('xrq');
if (params.get('xrpx')) $('xr-px').value = params.get('xrpx');
if (params.get('xrfps')) $('xr-fps').value = params.get('xrfps');

// ---------------------------------------------------------------- boot
const hook = await new Promise((resolve) => {
  const poll = () => (window.afterlight ? resolve(window.afterlight) : setTimeout(poll, 150));
  poll();
});

const XR = navigator.xr;
let supported = false;
try { supported = !!XR && await XR.isSessionSupported('immersive-vr'); } catch {}
if (supported) {
  $('xr-enter').disabled = false;
  status('Ready');
} else {
  status(!isSecureContext ? 'Needs HTTPS for WebXR' : 'No immersive WebXR here');
}
rlog('page ready', { ua: navigator.userAgent, supported, secure: isSecureContext, out: OUT });
$('xr-enter').onclick = () => enter().catch((e) => { rlog('enter failed:', String(e.stack || e)); status('XR failed: ' + e.message); });

// ---------------------------------------------------------------- XR session
async function enter() {
  OUT = $('xr-mode').value;
  const session = await XR.requestSession('immersive-vr', { optionalFeatures: ['hand-tracking', 'local-floor'] });
  const { renderer, camera } = hook;
  const gl = renderer.getContext();
  await gl.makeXRCompatible();
  const layer = new XRWebGLLayer(session, gl, { antialias: false, depth: DEPTH, stencil: false, alpha: false, framebufferScaleFactor: FB_SCALE });
  session.updateRenderState({ baseLayer: layer, depthNear: camera.near, depthFar: camera.far });
  // 'local-floor' puts the virtual floor on your real floor (your real eye
  // height, seated or standing). ?xrheight=standing forces the demo's 1.58 m.
  let ref, floorSpace = params.get('xrheight') !== 'standing';
  if (floorSpace) { try { ref = await session.requestReferenceSpace('local-floor'); } catch { floorSpace = false; } }
  if (!floorSpace) ref = await session.requestReferenceSpace('local');
  rlog('session started', { quality: $('xr-quality').value, target: $('xr-fps').value, maxMP: $('xr-px').value, mode: OUT, depth: DEPTH, floorSpace, fbScale: FB_SCALE, fb: [layer.framebufferWidth, layer.framebufferHeight], antialias: layer.antialias, attrs: gl.getContextAttributes() });
  run(session, ref, layer, gl, floorSpace);
}

function run(session, ref, layer, gl, floorSpace) {
  const { renderer, camera, pipeline: P, walker: W, s: S } = hook;
  const Matrix4 = camera.matrix.constructor;
  const Vector3 = camera.position.constructor;
  const Quaternion = camera.quaternion.constructor;

  // --- settings tuned for a headset; restored on exit
  const saved = {};
  for (const k of ['bodycam', 'distort', 'fringe', 'motion', 'grain', 'hdr', 'quality']) saved[k] = S[k];
  Object.assign(S, { bodycam: 0, distort: 0, fringe: 0, motion: 0, hdr: false, grain: Math.min(S.grain, 0.008), quality: $('xr-quality').value });
  // Resolution: fixed at the menu value, or (with a target frame rate) adjusted
  // continuously between 0.3 MP and the menu value.
  // (The demo's own quality presets cap pixels too: Performance at ~0.98 MP, Balanced at 3.7 MP.)
  const presetCap = { low: 0.975e6, balanced: 3.7e6 }[S.quality] ?? Infinity;
  const maxBudget = Math.min(Number($('xr-px').value) * 1e6, presetCap);
  const TARGET = Number($('xr-fps').value);
  const MIN_BUDGET = 0.3e6;
  let pixelBudget = TARGET ? Math.min(maxBudget, 0.8e6) : maxBudget;

  // --- gate the page's own rAF loop while we drive frames
  let driving = false;
  const origRender = P.render, origUpdate = W.update;
  P.render = function (...a) { if (driving) return origRender.apply(this, a); };
  W.update = function (...a) { if (driving) return origUpdate.apply(this, a); };
  // World passes take dt as their 5th argument: give the second eye ~0 so water,
  // drips and dust aren't stepped twice per frame.
  let eyeIndex = 0;
  const drawers = [P.set, P.extension].filter((o) => o && typeof o.draw === 'function');
  // Flashlight shadow + bounced light: computed for the first eye only (the
  // proxy patches the main hall's call; the second building calls this one).
  const origPrepareTorch = P.set.prepareTorch;
  if (origPrepareTorch) P.set.prepareTorch = function (...a) { if (!S.xrShareTorch) return origPrepareTorch.apply(this, a); };
  const origDraws = drawers.map((o) => o.draw);
  drawers.forEach((o, i) => { o.draw = function (...a) { if (eyeIndex > 0) a[4] = 1e-4; return origDraws[i].apply(this, a); }; });

  // --- projection comes from the XR view, not from fov/aspect
  let eyeProjection = null;
  camera.updateProjectionMatrix = function () {
    this.projectionMatrix.fromArray(eyeProjection);
    this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
  };

  // --- per-eye temporal history
  const origFrames = P.frames;
  const origPrevVP = P.uniforms.previousVP.value;
  let eyeFrames = [origFrames, null];
  const prevVP = [origPrevVP, new Matrix4()];
  let sizedFor = '';
  function ensureSize(vp) {
    const key = vp.width + 'x' + vp.height + '@' + pixelBudget;
    if (key === sizedFor) return;
    sizedFor = key;
    P.frames = origFrames;
    const scale = Math.min(1, Math.sqrt(pixelBudget / (vp.width * vp.height)));
    P.resize(vp.width, vp.height, scale);
    eyeFrames[1]?.forEach((t) => t.dispose());
    eyeFrames[1] = origFrames.map((t) => t.clone());
    if (out) out.setSize(P.width, P.height);
    rlog('eye viewport', key, '-> rendering', P.width + 'x' + P.height);
  }

  // --- output: the final pass renders into `out` (via the pipeline's lensTarget
  // slot), which we then draw into each eye's viewport with a textured triangle.
  const lensSlot = OUT === 'draw' && origRender.toString().includes('lensTarget');
  const RT = P.frames[0].constructor;
  const out = lensSlot ? new RT(2, 2) : null;
  let outW = 0, outH = 0;
  if (out) P.lensTarget = out;
  rlog('output mode', lensSlot ? 'draw (lensTarget)' : OUT === 'draw' ? 'blit (no lensTarget in this build)' : OUT);
  const prog = out ? makeQuadProgram(gl) : null;

  // --- calibration: the headset's starting pose maps onto the walker's eye
  const calib = new Matrix4();
  let calibrated = false, calibYaw = 0;
  const calibPos = new Vector3(), rawHead = new Vector3();
  const rebuildCalib = () => calib.makeRotationY(-calibYaw).multiply(new Matrix4().makeTranslation(-calibPos.x, -calibPos.y, -calibPos.z));
  const tmpM = new Matrix4(), headM = new Matrix4(), rig = new Matrix4(), eyeM = new Matrix4();
  const v = new Vector3(), q = new Quaternion();
  const yawOf = (m) => { v.set(0, 0, -1).transformDirection(m); return Math.atan2(-v.x, -v.z); };
  function calibrate(pose) {
    tmpM.fromArray(pose.transform.matrix);
    const p = pose.transform.position;
    calibYaw = yawOf(tmpM);
    calibPos.set(p.x, floorSpace ? 0 : p.y, p.z);
    rebuildCalib();
    calibrated = true;
  }
  ref.addEventListener?.('reset', () => { calibrated = false; });

  // --- input
  const pinches = new Map();
  const edges = new Map();
  const edge = (key, down) => { const was = edges.get(key); edges.set(key, down); return down && !was; };
  let snapArmed = { pinch: true, pad: true, xr: true };
  const toggleTorch = () => { const box = $('torch'); box.checked = !box.checked; box.dispatchEvent(new Event('change')); };
  const dead = (x, d = 0.15) => (Math.abs(x) < d ? 0 : (x - Math.sign(x) * d) / (1 - d));
  function snapFrom(x, key) {
    if (snapArmed[key] && Math.abs(x) > 0.7) { snapArmed[key] = false; return Math.sign(x); }
    if (Math.abs(x) < 0.3) snapArmed[key] = true;
    return 0;
  }
  session.addEventListener('inputsourceschange', (e) => {
    for (const src of e.removed) {
      const st = pinches.get(src);
      if (st && !st.moved && !handsActive && performance.now() - st.t0 < 350) toggleTorch(); // quick pinch = flashlight
      pinches.delete(src);
    }
  });

  function readInput(frame, headYaw) {
    let fwd = 0, right = 0, snap = 0, quick = false;
    for (const src of session.inputSources) {
      if (src.targetRayMode === 'transient-pointer') {
        if (handsActive) continue;   // with hand tracking, pinches belong to the teleport
        // Gaze + pinch: hold the pinch and push your hand forward/back to walk,
        // flick it left/right to snap-turn.
        const pose = frame.getPose(src.gripSpace || src.targetRaySpace, ref);
        if (!pose) continue;
        v.copy(pose.transform.position).applyMatrix4(calib);
        let st = pinches.get(src);
        if (!st) { st = { x: v.x, z: v.z, t0: performance.now(), moved: false, yaw: headYaw }; pinches.set(src, st); }
        const dx = v.x - st.x, dz = v.z - st.z;
        const c = Math.cos(st.yaw), s = Math.sin(st.yaw);
        const lx = dx * c - dz * s, lz = dx * s + dz * c;   // into the head frame at pinch start
        if (Math.hypot(lx, lz) > 0.015) st.moved = true;
        const walk = Math.max(0, Math.abs(lz) - 0.015) / 0.085;
        fwd += -Math.sign(lz) * Math.min(1, walk);
        snap += snapFrom(lx / 0.09, 'pinch');
      } else if (src.gamepad && !src.hand) {
        const g = src.gamepad, ax = g.axes;
        const sx = ax.length >= 4 ? ax[2] : ax[0] || 0, sy = ax.length >= 4 ? ax[3] : ax[1] || 0;
        if (src.handedness === 'right') {
          snap += snapFrom(sx, 'xr');
          if (edge('xr-trigger', !!g.buttons[0]?.pressed)) toggleTorch();
        } else {
          fwd += -dead(sy); right += dead(sx);
          quick ||= !!g.buttons[3]?.pressed || !!g.buttons[0]?.pressed;
        }
      }
    }
    // Plain Bluetooth gamepads (PS5 / Xbox), outside the XR input list.
    for (const g of navigator.getGamepads?.() || []) {
      if (!g || !g.connected || g.mapping !== 'standard') continue;
      fwd += -dead(g.axes[1]); right += dead(g.axes[0]);
      snap += snapFrom(g.axes[2] || 0, 'pad');
      quick ||= !!g.buttons[10]?.pressed || (g.buttons[6]?.value || 0) > 0.5;
      if (edge('pad-a', !!g.buttons[0]?.pressed) || edge('pad-r2', (g.buttons[7]?.value || 0) > 0.5)) toggleTorch();
    }
    const m = Math.hypot(fwd, right);
    if (m > 1) { fwd /= m; right /= m; }
    return { fwd, right, snap: Math.sign(snap), quick };
  }

  // --- hand-tracking teleport
  // Aim with a ray from your (estimated) shoulder through your palm, which stays
  // put while you pinch. A ring is drawn on the floor where you'd land; pinch to
  // jump there. Pinch while pointing up to toggle the flashlight.
  const MAX_TELEPORT = 9;
  let handsActive = false, loggedHands = false, fadeStart = -1e9;
  const hands = {};
  const world = new Matrix4();   // headset reference space -> demo world
  // A scratch copy of the walker's motion, used to ask its own collision and
  // floor-height code about points we might teleport to.
  const probe = Object.assign(Object.create(Object.getPrototypeOf(W.motion)), {
    boxes: W.motion.boxes, spawn: W.motion.spawn, position: {}, eye: {}, pitch: 0, yaw: 0, targetPitch: 0, targetYaw: 0,
  });
  const floorAt = (x, z, y) => { probe.teleport({ x, z, y, pitch: 0, yaw: 0 }); return { x: probe.position.x, y: probe.position.y, z: probe.position.z }; };
  const JOINTS = ['wrist', 'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip'];
  for (const f of ['index-finger', 'middle-finger', 'ring-finger', 'pinky-finger']) JOINTS.push(...['metacarpal', 'phalanx-proximal', 'phalanx-intermediate', 'phalanx-distal', 'tip'].map((j) => `${f}-${j}`));
  // All 25 joints of a hand in headset space (x, y, z, radius), or null if untracked.
  function readJoints(frame, hand) {
    const out = new Float32Array(100);
    for (let i = 0; i < 25; i++) {
      const j = hand.get(JOINTS[i]), p = j && frame.getJointPose(j, ref);
      if (!p) return null;
      const t = p.transform.position;
      out.set([t.x, t.y, t.z, p.radius || 0.008], i * 4);
    }
    return out;
  }
  const jw = (raw, i) => new Vector3(raw[i * 4], raw[i * 4 + 1], raw[i * 4 + 2]).applyMatrix4(world);

  function pick(origin, dir, head) {
    if (dir.y > -0.06) return null;
    let y = W.motion.lensFloor, x = 0, z = 0;
    for (let i = 0; i < 3; i++) {   // the floor isn't flat: settle on the height where the ray lands
      const t = (y - origin.y) / dir.y;
      if (!(t > 0)) return null;
      x = origin.x + dir.x * t; z = origin.z + dir.z * t;
      const f = floorAt(x, z, y);
      if (Math.abs(f.y - y) < 0.03) break;
      y = f.y;
    }
    // Walk the floor from under your head towards that point; stop at walls and
    // at steps up you couldn't climb. Drops (into the pool) are fine.
    const sx = head.x, sz = head.z;
    let len = Math.hypot(x - sx, z - sz);
    if (len > MAX_TELEPORT) { x = sx + (x - sx) * MAX_TELEPORT / len; z = sz + (z - sz) * MAX_TELEPORT / len; len = MAX_TELEPORT; }
    const n = Math.max(1, Math.ceil(len / 0.2));
    let yPrev = W.motion.lensFloor, best = null;
    for (let i = 1; i <= n; i++) {
      const qx = sx + (x - sx) * i / n, qz = sz + (z - sz) * i / n;
      const f = floorAt(qx, qz, yPrev);
      if (Math.hypot(f.x - qx, f.z - qz) > 0.05 || f.y - yPrev > 0.45) break;
      yPrev = f.y; best = f;
    }
    if (!best || Math.hypot(best.x - sx, best.z - sz) < 0.4) return null;
    return best;
  }

  function teleportTo(p) {
    // Re-centre so the rig origin sits under your head, then move the rig.
    calibPos.x = rawHead.x; calibPos.z = rawHead.z;
    rebuildCalib();
    W.teleport({ x: p.x, z: p.z, y: p.y, yaw: W.motion.yaw, pitch: 0 });
    P.invalidate();
    fadeStart = performance.now();
  }

  // Right hand: aim + pinch to teleport. Left hand: pinch for the flashlight.
  // Both only count while the back of the hand faces you: with the palm towards
  // you, visionOS shows its own home/exit control and a pinch would hit that.
  function updateHands(frame, head, yawWorld) {
    handsActive = false;
    const seenHands = new Set();
    for (const src of session.inputSources) {
      if (!src.hand || (src.handedness !== 'left' && src.handedness !== 'right')) continue;
      const right = src.handedness === 'right';
      const st = (hands[src.handedness] ||= { pinched: false, dir: null, mark: null, raw: null, armed: false });
      seenHands.add(src.handedness);
      st.raw = readJoints(frame, src.hand);
      if (!st.raw) { st.mark = null; st.dir = null; continue; }
      handsActive = true;
      const wrist = jw(st.raw, 0), idxMeta = jw(st.raw, 5), palm = jw(st.raw, 10), pinkyMeta = jw(st.raw, 20);
      const thumb = jw(st.raw, 4), index = jw(st.raw, 9);
      // Palm normal from the wrist and the index/pinky metacarpals (mirrored for the left hand).
      const normal = idxMeta.clone().sub(wrist).cross(pinkyMeta.clone().sub(wrist)).normalize().multiplyScalar(right ? 1 : -1);
      const facing = normal.dot(head.clone().sub(palm).normalize());   // > 0: palm towards you
      const gap = thumb.distanceTo(index);
      const was = st.pinched;
      st.pinched = was ? gap < 0.035 : gap < 0.018;
      // Only arm a pinch that starts with the back of the hand towards you.
      if (!st.pinched) st.armed = facing < -0.1;
      if (!loggedHands) { loggedHands = true; rlog('hand tracking active', src.handedness, src.targetRayMode, { facing: +facing.toFixed(2) }); }
      if (right) {
        const shoulder = new Vector3(Math.cos(yawWorld) * 0.17, -0.2, -Math.sin(yawWorld) * 0.17).add(head);
        const dir = palm.clone().sub(shoulder).normalize();
        st.dir = st.dir ? st.dir.lerp(dir, 0.45).normalize() : dir;
        if (st.pinched && !was && st.armed && st.mark) { teleportTo(st.mark); st.mark = null; }
        if (!st.pinched) st.mark = st.armed ? pick(palm, st.dir, head) : null;
      } else if (st.pinched && !was && st.armed) {
        toggleTorch();
      }
    }
    for (const k of Object.keys(hands)) if (!seenHands.has(k)) { hands[k].mark = null; hands[k].raw = null; }
  }
  // Stand-in hands: visionOS hides your real hands once a page asks for hand
  // tracking, so we draw the tracked joints as capsules in the present pass.
  const handJoints = new Float32Array(200), handBounds = new Float32Array(8);
  const tmpV = new Vector3();
  function packHands() {
    handJoints.fill(0); handBounds.fill(0);
    ['left', 'right'].forEach((k, h) => {
      const raw = hands[k]?.raw;
      if (!raw) return;
      const c = new Vector3();
      for (let i = 0; i < 25; i++) {
        tmpV.set(raw[i * 4], raw[i * 4 + 1], raw[i * 4 + 2]).applyMatrix4(world);
        handJoints.set([tmpV.x, tmpV.y, tmpV.z, raw[i * 4 + 3]], (h * 25 + i) * 4);
        c.add(tmpV);
      }
      c.multiplyScalar(1 / 25);
      let r = 0;
      for (let i = 0; i < 25; i++) r = Math.max(r, Math.hypot(handJoints[(h * 25 + i) * 4] - c.x, handJoints[(h * 25 + i) * 4 + 1] - c.y, handJoints[(h * 25 + i) * 4 + 2] - c.z));
      handBounds.set([c.x, c.y, c.z, r + 0.03], h * 4);
    });
  }
  const marks = new Float32Array(8);
  function packMarks() {
    marks.fill(0);
    ['left', 'right'].forEach((k, i) => {
      const m = hands[k]?.mark;
      if (m) marks.set([m.x, m.y, m.z, 1], i * 4);
    });
  }

  // --- audio: opening the immersive space blurs/hides the page, and the walker
  // pauses itself on blur/visibilitychange (silencing its sound). Ignore that
  // while we're in VR, and wake the AudioContext if Safari suspends it.
  W.pause = function () {};
  function keepAudio() {
    const snd = W.sound;
    if (!snd || W.audio === false) return;   // respect the Sound checkbox
    if (!W.active) W.start();
    if (!snd.playing) snd.resume?.();
    if (snd.ctx && snd.ctx.state !== 'running') snd.ctx.resume().catch(() => {});
  }
  session.addEventListener('selectstart', keepAudio);   // pinches count as user gestures
  session.addEventListener('select', keepAudio);
  setTimeout(() => rlog('audio', { ctx: W.sound?.ctx?.state, playing: W.sound?.playing, active: W.active }), 3000);

  // --- frame loop
  W.start();
  P.reset();
  let last = 0, time = P.uniforms.time.value;
  status('In VR');

  let frameNo = 0, noPose = 0, statT = 0, statN = 0, statWork = 0;
  const seen = new Set();
  function onFrame(t, frame) {
    session.requestAnimationFrame(onFrame);
    try { step(t, frame); } catch (e) {
      const m = String(e.stack || e);
      if (!seen.has(m)) { seen.add(m); rlog('frame error:', m); }
    }
  }
  function step(t, frame) {
    const w0 = performance.now();
    const pose = frame.getViewerPose(ref);
    if (!pose) { if (++noPose % 90 === 1) rlog('no viewer pose yet', noPose); return; }
    frameNo++;
    if (frameNo % 45 === 0) keepAudio();
    const diag = frameNo === 1 || frameNo === 3 || frameNo === 120;
    if (frameNo === 1) rlog('first pose', { views: pose.views.length, eyes: pose.views.map((v) => v.eye), viewports: pose.views.map((v) => vpOf(layer.getViewport(v))), fb: [layer.framebufferWidth, layer.framebufferHeight], proj0: Array.from(pose.views[0].projectionMatrix).map((x) => +x.toFixed(3)) });
    const dt = last ? Math.max(5e-4, Math.min(0.1, (t - last) / 1000)) : 1 / 90;
    last = t;
    if (!calibrated) calibrate(pose);
    // Start every frame by clearing the XR framebuffer, as three.js does.
    gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
    gl.disable(gl.SCISSOR_TEST);
    gl.colorMask(true, true, true, true); gl.depthMask(true);
    gl.clearColor(0, 0, 0, 1); gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (OUT === 'clear') {   // debug: left eye magenta, right eye cyan, no pipeline
      gl.enable(gl.SCISSOR_TEST);
      pose.views.forEach((view, e) => {
        const vp = layer.getViewport(view);
        gl.scissor(vp.x, vp.y, vp.width, vp.height);
        gl.clearColor(e ? 0 : 1, e ? 1 : 0, 1, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      });
      gl.disable(gl.SCISSOR_TEST);
      if (diag) rlog('colour test frame', frameNo, { fbStatus: gl.checkFramebufferStatus(gl.FRAMEBUFFER), glError: gl.getError(), fb: [layer.framebufferWidth, layer.framebufferHeight] });
      renderer.resetState();
      return;
    }
    renderer.resetState();

    const M = W.motion;
    const pt = pose.transform.position;
    rawHead.set(pt.x, pt.y, pt.z);
    rig.makeRotationY(M.yaw).setPosition(M.position.x, M.lensFloor + (floorSpace ? 0 : EYE_HEIGHT), M.position.z);
    world.multiplyMatrices(rig, calib);
    headM.multiplyMatrices(calib, tmpM.fromArray(pose.transform.matrix));
    updateHands(frame, rawHead.clone().applyMatrix4(world), M.yaw + yawOf(headM));
    packMarks();
    // (a teleport may have re-centred the calibration)
    headM.multiplyMatrices(calib, tmpM.fromArray(pose.transform.matrix));
    const headYaw = yawOf(headM);
    const hp = new Vector3().setFromMatrixPosition(headM);

    // Input -> walker (movement is relative to where you look, not the body yaw).
    const inp = readInput(frame, headYaw);
    if (inp.snap) {
      // Turn around the head, not the rig origin.
      const before = new Vector3(hp.x, 0, hp.z).applyAxisAngle(new Vector3(0, 1, 0), M.yaw);
      M.yaw = M.targetYaw = M.yaw - inp.snap * SNAP;
      const after = new Vector3(hp.x, 0, hp.z).applyAxisAngle(new Vector3(0, 1, 0), M.yaw);
      M.position.x += before.x - after.x;
      M.position.z += before.z - after.z;
      P.invalidate();
    }
    const sh = Math.sin(headYaw), ch = Math.cos(headYaw);
    const dx = inp.fwd * -sh + inp.right * ch, dz = inp.fwd * -ch + inp.right * -sh;
    W.stick = inp.fwd || inp.right ? { forward: -dz, right: dx } : null;
    if (inp.quick) W.pressed.add('ShiftLeft'); else W.pressed.delete('ShiftLeft');
    v.set(0, 0, -1).transformDirection(headM);
    M.pitch = M.targetPitch = Math.asin(Math.max(-1, Math.min(1, v.y))); // the walker's audio follows pitch

    driving = true;
    try {
      W.update(dt);
      W.sound?.update?.(M.position.x, M.position.z, M.yaw + headYaw, M.position.y, 0);
      time += dt;

      rig.makeRotationY(M.yaw).setPosition(M.position.x, M.lensFloor + (floorSpace ? 0 : EYE_HEIGHT), M.position.z);
      world.multiplyMatrices(rig, calib);
      packHands();
      ensureSize(layer.getViewport(pose.views[0]));
      const frame0 = P.frame, cut0 = P.cut;
      pose.views.forEach((view, e) => {
        eyeM.multiplyMatrices(rig, calib).multiply(tmpM.fromArray(view.transform.matrix));
        eyeM.decompose(camera.position, camera.quaternion, camera.scale);
        camera.scale.set(1, 1, 1);
        eyeProjection = view.projectionMatrix;
        const k = Math.min(e, 1);
        if (e > 0) { P.frame = frame0; P.cut = cut0; }
        P.frames = eyeFrames[k];
        P.uniforms.previousVP.value = prevVP[k];
        eyeIndex = e;
        S.xrShareTorch = e > 0;
        P.render(camera, time, dt);
        S.xrShareTorch = false;
        if (diag && e === 0 && out) {
          const px = new Uint8Array(4);
          renderer.readRenderTargetPixels(out, out.width >> 1, out.height >> 1, 1, 1, px);
          rlog('frame', frameNo, 'pipeline centre pixel', Array.from(px), 'stats', P.stats, 'cam', camera.position.toArray().map((x) => +x.toFixed(2)));
        }
        const vp = layer.getViewport(view);
        const errBefore = diag ? gl.getError() : 0;
        if (out) present(vp); else blit(gl, layer, vp);
        if (diag) rlog('frame', frameNo, 'eye', e, { vp: vpOf(vp), errBefore, errAfterPresent: gl.getError(), fb: [layer.framebufferWidth, layer.framebufferHeight], fbStatus: (gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer), gl.checkFramebufferStatus(gl.FRAMEBUFFER)) });
        if (diag) renderer.resetState();
      });
      autoResolution(t);
      statWork += performance.now() - w0; statN++;
      if (t - statT > 5000) {
        if (statT) rlog('perf', { fps: +(statN * 1000 / (t - statT)).toFixed(1), cpuMsPerFrame: +(statWork / statN).toFixed(1), render: [P.width, P.height], torch: !!S.torch });
        statT = t; statN = 0; statWork = 0;
      }
    } finally {
      driving = false;
      eyeIndex = 0;
    }
  }
  session.requestAnimationFrame(onFrame);

  // Every 1.5 s: below 90% of the target, cut pixels roughly in proportion;
  // above 97% for two windows in a row, add 12%. Changes under 5% are ignored,
  // since each resize restarts the temporal anti-aliasing.
  let dynT = 0, dynN = 0, good = 0;
  function autoResolution(t) {
    if (!TARGET) return;
    dynN++;
    if (t - dynT < 1500) return;
    if (dynT) {
      const fps = dynN * 1000 / (t - dynT);
      let next = pixelBudget;
      if (fps < TARGET * 0.9) { next = pixelBudget * Math.max(0.6, Math.min(0.92, fps / TARGET)); good = 0; }
      else if (fps > TARGET * 0.97) { if (++good >= 2) { next = pixelBudget * 1.12; good = 0; } }
      else good = 0;
      next = Math.round(Math.min(maxBudget, Math.max(MIN_BUDGET, next)) / 1e4) * 1e4;
      if (Math.abs(next / pixelBudget - 1) > 0.05) {
        pixelBudget = next;
        rlog('auto resolution', { fps: +fps.toFixed(1), perEyeMP: +(pixelBudget / 1e6).toFixed(2) });
      }
    }
    dynT = t; dynN = 0;
  }

  function present(vp) {
    const tex = renderer.properties.get(out.texture).__webglTexture;
    gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
    gl.viewport(vp.x, vp.y, vp.width, vp.height);
    gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.disable(gl.STENCIL_TEST);
    gl.colorMask(true, true, true, true);
    gl.useProgram(prog.program);
    gl.bindVertexArray(prog.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(prog.uTex, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, renderer.properties.get(P.main.depthTexture).__webglTexture);
    gl.uniform1i(prog.uDepth, 1);
    gl.uniformMatrix4fv(prog.uInvVP, false, P.uniforms.invVP.value.elements);
    gl.uniform4fv(prog.uMarks, marks);
    gl.uniform4fv(prog.uJoints, handJoints);
    gl.uniform4fv(prog.uBounds, handBounds);
    gl.uniform3f(prog.uEye, camera.position.x, camera.position.y, camera.position.z);
    gl.uniform1f(prog.uTime, performance.now() / 1000);
    gl.uniform1f(prog.uFade, Math.min(1, (performance.now() - fadeStart) / 180));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
    renderer.resetState();
  }

  function blit(gl, layer, vp) {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, layer.framebuffer);
    gl.disable(gl.SCISSOR_TEST);
    gl.blitFramebuffer(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight,
      vp.x, vp.y, vp.x + vp.width, vp.y + vp.height, gl.COLOR_BUFFER_BIT, gl.LINEAR);
    renderer.resetState();
  }

  session.addEventListener('end', () => {
    rlog('session ended after', frameNo, 'frames');
    if (out) { delete P.lensTarget; out.dispose(); }
    P.frames = origFrames;
    P.uniforms.previousVP.value = origPrevVP;
    eyeFrames[1]?.forEach((t) => t.dispose());
    delete P.render; delete W.update; delete camera.updateProjectionMatrix;
    if (P.render !== origRender) P.render = origRender;
    if (W.update !== origUpdate) W.update = origUpdate;
    drawers.forEach((o, i) => { o.draw = origDraws[i]; });
    if (origPrepareTorch) P.set.prepareTorch = origPrepareTorch;
    delete S.xrShareTorch;
    Object.assign(S, saved);
    W.stick = null; W.pressed.clear();
    camera.scale.set(1, 1, 1);
    delete W.pause;   // back to the real pause
    W.pause();
    W.motion.pitch = W.motion.targetPitch = 0;
    W.motion.pose(camera);   // back to the walker's own camera
    hook.resize();
    P.reset();
    status('Ready');
  });
}

function makeQuadProgram(gl) {
  const sh = (type, src) => {
    const o = gl.createShader(type); gl.shaderSource(o, src); gl.compileShader(o);
    if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o));
    return o;
  };
  const program = gl.createProgram();
  gl.attachShader(program, sh(gl.VERTEX_SHADER, `#version 300 es
    out vec2 uv;
    void main() {
      uv = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
      gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
    }`));
  gl.attachShader(program, sh(gl.FRAGMENT_SHADER, `#version 300 es
    precision highp float;
    uniform sampler2D tex;
    uniform highp sampler2D depthTex;
    uniform mat4 invVP;
    uniform vec4 marks[2];   // teleport targets: xyz on the floor, w = 1 when shown
    uniform float time, fade;
    uniform vec4 joints[50];     // both hands, 25 joints each: xyz world, w radius
    uniform vec4 handBounds[2];  // bounding sphere per hand, w = 0 when not tracked
    uniform vec3 eye;
    in vec2 uv;
    out vec4 color;
    // Bones as joint pairs: thumb, four fingers, then palm webbing.
    const int BA[31] = int[31](0,1,2,3, 0,5,6,7,8, 0,10,11,12,13, 0,15,16,17,18, 0,20,21,22,23, 6,11,16, 1, 5,10,15);
    const int BB[31] = int[31](1,2,3,4, 5,6,7,8,9, 10,11,12,13,14, 15,16,17,18,19, 20,21,22,23,24, 11,16,21, 6, 10,15,20);
    float capsule(vec3 ro, vec3 rd, vec3 pa, vec3 pb, float r) {
      vec3 ba = pb - pa, oa = ro - pa;
      float baba = dot(ba, ba), bard = dot(ba, rd), baoa = dot(ba, oa), rdoa = dot(rd, oa), oaoa = dot(oa, oa);
      float a = baba - bard * bard, b = baba * rdoa - baoa * bard, c = baba * oaoa - baoa * baoa - r * r * baba;
      float h = b * b - a * c;
      if (h >= 0.0) {
        float t = (-b - sqrt(h)) / a;
        float y = baoa + t * bard;
        if (y > 0.0 && y < baba) return t;
        vec3 oc = y <= 0.0 ? oa : ro - pb;
        b = dot(rd, oc); c = dot(oc, oc) - r * r; h = b * b - c;
        if (h > 0.0) return -b - sqrt(h);
      }
      return -1.0;
    }
    void main() {
      vec3 c = texture(tex, uv).rgb;
      float d = texture(depthTex, uv).r;
      vec4 p = invVP * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
      vec3 w = p.xyz / p.w;
      if (d < 1.0) {
        // Project the ring onto the real scene surface, so it hugs steps and
        // rubble and hides behind walls.
        for (int i = 0; i < 2; i++) {
          vec4 m = marks[i];
          if (m.w < 0.5) continue;
          float r = length(w.xz - m.xz);
          float onFloor = 1.0 - smoothstep(0.12, 0.3, abs(w.y - m.y));
          float aa = fwidth(r) * 1.5 + 1e-4;
          float R = 0.3 + 0.015 * sin(time * 4.0);
          float ring = smoothstep(R - 0.05 - aa, R - 0.05, r) * (1.0 - smoothstep(R, R + aa, r));
          float dotMark = 1.0 - smoothstep(0.045, 0.045 + aa, r);
          float fill = (1.0 - smoothstep(R - 0.05, R, r)) * 0.14;
          float a = clamp(ring + dotMark * 0.9 + fill, 0.0, 1.0) * onFloor;
          c = mix(c, vec3(1.0, 0.88, 0.66), a * 0.95);
        }
      }
      // Hands: ray-trace the bone capsules, depth-tested against the scene.
      vec4 pf = invVP * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
      vec3 rd = normalize(pf.xyz / pf.w - eye);
      float sceneT = d < 1.0 ? length(w - eye) : 1e9;
      float bestT = 1e9; vec3 bestN = vec3(0.0);
      for (int h = 0; h < 2; h++) {
        vec4 bnd = handBounds[h];
        if (bnd.w <= 0.0) continue;
        vec3 oc = eye - bnd.xyz;
        float b = dot(oc, rd);
        if (b * b - (dot(oc, oc) - bnd.w * bnd.w) < 0.0) continue;
        for (int i = 0; i < 31; i++) {
          vec4 A = joints[h * 25 + BA[i]], B = joints[h * 25 + BB[i]];
          float r = i >= 24 ? 0.011 : clamp(min(A.w, B.w), 0.006, 0.012);
          float t = capsule(eye, rd, A.xyz, B.xyz, r);
          if (t > 0.0 && t < bestT) {
            bestT = t;
            vec3 q = eye + rd * t - A.xyz, ba = B.xyz - A.xyz;
            bestN = normalize(q - clamp(dot(q, ba) / dot(ba, ba), 0.0, 1.0) * ba);
          }
        }
      }
      if (bestT < sceneT) {
        float ndv = clamp(dot(bestN, -rd), 0.0, 1.0);
        vec3 hc = vec3(0.93, 0.9, 0.85) * (0.4 + 0.6 * ndv) + vec3(1.0, 0.9, 0.75) * pow(1.0 - ndv, 3.0) * 0.5;
        c = mix(c, hc, 0.8);
      }
      color = vec4(c * fade, 1.0);
    }`));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  const u = (n) => gl.getUniformLocation(program, n);
  return { program, vao: gl.createVertexArray(), uTex: u('tex'), uDepth: u('depthTex'), uInvVP: u('invVP'), uMarks: u('marks'), uJoints: u('joints'), uBounds: u('handBounds'), uEye: u('eye'), uTime: u('time'), uFade: u('fade') };
}

function vpOf(vp) { return vp ? { x: vp.x, y: vp.y, w: vp.width, h: vp.height } : null; }
