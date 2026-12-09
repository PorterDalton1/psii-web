/*
 * PSII Web: Phantasy Star II in the browser, with the 3DS build's map and party screen.
 *
 * psii.wasm holds the same C code the 3DS and desktop versions run (mk/sources.mk): the
 * emulator (PicoDrive), the HUD, and the session around them, which decides when the
 * battery save, explored map and notes are written, handles save states and imports, and
 * resamples the sound. Its API is source/core/api/psii_api.h (the pa_* functions). This
 * file is the platform: page layout for phones (portrait and landscape) and computers,
 * touch controls, keyboard and gamepads, the sound card, and files kept in the browser
 * (IndexedDB). Nothing leaves the device: the ROM is read from a file the player picks.
 */
'use strict';

const VERSION = '549c9a8-202612091654';

// libretro joypad bits; PicoDrive maps Y -> Mega Drive A, B -> B, A -> C
const BTN = { B: 1 << 0, Y: 1 << 1, START: 1 << 3, UP: 1 << 4, DOWN: 1 << 5, LEFT: 1 << 6, RIGHT: 1 << 7, A: 1 << 8 };
const MD = { A: BTN.Y, B: BTN.B, C: BTN.A, START: BTN.START };

// the session's requests (PSII_REQ_* in source/core/app/psii_app.h) and what a frame did
const REQ = { SETTINGS: 1, CYCLE_SCALE: 2, IMPORT_SAVE: 4, NOTE_INPUT: 8, QUIT: 16, FULLSCREEN: 32,
  AUDIO_RESYNC: 64, NOTICE: 128 };
const FRAME = { VIDEO: 1, HUD: 2 };
// pa_frame's input flags (PA_IN_* in source/core/api/psii_api.h)
const IN = { TOUCHING: 1, STYLE: 2, MENU: 4, NOTES: 8, PARTY: 16, ZOOM: 32, RUN: 64 };
const TEXT = { SCALE: 0, STATE: 1, DIAG1: 2, DIAG2: 3 };
// the HUD's texts for the browser (PA_TEXT_* in psii_api.h)
const CONFIG = { APP_NAME: 0, HELP: 1, SCALE_LABEL: 2, QUIT_LABEL: 3 };
const HELP = [
  'On a phone: the D-pad, A, B, C and START',
  'buttons on the screen. Keyboard: arrows,',
  'Z X C for A B C, Enter for START.',
  'Esc: menu. Gamepads work too.',
  '',
  'Menu > Files and settings: your ROM, saves,',
  'touch controls, full screen.',
  '',
  'Map: tap to zoom, drag to look around,',
  'arrows to see other floors of a dungeon',
];

const PICTURES = ['4:3', '4:3 smooth', 'square pixels', 'pixel-exact'];
const HUD_W = 320, HUD_H = 240; // the smallest the map screen is laid out for (the 3DS's), logical pixels
// The map screen's canvas: device pixels, and the whole-number UI scale it is drawn at
// (hud_set_layout). Its layout follows the logical size: a row of four party cards under
// a wide map, two by two in a narrow panel.
const hud = { w: HUD_W, h: HUD_H, s: 1, drawing: false };

const $ = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const standalone = () => matchMedia('(display-mode: fullscreen)').matches ||
  matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/* ------------------------------------------------------------------ storage */

/* Files are kept in IndexedDB, with a copy in memory of the session's own (the battery save,
 * explored map, notes, save state, backups): the session reads and writes those while the
 * game runs (pa_set_storage), and IndexedDB's writes finish in the background. */
const store = {
  db: null,
  files: new Map(), // name -> Uint8Array
  cached: key => key !== 'rom' && key !== 'settings',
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
  set(key, value) {
    if (this.cached(key)) this.files.set(key, typeof value === 'string' ? new TextEncoder().encode(value) : value);
    return this.tx('readwrite', s => s.put(value, key));
  },
  del(key) { this.files.delete(key); return this.tx('readwrite', s => s.delete(key)); },
  async preload() {
    for (const key of ['psii.srm', 'psii.map', 'notes.txt', 'psii.state']) {
      const v = await this.get(key);
      if (v) this.files.set(key, typeof v === 'string' ? new TextEncoder().encode(v) : v);
    }
  },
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

function withString(s, fn) {
  const p = cstr(s);
  try { return fn(p); } finally { M._free(p); }
}

function setText(slot, s) { withString(s, p => M._pa_hud_set_text(slot, p)); }

function identify(bytes) {
  const name = M._malloc(128);
  const r = withBytes(bytes, (p, n) => M._pa_rom_identify(p, n, name, 128));
  const label = M.UTF8ToString(name);
  M._free(name);
  return r < 0 ? null : { expected: !(r & 1), improvement: !!(r & 2), name: label };
}

/* The session's files (psii_storage): reads from the copy in memory, writes to it and to
 * IndexedDB. A battery save IndexedDB could not keep is tried again a second later. */
function connectStorage() {
  const read = M.addFunction((namePtr, buf, cap, exact) => {
    const data = store.files.get(M.UTF8ToString(namePtr));
    if (!data || data.length > cap || (exact && data.length !== exact)) return -1;
    M.HEAPU8.set(data, buf);
    return data.length;
  }, 'iiiii');
  const write = M.addFunction((namePtr, ptr, size) => {
    const name = M.UTF8ToString(namePtr);
    const data = M.HEAPU8.slice(ptr, ptr + size);
    const value = name.endsWith('.txt') ? new TextDecoder().decode(data) : data;
    store.set(name, value).catch(() => {
      if (name === 'psii.srm') M._pa_sram_write_failed();
      toast('Could not save the game in this browser: is its storage full?', 5000);
    });
    return 1;
  }, 'iiii');
  const log = M.addFunction(msg => console.log('[psii]', M.UTF8ToString(msg)), 'vi');
  M._pa_set_storage(read, write, log);
}

/* ------------------------------------------------------------------ sound */

const audio = {
  ctx: null, node: null, worklet: false, queuedFrames: 0, underruns: 0,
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
        await ctx.audioWorklet.addModule(`audio-worklet.js?rev=${VERSION}`);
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

  // One emulated frame's samples, resampled by the session (psii_audio.c) for this device:
  // at its rate, nudged (at most 0.5 %) towards the target queue.
  push() {
    const q = this.queuedMs();
    if (!this.running() || q > 250) { M._pa_audio_clear(); return; } // far ahead (after a stall): drop
    const n = M._pa_audio_resample(this.ctx.sampleRate, q, this.targetMs, 1);
    if (!n) return;
    const pcm = new Int16Array(M.HEAP16.buffer, M._pa_audio_out(), n * 2);
    const out = new Float32Array(n * 2);
    for (let i = 0; i < n * 2; i++) out[i] = pcm[i] / 32768;
    if (this.worklet) {
      this.node.port.postMessage({ samples: out }, [out.buffer]);
    } else {
      this.scriptQueue.push(out);
    }
    this.queuedFrames += n;
  },

  // How fast the emulator should run (the session's psii_audio_speed): < 1 when the sound
  // queue is too full, > 1 when it runs low.
  pace() {
    if (!this.running()) return 1;
    return M._pa_audio_speed(this.queuedMs(), this.targetMs);
  },

  resync() {
    if (M) M._pa_audio_resync();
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
  else if (e.code === 'F2') { e.preventDefault(); M._pa_state_save(); handleRequests(M._pa_requests()); }
  else if (e.code === 'F4') { e.preventDefault(); M._pa_state_load(); handleRequests(M._pa_requests()); }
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
    if (pressed('Y')) { M._pa_state_save(); handleRequests(M._pa_requests()); }
    if (pressed('X')) { M._pa_state_load(); handleRequests(M._pa_requests()); }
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
  return { x: Math.round((e.clientX - r.left) * hud.w / r.width), y: Math.round((e.clientY - r.top) * hud.h / r.height) };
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
  // the map screen fills its box, drawn at the device's own pixels (hudLayout)
  const fitHud = (bw, bh) => ({ w: Math.floor(bw), h: Math.floor(bh) });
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
  hudLayout(hd.w, hd.h, dpr);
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

/* The map screen's canvas at the device's pixels, and a whole-number UI scale: the largest
 * that still leaves at least 320 x 240 logical pixels (crisp text, and the more map the
 * bigger the screen), or one more in a tall side panel that keeps 200 x 400 (the cards two
 * by two, as in the desktop version), so that text is not tiny on a computer's screen. */
function hudLayout(cssW, cssH, dpr) {
  const c = $('hud');
  const w = clamp(Math.round(cssW * dpr), 1, 4096), h = Math.max(1, Math.round(cssH * dpr));
  let s = Math.max(1, Math.floor(Math.min(w / HUD_W, h / HUD_H)));
  if (w / (s + 1) >= 200 && h / (s + 1) >= 400) s++;
  if (w === hud.w && h === hud.h && s === hud.s && c.width === w) return;
  c.width = w; c.height = h;
  Object.assign(hud, { w, h, s });
  if (!M) return;
  M._pa_layout(w, h, s);
  if (game.running && !hud.drawing) hudNow(); // the canvas was cleared: draw it again now
}
window.addEventListener('orientationchange', () => setTimeout(layout, 200));

/* ------------------------------------------------------------------ the game */

const game = {
  running: false, paused: false, rom: null,
  clock: 0, last: 0, framesRun: 0, emuMs: 0, statusFrames: 0, statusStart: 0,
  gameCtx: null, hudCtx: null,
};

/* One frame of the session (pa_frame): the game unless `run` is false, then the HUD with
 * the map screen's touch and the toggles pressed since the last frame. */
function frame(run, buttons = 0) {
  const t = input.hudTouch;
  let flags = run ? IN.RUN : 0;
  if (t) flags |= IN.TOUCHING;
  if (input.toggleStyle) flags |= IN.STYLE;
  if (input.toggleMenu) flags |= IN.MENU;
  input.toggleStyle = input.toggleMenu = false;
  const did = M._pa_frame(buttons, flags, t ? t.x | 0 : 0, t ? t.y | 0 : 0, 0, 0);
  if (did & FRAME.HUD) {
    const img = new ImageData(new Uint8ClampedArray(M.HEAPU8.buffer, M._pa_hud_rgba(), hud.w * hud.h * 4), hud.w, hud.h);
    game.hudCtx.putImageData(img, 0, 0);
  }
  hud.drawing = true; // a request may change the layout: no drawing from inside this frame
  try { handleRequests(M._pa_requests()); } finally { hud.drawing = false; }
  return did;
}

/* A touch on the map screen between frames: so that even the shortest tap is seen. */
function hudNow() { frame(false); }

function drawGame() {
  const w = M._pa_video_w(), h = M._pa_video_h();
  if (!w || !h) return;
  const c = $('game');
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; layout(); }
  game.gameCtx.putImageData(new ImageData(new Uint8ClampedArray(M.HEAPU8.buffer, M._pa_video_rgba(), w * h * 4), w, h), 0, 0);
}

function runFrame() {
  pollGamepads();
  const buttons = M._pa_clean_buttons(input.keys | input.touch | input.pad);
  const t0 = performance.now();
  const did = frame(true, buttons);
  game.emuMs += performance.now() - t0;
  audio.push();
  game.framesRun++;
  return (did & FRAME.VIDEO) !== 0;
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
  const sound = audio.running()
    ? `Sound ${audio.ctx.sampleRate} Hz, ${audio.queuedMs().toFixed(0)} ms queued, ${audio.underruns} gaps`
    : 'Sound off: tap the screen or press a key to turn it on';
  withString(sound, p => M._pa_status(game.emuMs / Math.max(1, game.framesRun), fps, p));
  game.statusFrames = 0; game.framesRun = 0; game.emuMs = 0; game.statusStart = now;
}

/* ---- saves: the session writes them (the battery save about a second after the game stops
 * changing it, the explored map on a change of map); on the way out, everything now ---- */

function sramBytes() { return M.HEAPU8.slice(M._pa_sram(), M._pa_sram() + M._pa_sram_size()); }

function notesText() {
  const cap = M._pa_notes_max_size();
  const buf = M._malloc(cap);
  const n = M._pa_notes_save(buf, cap);
  const text = new TextDecoder().decode(new Uint8Array(M.HEAPU8.buffer, buf, n));
  M._free(buf);
  return text;
}

function flushAll() {
  if (game.running) M._pa_flush();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { flushAll(); input.keys = 0; }
  else { game.last = 0; audio.resync(); }
});
window.addEventListener('pagehide', () => flushAll());

function cyclePicture() {
  settings.picture = PICTURES[(PICTURES.indexOf(settings.picture) + 1) % PICTURES.length];
  saveSettings();
  setText(TEXT.SCALE, settings.picture);
  layout();
  renderSettings();
}

function saveSettings() { store.set('settings', settings); }

/* ---- what the session asks for ---- */

function handleRequests(req) {
  if (!req) return;
  if (req & REQ.CYCLE_SCALE) cyclePicture();
  if (req & REQ.SETTINGS) { settings.style = M._pa_hud_style(); saveSettings(); }
  if (req & REQ.AUDIO_RESYNC) audio.resync();
  if (req & REQ.NOTICE) toast(M.UTF8ToString(M._pa_notice()));
  if (req & REQ.IMPORT_SAVE) $('file-import').click();
  if (req & REQ.NOTE_INPUT) openNoteEditor();
  if (req & REQ.QUIT) openFiles();
}

/* ---- the note keyboard ---- */

function openNoteEditor() {
  const buf = M._malloc(256), isNew = M._malloc(4);
  const wanted = M._pa_note_request(buf, 256, isNew);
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
  if (save && text) withString(text, p => M._pa_note_input(p)); // the session saves the notes
  else M._pa_note_input(0);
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

/* The session checks the file, keeps the current battery save as a backup, installs the
 * new one and restarts the game (psii_import_check / psii_import_apply). */
function importBatterySave(name, raw) {
  const msg = M._malloc(160);
  try {
    const ok = withBytes(raw, (p, n) => M._pa_import_check(p, n, msg, 160));
    const message = M.UTF8ToString(msg);
    if (!ok) { alert(`Can't use ${name}: ${message}`); return; }
    if (!confirm(`Use ${name}?\n\n${message}.\n\nYour current battery save is kept as a backup, and the game restarts: choose Continue.`)) return;
    if (!M._pa_import_apply(msg, 160)) alert(M.UTF8ToString(msg));
    handleRequests(M._pa_requests());
  } finally {
    M._free(msg);
  }
}

$('file-import').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const raw = await readFile(file);
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.map')) {
    if (withBytes(raw, (p, n) => M._pa_fog_import(p, n))) toast('Explored map added');
    else alert(`${file.name} is not an explored map for this ROM.`);
  } else if (lower.endsWith('.txt')) {
    if (confirm(`Replace your notes with the ones in ${file.name}?`)) {
      withBytes(raw, (p, n) => M._pa_notes_load(p, n));
      toast(`${M._pa_notes_count()} notes loaded`);
    }
  } else {
    importBatterySave(file.name, raw);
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
  $('files-sram').textContent = M.UTF8ToString(M._pa_sram_status());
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
    flushAll();
    const name = b.dataset.export;
    let data = name === 'notes.txt' ? notesText() : store.files.get(name);
    if (name === 'psii.srm' && M._pa_sram_size()) data = sramBytes();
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

function patchFirstStep(data) { return withBytes(data, (p, n) => M._pa_rom_patch_step(p, n)); }
function patchInfo(i) {
  return { file: M.UTF8ToString(M._pa_patch_info(i, 0)), what: M.UTF8ToString(M._pa_patch_info(i, 1)),
    who: M.UTF8ToString(M._pa_patch_info(i, 2)) };
}

/* What to say before building it, shared with the other versions (rom_patch_offer_text):
 * paragraphs, the list of patches, and a link to FlamePurge's readme. */
function patchOfferHtml(step) {
  const out = M._malloc(2048);
  const text = withString('PSII Web', app => withString('the new one is kept in this browser', w => {
    M._pa_patch_offer_text(step, app, w, out, 2048);
    return M.UTF8ToString(out);
  }));
  M._free(out);
  const readme = M.UTF8ToString(M._pa_patch_readme());
  return text.trim().split('\n\n').map(par => {
    const lines = par.split('\n');
    const items = lines.filter(l => l.startsWith('- ')).map(l => `<li>${esc(l.slice(2))}</li>`).join('');
    const prose = lines.filter(l => !l.startsWith('- ')).map(esc).join(' ')
      .replace(esc(readme), `<a href="patches/${readme}" target="_blank" rel="noopener">${esc(readme)}</a>`);
    return (prose ? `<p${items ? '' : ' class="hint"'}>${prose}</p>` : '') + (items ? `<ul>${items}</ul>` : '');
  }).join('\n');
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
    for (let i = step; i < M._pa_patch_steps(); i++) {
      const info = patchInfo(i);
      progress(`${info.what}, by ${info.who}...`);
      const res = await fetch(`patches/${info.file}`);
      if (!res.ok) throw new Error(`Could not download the patch ${info.file} (are you online?).`);
      const ips = new Uint8Array(await res.arrayBuffer());
      const ok = withBytes(ips, (p, n) => M._pa_patch_apply(i, rom, sizePtr, cap, p, n, msg, 256));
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
  startScreen(`<p><b>Found:</b> ${esc(id.name)} <span class="hint">(${esc(fileName)})</span></p>
    ${patchOfferHtml(step)}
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
  // the browser's texts for the HUD, then the session: it loads the battery save, the
  // explored map and the notes through the storage functions
  withString('PSII Web', p => M._pa_config_text(CONFIG.APP_NAME, p));
  withString(HELP.join('\n'), p => M._pa_config_text(CONFIG.HELP, p));
  withString('Game picture', p => M._pa_config_text(CONFIG.SCALE_LABEL, p));
  withString('Files and settings', p => M._pa_config_text(CONFIG.QUIT_LABEL, p));
  await store.preload();
  const rc = withBytes(rom.data, (rp, n) => withString(rom.fileName || 'rom.md', np => M._pa_open(rp, n, np)));
  if (rc !== 0) { askForRom(`The emulator could not start this ROM (error ${rc}).`); return; }
  M._pa_layout(hud.w, hud.h, hud.s);
  M._pa_hud_set_style(settings.style ? 1 : 0);
  setText(TEXT.SCALE, settings.picture);
  setText(TEXT.STATE, '');
  game.fps = M._pa_fps() || 60;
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
  M = await createPsii({ printErr: s => console.warn(s), locateFile: (f, dir) => `${dir}${f}?rev=${VERSION}` });
  connectStorage();
  window.psii = { M, game, store, input, pad, hud, get settings() { return settings; } }; // for debugging and tests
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
