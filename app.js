/*
 * PSII Web: Phantasy Star II in the browser, with the 3DS build's map and party screen.
 *
 * psii.wasm holds the emulator (PicoDrive), the libretro host and the HUD, built from the
 * same C sources as the 3DS app (web/src/web_host.c is its API). This file is the
 * platform: page layout for phones (portrait and landscape) and computers, touch
 * controls, keyboard and gamepads, sound, and files kept in the browser (IndexedDB).
 * Nothing leaves the device: the ROM is read from a file the player picks.
 */
'use strict';

const VERSION = '14f44bf-202611301540';

// libretro joypad bits; PicoDrive maps Y -> Mega Drive A, B -> B, A -> C
const BTN = { B: 1 << 0, Y: 1 << 1, START: 1 << 3, UP: 1 << 4, DOWN: 1 << 5, LEFT: 1 << 6, RIGHT: 1 << 7, A: 1 << 8 };
const MD = { A: BTN.Y, B: BTN.B, C: BTN.A, START: BTN.START };

// HUD requests (source/hud/hud.h)
const ACT = { CYCLE_SCALE: 1, SAVE_STATE: 2, LOAD_STATE: 4, QUIT: 8, SETTINGS_CHANGED: 16, IMPORT_SAVE: 32,
  NOTE_INPUT: 64, NOTES_CHANGED: 128 };
const TEXT = { SCALE: 0, STATE: 1, DIAG1: 2, DIAG2: 3 };

const PICTURES = ['4:3', '4:3 smooth', 'square pixels', 'pixel-exact'];
const HUD_W = 320, HUD_H = 240;

const $ = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const standalone = () => matchMedia('(display-mode: fullscreen)').matches ||
  matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/* ------------------------------------------------------------------ storage */

const store = {
  db: null,
  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('psii-web', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('files');
      req.onsuccess = () => { this.db = req.result; resolve(); };
      req.onerror = () => reject(req.error);
    });
  },
  tx(mode, fn) {
    return new Promise((resolve, reject) => {
      const t = this.db.transaction('files', mode);
      const r = fn(t.objectStore('files'));
      t.oncomplete = () => resolve(r && r.result);
      t.onerror = () => reject(t.error);
    });
  },
  get(key) { return this.tx('readonly', s => s.get(key)); },
  set(key, value) { return this.tx('readwrite', s => s.put(value, key)); },
  del(key) { return this.tx('readwrite', s => s.delete(key)); },
};

/* ------------------------------------------------------------------ helpers */

let toastTimer = 0;
function toast(text, ms = 2200) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function stamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result));
    r.onerror = () => reject(r.error);
    r.readAsArrayBuffer(file);
  });
}

/* Hands a file to the player: the share sheet on phones (Save to Files), else a download. */
async function exportFile(name, data, type = 'application/octet-stream') {
  const file = new File([data], name, { type });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
      await navigator.share({ files: [file] });
      return;
    }
  } catch (e) {
    if (e.name === 'AbortError') return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/* ------------------------------------------------------------------ the module */

let M = null;   // the Emscripten module
let romTag = null;
let settings = { touch: 'auto', picture: '4:3', style: 0, volume: 80 };

function cstr(s) {
  const n = M.lengthBytesUTF8(s) + 1;
  const p = M._malloc(n);
  M.stringToUTF8(s, p, n);
  return p;
}

function withBytes(bytes, fn) {
  const p = M._malloc(Math.max(1, bytes.length));
  M.HEAPU8.set(bytes, p);
  try { return fn(p, bytes.length); } finally { M._free(p); }
}

function setText(slot, s) {
  const p = cstr(s);
  M._wh_hud_set_text(slot, p);
  M._free(p);
}

function identify(bytes) {
  const name = M._malloc(128);
  const r = withBytes(bytes, (p, n) => M._wh_rom_identify(p, n, name, 128));
  const label = M.UTF8ToString(name);
  M._free(name);
  return r < 0 ? null : { expected: !(r & 1), improvement: !!(r & 2), name: label };
}

/* ------------------------------------------------------------------ sound */

const audio = {
  ctx: null, node: null, worklet: false, queuedFrames: 0, underruns: 0, frac: 0, coreRate: 44100,
  targetMs: 70, gain: null, starting: false, scriptQueue: [], scriptOff: 0, primed: false,

  // On a user gesture (browsers start sound only then).
  async start() {
    if (this.ctx) {
      if (this.ctx.state !== 'running') this.ctx.resume();
      return;
    }
    if (this.starting) return;
    this.starting = true;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* older Safari */ }
    const ctx = new AC({ latencyHint: 'interactive' });
    this.ctx = ctx;
    ctx.resume();
    this.gain = ctx.createGain();
    this.gain.gain.value = settings.volume / 100;
    this.gain.connect(ctx.destination);
    if (ctx.audioWorklet && window.isSecureContext) {
      try {
        await ctx.audioWorklet.addModule('audio-worklet.js');
        this.node = new AudioWorkletNode(ctx, 'psii-audio', { outputChannelCount: [2] });
        this.node.port.onmessage = e => { this.queuedFrames = e.data.queued; this.underruns = e.data.underruns; };
        this.node.port.postMessage({ target: Math.round(ctx.sampleRate * this.targetMs / 1000) });
        this.node.connect(this.gain);
        this.worklet = true;
        return;
      } catch (e) {
        console.warn('AudioWorklet unavailable', e);
      }
    }
    // older browsers and plain-http pages: ScriptProcessorNode
    const sp = ctx.createScriptProcessor(1024, 0, 2);
    sp.onaudioprocess = ev => this.scriptProcess(ev.outputBuffer);
    sp.connect(this.gain);
    this.node = sp;
  },

  scriptProcess(buf) {
    const L = buf.getChannelData(0), R = buf.getChannelData(1), len = L.length;
    const target = this.ctx.sampleRate * this.targetMs / 1000;
    if (!this.primed && this.queuedFrames >= target) this.primed = true;
    let i = 0;
    if (this.primed) {
      while (i < len && this.scriptQueue.length) {
        const q = this.scriptQueue[0];
        while (i < len && this.scriptOff < q.length) {
          L[i] = q[this.scriptOff]; R[i] = q[this.scriptOff + 1];
          this.scriptOff += 2; i++; this.queuedFrames--;
        }
        if (this.scriptOff >= q.length) { this.scriptQueue.shift(); this.scriptOff = 0; }
      }
      if (i < len) { this.primed = false; this.underruns++; }
    }
    for (; i < len; i++) { L[i] = 0; R[i] = 0; }
  },

  running() { return this.ctx && this.ctx.state === 'running' && this.node; },
  queuedMs() { return this.running() ? this.queuedFrames * 1000 / this.ctx.sampleRate : 0; },

  // One emulated frame's samples (interleaved int16 at the core's rate).
  push(ptr, frames) {
    if (!this.running() || !frames) return;
    const pcm = new Int16Array(M.HEAP16.buffer, ptr, frames * 2);
    const q = this.queuedMs();
    if (q > 250) return; // far ahead (after a stall): drop rather than add lag
    // resample to the device rate, nudged (at most 0.5 %) towards the target queue
    let ratio = this.ctx.sampleRate / this.coreRate;
    ratio *= 1 + 0.005 * clamp((this.targetMs - q) / this.targetMs, -1, 1);
    const exact = frames * ratio + this.frac;
    const n = Math.max(1, Math.floor(exact));
    this.frac = exact - n;
    const out = new Float32Array(n * 2);
    const step = (frames - 1) / Math.max(1, n - 1);
    for (let i = 0; i < n; i++) {
      const x = i * step, i0 = Math.floor(x), i1 = Math.min(frames - 1, i0 + 1), f = x - i0;
      out[2 * i] = (pcm[2 * i0] * (1 - f) + pcm[2 * i1] * f) / 32768;
      out[2 * i + 1] = (pcm[2 * i0 + 1] * (1 - f) + pcm[2 * i1 + 1] * f) / 32768;
    }
    if (this.worklet) {
      this.node.port.postMessage({ samples: out }, [out.buffer]);
    } else {
      this.scriptQueue.push(out);
    }
    this.queuedFrames += n;
  },

  // > 1: the next frame should take longer (sound queue too full), < 1: shorter.
  pace() {
    if (!this.running()) return 1;
    return 1 - clamp(0.1 * (this.queuedMs() - this.targetMs) / this.targetMs, -0.06, 0.06);
  },

  resync() {
    this.frac = 0;
    this.queuedFrames = 0;
    if (this.worklet) this.node.port.postMessage({ reset: true });
    this.scriptQueue = []; this.scriptOff = 0; this.primed = false;
  },

  setVolume(v) { if (this.gain) this.gain.gain.value = v / 100; },
};

/* ------------------------------------------------------------------ input */

const input = {
  keys: 0,          // from the keyboard
  touch: 0,         // from the on-screen controls
  pad: 0,           // from gamepads
  padHeld: new Set(),
  toggleMenu: false,
  toggleStyle: false,
  hudTouch: null,   // {id, x, y} on the map screen, in HUD pixels
  pointers: new Map(), // on-screen control pointers: id -> {kind, x, y}
  usedTouch: false,
};

const KEYMAP = { ArrowUp: BTN.UP, ArrowDown: BTN.DOWN, ArrowLeft: BTN.LEFT, ArrowRight: BTN.RIGHT,
  KeyZ: MD.A, KeyX: MD.B, KeyC: MD.C, Enter: MD.START, NumpadEnter: MD.START };

function onKey(e, down) {
  if (!$('sheet-note').hidden || !$('sheet-files').hidden || !game.running) return;
  audio.start();
  const bit = KEYMAP[e.code];
  if (bit && !e.altKey && !e.ctrlKey && !e.metaKey) {
    input.keys = down ? input.keys | bit : input.keys & ~bit;
    e.preventDefault();
    return;
  }
  if (!down) return;
  if (e.code === 'Escape') { input.toggleMenu = true; e.preventDefault(); }
  else if (e.code === 'F2') { e.preventDefault(); stateSave(); }
  else if (e.code === 'F4') { e.preventDefault(); stateLoad(); }
  else if (e.code === 'F5') { e.preventDefault(); cyclePicture(); }
  else if (e.code === 'F6') { e.preventDefault(); input.toggleStyle = true; }
}
window.addEventListener('keydown', e => onKey(e, true));
window.addEventListener('keyup', e => onKey(e, false));
window.addEventListener('blur', () => { input.keys = 0; });

function pollGamepads() {
  let mask = 0;
  const held = new Set();
  for (const gp of (navigator.getGamepads ? navigator.getGamepads() : [])) {
    if (!gp) continue;
    const b = i => gp.buttons[i] && gp.buttons[i].pressed;
    const ax = gp.axes[0] || 0, ay = gp.axes[1] || 0;
    if (b(12) || ay < -0.5) mask |= BTN.UP;
    if (b(13) || ay > 0.5) mask |= BTN.DOWN;
    if (b(14) || ax < -0.5) mask |= BTN.LEFT;
    if (b(15) || ax > 0.5) mask |= BTN.RIGHT;
    // standard mapping: 0 bottom, 1 right, 2 left, 3 top, 4/5 shoulders, 8 back, 9 start
    [[0, 'A'], [1, 'B'], [2, 'X'], [3, 'Y'], [4, 'LB'], [5, 'RB'], [8, 'BACK'], [9, 'START']]
      .forEach(([i, n]) => { if (b(i)) held.add(n); });
  }
  const pressed = n => held.has(n) && !input.padHeld.has(n);
  if (held.has('BACK')) {
    if (pressed('START')) input.toggleMenu = true;
    if (pressed('LB')) input.toggleStyle = true;
    if (pressed('RB')) cyclePicture();
    if (pressed('Y')) stateSave();
    if (pressed('X')) stateLoad();
  } else {
    // Mega Drive A, B, C on the left, bottom and right face buttons
    if (held.has('X')) mask |= MD.A;
    if (held.has('A')) mask |= MD.B;
    if (held.has('B')) mask |= MD.C;
    if (held.has('START')) mask |= MD.START;
  }
  if (held.size) audio.start();
  input.padHeld = held;
  input.pad = mask;
}

/* ---- on-screen controls ---- */

const pad = { show: false, dpad: null, buttons: [] }; // geometry from layout(), page pixels

function touchWanted() {
  if (settings.touch === 'on') return true;
  if (settings.touch === 'off') return false;
  return matchMedia('(pointer: coarse)').matches || input.usedTouch;
}

function controlAt(x, y) {
  const d = pad.dpad;
  if (d && Math.hypot(x - d.cx, y - d.cy) <= d.r * 1.25) return 'dpad';
  let best = null, bestD = Infinity;
  for (const b of pad.buttons) {
    const dist = b.pill ? (Math.abs(x - b.cx) <= b.w / 2 + 8 && Math.abs(y - b.cy) <= b.h / 2 + 8 ? 0 : Infinity)
      : Math.hypot(x - b.cx, y - b.cy) / (b.r * 1.35);
    if (dist <= 1 && dist < bestD) { best = b.name; bestD = dist; }
  }
  return best;
}

function dpadBits(x, y) {
  const d = pad.dpad, dx = x - d.cx, dy = y - d.cy, dist = Math.hypot(dx, dy);
  if (dist < d.r * 0.18) return 0;
  const ax = dx / dist, ay = dy / dist, s = 0.38; // sin 22.5 degrees: eight directions
  return (ay < -s ? BTN.UP : 0) | (ay > s ? BTN.DOWN : 0) | (ax < -s ? BTN.LEFT : 0) | (ax > s ? BTN.RIGHT : 0);
}

function updateTouchButtons() {
  let mask = 0;
  const on = new Set();
  for (const p of input.pointers.values()) {
    if (p.kind === 'dpad') {
      const bits = dpadBits(p.x, p.y);
      mask |= bits;
      if (bits & BTN.UP) on.add('up');
      if (bits & BTN.DOWN) on.add('down');
      if (bits & BTN.LEFT) on.add('left');
      if (bits & BTN.RIGHT) on.add('right');
    } else {
      const name = controlAt(p.x, p.y); // buttons: slide from one to the next
      if (name && name !== 'dpad') {
        mask |= MD[name];
        on.add(name);
      }
    }
  }
  if ((mask & ~input.touch) && navigator.vibrate) navigator.vibrate(8);
  input.touch = mask;
  for (const arm of ['up', 'down', 'left', 'right']) document.querySelector(`.dpad .${arm}`).classList.toggle('on', on.has(arm));
  for (const name of ['A', 'B', 'C', 'START']) $(`btn-${name.toLowerCase()}`).classList.toggle('on', on.has(name));
}

function hudPoint(e) {
  const r = $('hud').getBoundingClientRect();
  return { x: Math.round((e.clientX - r.left) * HUD_W / r.width), y: Math.round((e.clientY - r.top) * HUD_H / r.height) };
}

function onPointerDown(e) {
  if (e.pointerType === 'touch' && !input.usedTouch) { input.usedTouch = true; layout(); }
  audio.start();
  if (!game.running) return;
  if (e.target === $('hud') && !input.hudTouch) {
    const p = hudPoint(e);
    input.hudTouch = { id: e.pointerId, ...p };
    $('hud').setPointerCapture(e.pointerId);
    hudNow(); // so that even the shortest tap is seen pressed
    e.preventDefault();
    return;
  }
  if (pad.show) {
    const kind = controlAt(e.clientX, e.clientY);
    if (kind) {
      input.pointers.set(e.pointerId, { kind: kind === 'dpad' ? 'dpad' : 'button', x: e.clientX, y: e.clientY });
      updateTouchButtons();
      e.preventDefault();
    }
  }
}

function onPointerMove(e) {
  if (input.hudTouch && e.pointerId === input.hudTouch.id) {
    Object.assign(input.hudTouch, hudPoint(e));
    return;
  }
  const p = input.pointers.get(e.pointerId);
  if (p) {
    p.x = e.clientX; p.y = e.clientY;
    updateTouchButtons();
  }
}

function onPointerUp(e) {
  if (input.hudTouch && e.pointerId === input.hudTouch.id) {
    input.hudTouch = null;
    hudNow(); // the tap happens here, inside the gesture: file pickers and the keyboard may open
    return;
  }
  if (input.pointers.delete(e.pointerId)) updateTouchButtons();
}

const appEl = $('app');
appEl.addEventListener('pointerdown', onPointerDown, { passive: false });
window.addEventListener('pointermove', onPointerMove, { passive: true });
window.addEventListener('pointerup', onPointerUp);
window.addEventListener('pointercancel', onPointerUp);
appEl.addEventListener('contextmenu', e => e.preventDefault());
// iOS: no double-tap zoom, no rubber-band scrolling
document.addEventListener('touchmove', e => { if (e.target.closest && !e.target.closest('.card')) e.preventDefault(); }, { passive: false });
document.addEventListener('dblclick', e => e.preventDefault());

/* ------------------------------------------------------------------ layout */

function layout() {
  const cs = getComputedStyle(appEl);
  const pl = parseFloat(cs.paddingLeft), pt = parseFloat(cs.paddingTop);
  const W = appEl.clientWidth - pl - parseFloat(cs.paddingRight);
  const H = appEl.clientHeight - pt - parseFloat(cs.paddingBottom);
  const dpr = window.devicePixelRatio || 1;
  const touch = touchWanted();
  pad.show = touch && game.running;
  $('pad').hidden = !pad.show;
  const gameCanvas = $('game');
  const fw = gameCanvas.width, fh = gameCanvas.height;
  const aspect = settings.picture === 'square pixels' ? fw / fh : 4 / 3;

  // the game's picture inside a box
  const fitGame = (bw, bh) => {
    let w, h;
    if (settings.picture === 'pixel-exact') {
      const k = Math.max(1, Math.floor(Math.min(bw * dpr / fw, bh * dpr / fh)));
      w = fw * k / dpr; h = fh * k / dpr;
      if (w > bw || h > bh) { const s = Math.min(bw / w, bh / h); w *= s; h *= s; }
    } else {
      w = Math.min(bw, bh * aspect); h = w / aspect;
    }
    return { w, h };
  };
  // the HUD: whole device pixels per HUD pixel (crisp font) when that costs little size
  const fitHud = (bw, bh) => {
    let s = Math.min(bw / HUD_W, bh / HUD_H);
    const k = Math.floor(s * dpr);
    if (k >= 2 && k / dpr >= s * 0.9) s = k / dpr;
    return { w: HUD_W * s, h: HUD_H * s };
  };
  const place = (el, x, y, w, h) => Object.assign(el.style, { left: `${pl + x}px`, top: `${pt + y}px`, width: `${w}px`, height: `${h}px` });

  let g, gx, gy, hd, hx, hy, area = null, dpadArea = null;
  const landscape = W >= H * 1.15;
  if (landscape) {
    // game on the left at full height, map and party on the right
    const panelW = Math.max(Math.min(320, W * 0.4), W - H * 4 / 3);
    g = fitGame(W - panelW, H);
    gx = (W - panelW - g.w) / 2; gy = (H - g.h) / 2;
    hd = fitHud(panelW, touch ? H * 0.62 : H);
    hx = W - panelW + (panelW - hd.w) / 2;
    hy = touch ? 0 : (H - hd.h) / 2;
    if (touch) {
      const below = H - hd.h;
      if (below >= 110) area = { x: W - panelW, y: hd.h, w: panelW, h: below, solid: true };
      else area = { x: gx + g.w * 0.55, y: H * 0.45, w: g.w * 0.45, h: H * 0.55, solid: false };
      const ds = Math.min(H * 0.42, (W - panelW) * 0.34);
      dpadArea = { x: Math.max(0, gx) + 10, y: H - ds - 14, s: ds };
    }
  } else {
    // portrait: game on top, map and party under it, controls at the bottom (a 3DS on its side)
    const ctrlH = touch ? clamp(H * 0.3, 150, 300) : 0;
    const w = Math.min(W, (H - ctrlH) / 1.5);
    g = fitGame(w, w * 0.75);
    gx = (W - g.w) / 2; gy = 0;
    hd = fitHud(w, w * 0.75);
    hx = (W - hd.w) / 2; hy = w * 0.75;
    if (touch) {
      const top = hy + hd.h, h = H - top;
      const ds = Math.min(h * 0.86, W * 0.42);
      dpadArea = { x: W * 0.04, y: top + (h - ds) / 2, s: ds };
      area = { x: W * 0.46, y: top, w: W * 0.54, h, solid: true };
    }
  }
  place(gameCanvas, gx, gy, g.w, g.h);
  place($('hud'), hx, hy, hd.w, hd.h);
  gameCanvas.classList.toggle('smooth', settings.picture === '4:3 smooth');

  pad.dpad = null;
  pad.buttons = [];
  if (pad.show) {
    $('pad').classList.toggle('solid', !landscape || (area && area.solid));
    const d = dpadArea;
    place($('dpad'), d.x, d.y, d.s, d.s);
    pad.dpad = { cx: pl + d.x + d.s / 2, cy: pt + d.y + d.s / 2, r: d.s / 2 };
    // A B C in a rising row, as on the Mega Drive pad; START above them
    const r = Math.min(area.w / 7.2, area.h / 4.2, 46);
    const baseY = area.y + area.h * (area.solid ? 0.62 : 0.66);
    const cx0 = area.x + area.w / 2 - r * 2.3;
    const spots = [['A', cx0, baseY + r * 0.55], ['B', cx0 + r * 2.3, baseY], ['C', cx0 + r * 4.6, baseY - r * 0.55]];
    for (const [name, cx, cy] of spots) {
      place($(`btn-${name.toLowerCase()}`), cx - r, cy - r, 2 * r, 2 * r);
      $(`btn-${name.toLowerCase()}`).style.fontSize = `${Math.round(r * 0.7)}px`;
      pad.buttons.push({ name, cx: pl + cx, cy: pt + cy, r });
    }
    const sw = Math.max(72, r * 2), sh = Math.max(28, r * 0.75);
    const sx = area.x + area.w / 2, sy = Math.max(area.y + sh / 2 + 6, baseY - r * 2.6);
    place($('btn-start'), sx - sw / 2, sy - sh / 2, sw, sh);
    pad.buttons.push({ name: 'START', cx: pl + sx, cy: pt + sy, w: sw, h: sh, pill: true });
  }
}
window.addEventListener('resize', () => layout());
window.addEventListener('orientationchange', () => setTimeout(layout, 200));

/* ------------------------------------------------------------------ the game */

const game = {
  running: false, paused: false, rom: null, sramSize: 0, sramSaved: 0, sramSeen: 0, sramChanged: 0,
  frame: 0, clock: 0, last: 0, framesRun: 0, emuMs: 0, statusFrames: 0, statusStart: 0, sramStatus: 'no battery save yet',
  gameCtx: null, hudCtx: null,
};

function hudFrame(touching, x, y) {
  const style = input.toggleStyle, menu = input.toggleMenu;
  input.toggleStyle = input.toggleMenu = false;
  if (M._wh_hud_frame(touching ? 1 : 0, x | 0, y | 0, style ? 1 : 0, menu ? 1 : 0)) {
    const img = new ImageData(new Uint8ClampedArray(M.HEAPU8.buffer, M._wh_hud_rgba(), HUD_W * HUD_H * 4), HUD_W, HUD_H);
    game.hudCtx.putImageData(img, 0, 0);
  }
  handleActions(M._wh_hud_actions());
}

function hudNow() {
  const t = input.hudTouch;
  hudFrame(!!t, t ? t.x : 0, t ? t.y : 0);
}

function drawGame() {
  const w = M._wh_video_w(), h = M._wh_video_h();
  if (!w || !h) return;
  const c = $('game');
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; layout(); }
  game.gameCtx.putImageData(new ImageData(new Uint8ClampedArray(M.HEAPU8.buffer, M._wh_video(), w * h * 4), w, h), 0, 0);
}

function runFrame() {
  pollGamepads();
  const buttons = clean(input.keys | input.touch | input.pad);
  const t0 = performance.now();
  const fresh = M._wh_run(buttons);
  game.emuMs += performance.now() - t0;
  audio.push(M._wh_audio(), M._wh_audio_take());
  const t = input.hudTouch;
  hudFrame(!!t, t ? t.x : 0, t ? t.y : 0);
  sramTick();
  if (M._wh_want_fog_flush()) saveFog();
  game.framesRun++;
  return fresh;
}

function clean(mask) {
  // opposite directions at once confuse some games
  if ((mask & BTN.UP) && (mask & BTN.DOWN)) mask &= ~(BTN.UP | BTN.DOWN);
  if ((mask & BTN.LEFT) && (mask & BTN.RIGHT)) mask &= ~(BTN.LEFT | BTN.RIGHT);
  return mask;
}

function loop(now) {
  requestAnimationFrame(loop);
  if (!game.running || game.paused) { game.last = now; return; }
  const fps = game.fps;
  if (!game.last) game.last = now;
  // the emulator runs at the console's rate whatever the display's, following the sound card
  game.clock += Math.min(100, now - game.last) * audio.pace();
  game.last = now;
  let due = Math.floor(game.clock * fps / 1000) - game.done;
  if (due > 4) { game.done += due - 1; due = 1; } // far behind: skip ahead, don't race
  let fresh = false;
  for (; due > 0; due--) { fresh = runFrame() || fresh; game.done++; }
  if (fresh) drawGame();
  if (++game.statusFrames >= 30) status(now);
}

function status(now) {
  const secs = (now - game.statusStart) / 1000;
  const fps = game.framesRun / Math.max(secs, 0.001);
  setText(TEXT.DIAG1, `Emulation ${(game.emuMs / Math.max(1, game.framesRun)).toFixed(1)} ms/frame, ${fps.toFixed(0)} fps. Save: ${game.sramStatus}`);
  setText(TEXT.DIAG2, audio.running()
    ? `Sound ${audio.ctx.sampleRate} Hz, ${audio.queuedMs().toFixed(0)} ms queued, ${audio.underruns} gaps`
    : 'Sound off: tap the screen or press a key to turn it on');
  game.statusFrames = 0; game.framesRun = 0; game.emuMs = 0; game.statusStart = now;
}

/* ---- battery save: written about a second after the game stops changing it ---- */

function sramBytes() { return new Uint8Array(M.HEAPU8.buffer, M._wh_sram(), game.sramSize).slice(); }

function sramTick() {
  if (!game.sramSize) return;
  game.frame++;
  if (game.frame % 15 === 0) {
    const sum = M._wh_sram_checksum();
    if (sum !== game.sramSeen) { game.sramSeen = sum; game.sramChanged = game.frame; }
  }
  if (game.sramSeen !== game.sramSaved && game.frame - game.sramChanged >= 60) saveSram();
}

async function saveSram() {
  if (!game.sramSize) return;
  const sum = M._wh_sram_checksum();
  if (sum === game.sramSaved) return;
  game.sramSaved = sum;
  try {
    await store.set('psii.srm', sramBytes());
    game.sramStatus = `saved ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  } catch (e) {
    game.sramSaved = 0;
    game.sramStatus = 'save FAILED';
    toast('Could not save the game in this browser: is its storage full?', 5000);
  }
}

async function saveFog() {
  const cap = M._wh_fog_max_size();
  const buf = M._malloc(cap);
  const n = withBytes(romTag, tag => M._wh_fog_save(buf, cap, tag));
  const data = new Uint8Array(M.HEAPU8.buffer, buf, n).slice();
  M._free(buf);
  if (n) await store.set('psii.map', data);
}

function loadFog(data) {
  return withBytes(data, (p, n) => withBytes(romTag, tag => M._wh_fog_load(p, n, tag))) === 0;
}

function notesText() {
  const cap = M._wh_notes_max_size();
  const buf = M._malloc(cap);
  const n = M._wh_notes_save(buf, cap);
  const text = new TextDecoder().decode(new Uint8Array(M.HEAPU8.buffer, buf, n));
  M._free(buf);
  return text;
}

async function saveNotes() { await store.set('notes.txt', notesText()); }

function loadNotes(text) {
  const bytes = new TextEncoder().encode(text);
  withBytes(bytes, (p, n) => M._wh_notes_load(p, n));
}

async function flushAll() {
  if (!game.running) return;
  await Promise.all([saveSram(), M._wh_fog_dirty() ? saveFog() : null]);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { flushAll(); input.keys = 0; }
  else { game.last = 0; audio.resync(); }
});
window.addEventListener('pagehide', () => flushAll());

/* ---- save states ---- */

async function stateSave() {
  const size = M._wh_state_size();
  const buf = M._malloc(size);
  const ok = M._wh_state_save(buf, size) === 0;
  const data = new Uint8Array(M.HEAPU8.buffer, buf, size).slice();
  M._free(buf);
  if (ok) await store.set('psii.state', data);
  setText(TEXT.STATE, `${ok ? 'saved' : 'save failed'} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
  toast(ok ? 'State saved' : 'Saving the state failed');
}

/* Loading a state never touches the battery save: states carry a copy of save RAM, which
 * would otherwise roll back in-game saves made since the state. */
async function stateLoad() {
  const data = await store.get('psii.state');
  if (!data) { setText(TEXT.STATE, 'no state saved yet'); toast('No state saved yet'); return; }
  const keep = sramBytes();
  const ok = withBytes(data, (p, n) => M._wh_state_load(p, n)) === 0;
  M.HEAPU8.set(keep, M._wh_sram());
  audio.resync();
  setText(TEXT.STATE, `${ok ? 'loaded' : 'load failed'} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
  toast(ok ? 'State loaded' : 'Loading the state failed');
}

function cyclePicture() {
  settings.picture = PICTURES[(PICTURES.indexOf(settings.picture) + 1) % PICTURES.length];
  saveSettings();
  setText(TEXT.SCALE, settings.picture);
  layout();
  renderSettings();
}

function saveSettings() { store.set('settings', settings); }

/* ---- what the map screen asks for ---- */

function handleActions(act) {
  if (!act) return;
  if (act & ACT.CYCLE_SCALE) cyclePicture();
  if (act & ACT.SETTINGS_CHANGED) { settings.style = M._wh_hud_style(); saveSettings(); }
  if (act & ACT.SAVE_STATE) stateSave();
  if (act & ACT.LOAD_STATE) stateLoad();
  if (act & ACT.IMPORT_SAVE) $('file-import').click();
  if (act & ACT.NOTE_INPUT) openNoteEditor();
  if (act & ACT.NOTES_CHANGED) saveNotes();
  if (act & ACT.QUIT) openFiles();
}

/* ---- the note keyboard ---- */

function openNoteEditor() {
  const buf = M._malloc(256), isNew = M._malloc(4);
  const wanted = M._wh_note_request(buf, 256, isNew);
  const initial = M.UTF8ToString(buf), fresh = new Int32Array(M.HEAPU8.buffer, isNew, 1)[0];
  M._free(buf); M._free(isNew);
  if (!wanted) return;
  game.paused = true; // the game waits while a note is typed, as on the 3DS
  $('note-title').textContent = fresh ? 'New note' : 'Edit note';
  $('note-hint').textContent = fresh ? 'A hint, a goal, anything to remember.' : 'Change the note.';
  const ta = $('note-text');
  ta.value = initial;
  $('note-count').textContent = `${ta.value.length}/200`;
  $('sheet-note').hidden = false;
  ta.focus(); // inside the tap: phones show their keyboard
}

function closeNoteEditor(save) {
  const text = $('note-text').value.trim();
  let changed;
  if (save && text) {
    const p = cstr(text);
    changed = M._wh_note_input(p);
    M._free(p);
  } else {
    changed = M._wh_note_input(0);
  }
  if (changed) saveNotes();
  $('sheet-note').hidden = true;
  $('note-text').blur();
  game.paused = false;
  audio.resync();
}
$('note-text').addEventListener('input', () => { $('note-count').textContent = `${$('note-text').value.length}/200`; });
$('note-text').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); closeNoteEditor(true); }
  if (e.key === 'Escape') closeNoteEditor(false);
});
$('note-save').addEventListener('click', () => closeNoteEditor(true));
$('note-cancel').addEventListener('click', () => closeNoteEditor(false));

/* ---- importing files ---- */

async function importBatterySave(name, raw) {
  const out = M._malloc(game.sramSize), msg = M._malloc(112);
  const ok = withBytes(raw, (p, n) => M._wh_sram_convert(p, n, out, game.sramSize, msg, 112));
  const message = M.UTF8ToString(msg);
  const data = new Uint8Array(M.HEAPU8.buffer, out, game.sramSize).slice();
  M._free(out); M._free(msg);
  if (!ok) { alert(`Can't use ${name}: ${message}`); return; }
  if (!confirm(`Use ${name}?\n\n${message}.\n\nYour current battery save is kept as a backup, and the game restarts: choose Continue.`)) return;
  await saveSram();
  const old = await store.get('psii.srm');
  if (old) await store.set(`psii-before-import-${stamp()}.srm`, old);
  await store.set('psii.srm', data);
  M.HEAPU8.set(data, M._wh_sram());
  game.sramSaved = game.sramSeen = M._wh_sram_checksum();
  game.sramStatus = 'imported';
  M._wh_reset();
  audio.resync();
  toast('Battery save imported: choose Continue');
}

$('file-import').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const raw = await readFile(file);
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.map')) {
    if (loadFog(raw)) { await saveFog(); toast('Explored map added'); }
    else alert(`${file.name} is not an explored map for this ROM.`);
  } else if (lower.endsWith('.txt')) {
    if (confirm(`Replace your notes with the ones in ${file.name}?`)) {
      loadNotes(new TextDecoder().decode(raw));
      await saveNotes();
      toast(`${M._wh_notes_count()} notes loaded`);
    }
  } else {
    await importBatterySave(file.name, raw);
  }
});

/* ---- files and settings ---- */

function renderSettings() {
  for (const b of $('seg-touch').querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === settings.touch);
  for (const b of $('seg-picture').querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === settings.picture);
  $('volume').value = settings.volume;
  $('volume-text').textContent = settings.volume ? `${settings.volume}%` : 'off';
}

function installHint() {
  if (standalone()) return '';
  if (isIOS()) return 'To play full screen from your home screen: Share, then Add to Home Screen.';
  if (/Android/.test(navigator.userAgent)) return 'To play full screen from your home screen: the browser menu, then Install app (or Add to Home screen).';
  return 'Most browsers can install this page as an app (an icon in the address bar or the menu).';
}

function openFiles() {
  game.paused = true;
  $('files-rom').textContent = !game.rom ? '' : `${game.rom.fileName}: ${game.rom.name}` +
    (game.rom.builtFrom ? `. Built from ${game.rom.builtFrom} with FlamePurge's PSII Improvement patches ` +
      '(and this project\'s 0.75x encounters, 1.25x rewards).' : '');
  $('files-sram').textContent = game.sramStatus;
  $('files-install').textContent = installHint();
  $('files-version').textContent = `PSII Web ${VERSION}`;
  $('files-fullscreen-section').hidden = !document.fullscreenEnabled || standalone();
  renderSettings();
  $('sheet-files').hidden = false;
}

function closeFiles() {
  $('sheet-files').hidden = true;
  game.paused = false;
  audio.resync();
}

$('files-close').addEventListener('click', closeFiles);
$('files-import').addEventListener('click', () => $('file-import').click());
$('files-change-rom').addEventListener('click', () => $('file-rom').click());
$('files-fullscreen').addEventListener('click', () => {
  const el = document.documentElement;
  (document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen({ navigationUI: 'hide' })).catch(() => {});
  closeFiles();
});
for (const b of document.querySelectorAll('[data-export]')) {
  b.addEventListener('click', async () => {
    await flushAll();
    const name = b.dataset.export;
    let data = name === 'notes.txt' ? notesText() : await store.get(name);
    if (name === 'psii.srm' && game.sramSize) data = sramBytes();
    if (!data) { toast(`There is no ${name} yet`); return; }
    await exportFile(name, data, name.endsWith('.txt') ? 'text/plain' : 'application/octet-stream');
  });
}
$('seg-touch').addEventListener('click', e => {
  const v = e.target.dataset && e.target.dataset.v;
  if (!v) return;
  settings.touch = v;
  saveSettings(); renderSettings(); layout();
});
for (const p of PICTURES) {
  const b = document.createElement('button');
  b.dataset.v = p;
  b.textContent = p;
  $('seg-picture').appendChild(b);
}
$('seg-picture').addEventListener('click', e => {
  const v = e.target.dataset && e.target.dataset.v;
  if (!v) return;
  settings.picture = v;
  setText(TEXT.SCALE, v);
  saveSettings(); renderSettings(); layout();
});
$('volume').addEventListener('input', e => {
  settings.volume = Number(e.target.value);
  audio.setVolume(settings.volume);
  renderSettings();
});
$('volume').addEventListener('change', saveSettings);

/* ------------------------------------------------------------------ start-up */

function startScreen(html) {
  $('start-body').innerHTML = html;
  $('install-hint').textContent = installHint();
  $('sheet-start').hidden = false;
  const pick = $('start-pick');
  if (pick) pick.addEventListener('click', () => $('file-rom').click());
}

function askForRom(problem = '') {
  startScreen(`${problem ? `<p class="error">${problem}</p>` : ''}
    <p>Choose your copy of the ROM to start. It stays on this device: nothing is uploaded.</p>
    <p class="hint">Made for <code>Phantasy Star II fixed (0.75x encounters, 1.25x rewards).md</code>
    (PSII Improvement v4.5, SHA-1 <code>00b421179aecd7141a3d204e649c1ff84c2f6578</code>).
    The original <code>Phantasy Star II (USA, Europe) (Rev A)</code> works too: the app then builds
    that version from it, with FlamePurge's PSII Improvement patches.</p>
    <div class="row buttons"><button id="start-pick">Choose ROM file</button></div>`);
}

const EXPECTED_FILE = 'Phantasy Star II fixed (0.75x encounters, 1.25x rewards).md';
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function patchFirstStep(data) { return withBytes(data, (p, n) => M._wh_patch_first_step(p, n)); }
function patchInfo(i) {
  return { file: M.UTF8ToString(M._wh_patch_info(i, 0)), what: M.UTF8ToString(M._wh_patch_info(i, 1)),
    who: M.UTF8ToString(M._wh_patch_info(i, 2)) };
}

/* Builds the ROM this app is made for from an earlier build (the original Rev A, or an
 * earlier PSII Improvement build): the patch files come with the site (patches/), the
 * work is done by source/frontend/rom_patch.c, and every step is checked by SHA-1. */
async function buildRom(data, step, progress) {
  const cap = 4 << 20;
  const rom = M._malloc(cap), sizePtr = M._malloc(4), msg = M._malloc(256);
  try {
    M.HEAPU8.set(data, rom);
    new Uint32Array(M.HEAPU8.buffer, sizePtr, 1)[0] = data.length;
    for (let i = step; i < M._wh_patch_steps(); i++) {
      const info = patchInfo(i);
      progress(`${info.what}, by ${info.who}...`);
      const res = await fetch(`patches/${info.file}`);
      if (!res.ok) throw new Error(`Could not download the patch ${info.file} (are you online?).`);
      const ips = new Uint8Array(await res.arrayBuffer());
      const ok = withBytes(ips, (p, n) => M._wh_patch_apply(i, rom, sizePtr, cap, p, n, msg, 256));
      if (!ok) throw new Error(M.UTF8ToString(msg));
    }
    const size = new Uint32Array(M.HEAPU8.buffer, sizePtr, 1)[0];
    const out = new Uint8Array(M.HEAPU8.buffer, rom, size).slice();
    const id = identify(out);
    if (!id || !id.expected) throw new Error('The patched ROM came out wrong.');
    return out;
  } finally {
    M._free(rom); M._free(sizePtr); M._free(msg);
  }
}

/* For the original game (or an earlier PSII Improvement build): offers to build the version
 * this app is made for, saying who made each patch. Resolves to the ROM to play, or null. */
function offerPatch(fileName, data, id) {
  const step = patchFirstStep(data);
  if (id.expected || step < 0) return Promise.resolve({ fileName, data, ...id });
  const steps = [];
  for (let i = step; i < M._wh_patch_steps(); i++) steps.push(patchInfo(i));
  const flame = steps.some(s => s.who === 'FlamePurge');
  startScreen(`<p><b>Found:</b> ${esc(id.name)} <span class="hint">(${esc(fileName)})</span></p>
    <p>This app is made for PSII Improvement, a fan-made update of Phantasy Star II. It can build it from
    your ROM now. Your file is not changed.</p>
    <p>The patches, in order:</p>
    <ul>${steps.map(s => `<li>${esc(s.what)}, by ${esc(s.who)}</li>`).join('')}</ul>
    ${flame ? `<p class="hint">The patches by FlamePurge are FlamePurge's work, with contributions from others
    credited in <a href="patches/PSII_Improvement_v45.txt" target="_blank" rel="noopener">its readme</a>.
    The author of PSII Web did not make them; they come with this app unmodified, as FlamePurge's terms
    allow for non-commercial use.</p>` : ''}
    <p class="hint" id="patch-status"></p>
    <div class="row buttons"><button class="secondary" id="patch-skip">Play this ROM as it is</button>
    <button id="patch-build">Build and play</button></div>`);
  return new Promise(resolve => {
    $('patch-skip').addEventListener('click', () => resolve({ fileName, data, ...id, declinedPatch: true }));
    $('patch-build').addEventListener('click', async () => {
      $('patch-build').disabled = $('patch-skip').disabled = true;
      try {
        const out = await buildRom(data, step, text => { $('patch-status').textContent = `Building: ${text}`; });
        resolve({ fileName: EXPECTED_FILE, data: out, ...identify(out), builtFrom: fileName });
      } catch (e) {
        $('patch-status').innerHTML = `<span class="error">${esc(e.message || e)}</span>`;
        $('patch-build').disabled = $('patch-skip').disabled = false;
      }
    });
  });
}

/* Keeps the ROM to play (with how it was made) and starts it. */
async function useRom(rom) {
  await store.set('rom', { fileName: rom.fileName, data: rom.data, builtFrom: rom.builtFrom || null,
    declinedPatch: !!rom.declinedPatch });
  await startGame(rom);
}

$('file-rom').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  audio.start();
  const data = await readFile(file);
  const id = identify(data);
  if (!id) {
    if (game.running) alert(`${file.name} is not a known Phantasy Star II build.`);
    else askForRom(`${file.name} is not a known Phantasy Star II build.`);
    return;
  }
  if (game.running) { // a new ROM: start afresh (offering to build PSII Improvement from it)
    await store.set('rom', { fileName: file.name, data });
    await flushAll();
    location.reload();
    return;
  }
  const rom = await offerPatch(file.name, data, id);
  if (rom) await useRom(rom);
});

async function startGame(rom) {
  game.rom = rom;
  M.FS.mkdir('/data');
  M.FS.writeFile('/rom.md', rom.data);
  const p = cstr('/rom.md');
  const rc = M._wh_open(p, rom.improvement ? 1 : 0);
  M._free(p);
  if (rc !== 0) { askForRom(`The emulator could not start this ROM (error ${rc}).`); return; }
  romTag = new Uint8Array(8);
  withBytes(rom.data, (rp, n) => {
    const t = M._malloc(8);
    M._wh_rom_tag(rp, n, t);
    romTag.set(new Uint8Array(M.HEAPU8.buffer, t, 8));
    M._free(t);
  });

  // the core reports the save size only before its first frame
  game.sramSize = M._wh_sram_size();
  const srm = await store.get('psii.srm');
  if (srm && srm.length === game.sramSize) {
    M.HEAPU8.set(srm, M._wh_sram());
    game.sramStatus = 'loaded';
  }
  game.sramSaved = game.sramSeen = M._wh_sram_checksum();
  const fog = await store.get('psii.map');
  if (fog && !loadFog(fog)) console.warn('explored map ignored (other ROM or damaged)');
  const notes = await store.get('notes.txt');
  if (notes) loadNotes(notes);
  M._wh_hud_set_style(settings.style ? 1 : 0);
  setText(TEXT.SCALE, settings.picture);
  setText(TEXT.STATE, '');
  if (!rom.expected) setText(TEXT.DIAG2, `ROM: ${rom.name}`);
  audio.coreRate = M._wh_sample_rate();

  game.fps = M._wh_fps() || 60;
  game.gameCtx = $('game').getContext('2d');
  game.hudCtx = $('hud').getContext('2d');
  game.running = true;
  game.clock = 0; game.done = 0; game.last = 0; game.statusStart = performance.now();
  $('sheet-start').hidden = true;
  layout();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
}

async function main() {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('service worker', e));
  }
  startScreen('<p>Loading...</p>');
  try {
    await store.open();
    const saved = await store.get('settings');
    if (saved) settings = { ...settings, ...saved };
  } catch (e) {
    startScreen('<p class="error">This browser does not let the page keep files (private browsing?), so games could not be saved.</p>');
    return;
  }
  M = await createPsii({ printErr: s => console.warn(s) });
  window.psii = { M, game, store, input, pad, get settings() { return settings; } }; // for debugging and tests
  requestAnimationFrame(loop);
  const rom = await store.get('rom');
  const id = rom && identify(rom.data);
  if (!id) { askForRom(rom ? 'The saved ROM is not a known build any more.' : ''); return; }
  if (!rom.declinedPatch && !id.expected) { await useRom(await offerPatch(rom.fileName, rom.data, id)); return; }
  await startGame({ ...rom, ...id });
}

main().catch(e => {
  console.error(e);
  startScreen(`<p class="error">Something went wrong: ${String(e && e.message || e)}</p>`);
});
