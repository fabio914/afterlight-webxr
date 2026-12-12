// A stand-in WebXR device for smoke-testing xr.js on a desktop browser.
// Injected before the page loads (see test/smoke.mjs). Two 1600x1500 eyes,
// 64 mm IPD, a seated head at 1.2 m, and an optional scripted gaze+pinch.
(() => {
  const EYE_W = 1600, EYE_H = 1500, IPD = 0.064, HEAD_Y = 1.2;
  const persp = (fovY, aspect, near, far, shift = 0) => {
    const f = 1 / Math.tan(fovY / 2);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, shift, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  };
  const T = (x, y, z) => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
  const listeners = {};
  const state = window.__fakeXR = { frames: 0, pinch: null, shot: null, stats: null, errors: [] };

  WebGL2RenderingContext.prototype.makeXRCompatible = async function () {};
  class FakeLayer {
    constructor(session, gl) {
      this.gl = gl;
      const prev = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      this.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, EYE_W * 2, EYE_H);
      this.framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
    }
    getViewport(view) { return { x: view.eye === 'left' ? 0 : EYE_W, y: 0, width: EYE_W, height: EYE_H }; }
  }
  window.XRWebGLLayer = FakeLayer;

  const fakeHand = { size: 25, get: (name) => ({ name }) };
  const handSource = { targetRayMode: 'tracked-pointer', handedness: 'right', hand: fakeHand, targetRaySpace: {} };
  const pinchSource = { targetRayMode: 'transient-pointer', handedness: 'right', targetRaySpace: { hand: true }, gripSpace: { hand: true } };
  const session = {
    inputSources: [], renderState: {},
    updateRenderState(s) { Object.assign(this.renderState, s); },
    async requestReferenceSpace() { return { addEventListener() {} }; },
    addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
    end() { (listeners.end || []).forEach((fn) => fn({})); this.ended = true; },
    requestAnimationFrame(cb) {
      return requestAnimationFrame((t) => {
        if (this.ended) return;
        state.frames++;
        // Scripted pinch: hold from frame 20 to 70, hand pushed 10 cm forward.
        if (state.pinchFrom != null) {
          const f = state.frames;
          if (f === state.pinchFrom) { this.inputSources = [pinchSource]; (listeners.inputsourceschange || []).forEach((fn) => fn({ added: [pinchSource], removed: [] })); }
          if (f === state.pinchTo) { this.inputSources = []; (listeners.inputsourceschange || []).forEach((fn) => fn({ added: [], removed: [pinchSource] })); }
          state.handZ = -0.3 - Math.min(0.1, Math.max(0, (f - state.pinchFrom) * 0.01));
        }
        if (state.handFrom != null && state.frames === state.handFrom) {
          this.inputSources = [handSource];
          (listeners.inputsourceschange || []).forEach((fn) => fn({ added: [handSource], removed: [] }));
        }
        state.handPinched = state.pinchHandAt != null && state.frames >= state.pinchHandAt && state.frames < state.pinchHandAt + 6;
        try { cb(t, frame); } catch (e) { state.errors.push(String(e && e.stack || e)); throw e; }
        if ([].concat(state.shotAt).includes(state.frames)) capture(this.renderState.baseLayer);
      });
    },
  };
  const views = ['left', 'right'].map((eye, i) => ({
    eye,
    transform: { matrix: T((i ? 1 : -1) * IPD / 2, HEAD_Y, 0), position: { x: (i ? 1 : -1) * IPD / 2, y: HEAD_Y, z: 0 } },
    projectionMatrix: persp(1.75, EYE_W / EYE_H, 0.038, 148, (i ? -1 : 1) * 0.08),
  }));
  const frame = {
    getViewerPose() { return { transform: { matrix: T(0, HEAD_Y, 0), position: { x: 0, y: HEAD_Y, z: 0 } }, views }; },
    getJointPose(joint) {
      const W = [0.2, 0.86, -0.3];
      const fingers = { index: -0.02, middle: 0, ring: 0.02, pinky: 0.04 };
      const along = { metacarpal: -0.04, 'phalanx-proximal': -0.09, 'phalanx-intermediate': -0.12, 'phalanx-distal': -0.14, tip: -0.16 };
      const thumb = { metacarpal: [-0.03, -0.03], 'phalanx-proximal': [-0.05, -0.06], 'phalanx-distal': [-0.06, -0.08], tip: [-0.065, -0.1] };
      let o = null;
      const n = joint.name;
      if (n === 'wrist') o = [0, 0, 0];
      else if (n.startsWith('thumb-')) { const k = thumb[n.slice(6)]; o = [k[0], -0.01, k[1]]; if (n === 'thumb-tip' && state.handPinched) o = [-0.015, -0.01, -0.16]; }
      else { const f = n.split('-finger-'); if (fingers[f[0]] != null) o = [fingers[f[0]], -0.01 * (along[f[1]] / -0.16), along[f[1]]]; }
      return o ? { radius: 0.009, transform: { position: { x: W[0] + o[0], y: W[1] + o[1], z: W[2] + o[2] } } } : null;
    },
    getPose(space) { return space.hand ? { transform: { position: { x: 0.2, y: 1.0, z: state.handZ ?? -0.3 } } } : null; },
  };
  Object.defineProperty(navigator, 'xr', { configurable: true, value: { isSessionSupported: async () => true, requestSession: async () => session } });

  function capture(layer) {
    const gl = layer.gl, w = EYE_W * 2, h = EYE_H;
    const px = new Uint8Array(w * h * 4);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, layer.framebuffer);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    window.afterlight.renderer.resetState();
    const half = (x0) => { let s = 0, n = 0; for (let y = 0; y < h; y += 7) for (let x = x0; x < x0 + EYE_W; x += 7) { const i = (y * w + x) * 4; s += px[i] + px[i + 1] + px[i + 2]; n += 3; } return s / n; };
    state.stats = { left: half(0), right: half(EYE_W) };
    const c = document.createElement('canvas'); c.width = w / 2; c.height = h / 2;
    const full = new ImageData(new Uint8ClampedArray(px.buffer), w, h);
    const tmp = document.createElement('canvas'); tmp.width = w; tmp.height = h;
    const tc = tmp.getContext('2d'); tc.putImageData(full, 0, 0);
    const cc = c.getContext('2d'); cc.translate(0, c.height); cc.scale(0.5, -0.5); cc.drawImage(tmp, 0, 0);
    state.shot = c.toDataURL('image/jpeg', 0.85);
    (state.shots ||= []).push(state.shot);
  }
})();
