// Speed benchmark: how long the things a user does take, and where the time goes. It drives the real
// app (headless, muted, its own throwaway profile) over the DevTools protocol, as the end-to-end
// suites do, and times each scenario inside the page (performance.now) and from outside.
//   node tools/bench.mjs [--out <dir>] [--runs <n>] [--only <scenario,...>] [--profile]
//                        [--build <file.xobuild>] [--map <name>] [--big-map <name>|none]
//                        [--data <dir>] [--size W,H] [--compare <dir with results.json>]
// Scenarios (--only takes their names):
//   startup  process start -> page loading -> parts list drawn -> window.__xoReady -> first quiet
//            moment (nothing asked of the host, no card picture being made); with a new profile (cold),
//            again on that profile (warm), and the page loaded again under a running host (reload)
//   part     12 parts opened in the 3D Viewer: the first time, again (cached), and the first time in a
//            new session on the same profile: until shown, loaded (textures in), settled (no camera
//            glide); requests and bytes
//   browse   30 steps down the parts with the arrow key (real key events): time per step
//   list     a search typed into the parts list of All, key by key; the list scrolled with the wheel
//            (card pictures being made, then cached)
//   builder  the build file opened; a part dragged across it with real mouse moves; Ctrl+Z / Ctrl+Y;
//            Symmetry; select all; augmented reality off / on; the camera turned for 3 s
//   map      the map opened cold and warm (the garage's shader warm-up before it); a 5 s flight
//   bigmap   the big map opened once and flown through
//   export   a cabin and the build exported as GLB through the app's own export commands
//   core     build\xotest.exe from the command line: exportall 20, map <map>, scan (no app)
//   idle     5 s untouched in the 3D Viewer, the builder and Maps: frames drawn, page time, CPU
//   (memory: the app's processes' working set, the JS heap and three's counts are noted at the end of
//   every scenario, and after each view of idle)
// Every phase also notes its requests to https://xo.data/* by route (count, time, bytes, slowest),
// the page's main-thread time, long tasks and what the app's processes used. --profile adds one more
// pass per scenario under the CPU profiler: profiles/<scenario>.cpuprofile (raw, opens in DevTools) and
// <scenario>.top.json (the 40 functions with the most self time and the 40 with the most total time,
// per phase too). Its timings are not mixed into the medians.
// Writes results.json (everything) and a table (BASELINE.md in a folder named baseline, else
// REPORT.md); --compare adds the change against another run's results.json.
// --data: every session runs on that profile (kept; never the real one), so everything is warm.
// Nothing is left behind: the app is closed and its throwaway profiles are removed, also on a failure.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch, sleep, removeDir, ROOT } from './cdp.mjs';

const argv = process.argv.slice(2);
const arg = (name, def = null) => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def; };
const DEFAULT_BUILD = path.join(os.homedir(), 'Videos', 'Red supercar.xobuild'); // (none there: the builder scenario needs --build)
const opt = {
  out: path.resolve(arg('--out', path.join(ROOT, 'build', 'perf', 'latest'))),
  only: arg('--only') ? arg('--only').split(',').map((s) => s.trim()).filter(Boolean) : null,
  runs: Math.max(1, +arg('--runs', 3) || 3),
  profile: argv.includes('--profile'),
  build: arg('--build', fs.existsSync(DEFAULT_BUILD) ? DEFAULT_BUILD : null),
  map: arg('--map', 'bridge'),
  bigMap: arg('--big-map', 'zombie_escape_3'),
  data: arg('--data') ? path.resolve(arg('--data')) : null,
  size: arg('--size', '1920,1080'),
  compare: arg('--compare') ? path.resolve(arg('--compare')) : null,
};
if (opt.data) {
  const real = path.join(process.env.LOCALAPPDATA || '', 'Grimcold').toLowerCase();
  if (opt.data.toLowerCase() === real || opt.data.toLowerCase().startsWith(real + path.sep)) { console.error('--data: not the real profile'); process.exit(2); }
  fs.mkdirSync(opt.data, { recursive: true });
}
const FIRST = opt.data ? 'given profile' : 'cold'; // (what a session's first start is called)
const PROFILES = path.join(opt.out, 'profiles');
const XOTEST = path.join(ROOT, 'build', 'xotest.exe');

// The parts of `part` (a light, a medium and two heavy cabins, a small animated gun and the biggest
// one, a wheel, an auger, the biggest and a small structure part, a decor, an engine).
const PARTS = [
  'models/constructor/cabins/buggy_start/buggy_start.mdl',
  'models/constructor/cabins/moby_935/moby_935.mdl',
  'models/constructor/cabins/pve_military/big_m_cabin1.mdl',
  'models/constructor/cabins/diesel_cab1/diesel_cab1.mdl',
  'models/weapons/machinegun_smg/machinegun_smg.mdl',
  'models/weapons/shredder_gun_01/shredder_gun_01.mdl',
  'models/constructor/chassis/wheels/wheel_r17.mdl',
  'models/constructor/chassis/tracks/shneck/shneck.mdl',
  'models/constructor/structure/newyear_trailer_const/newyear_trailer_upper.mdl',
  'models/constructor/structure/military_const/box_slope_4x1x8.mdl',
  'models/constructor/decor/nyear_fir/nyear_fir.mdl',
  'models/constructor/modules/engine_v8_legend/engine_v8_legend.mdl',
];
const VIEW_PART = 'models/constructor/cabins/moby_935/moby_935.mdl'; // (idle's part, export's cabin)

// ---- numbers ----------------------------------------------------------------------------------------
const sorted = (a) => [...a].sort((x, y) => x - y);
const median = (a) => { const s = sorted(a), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
const quant = (a, p) => { const s = sorted(a); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const sum = (a) => a.reduce((x, y) => x + y, 0);
const spreadOf = (a) => (a.length ? { median: median(a), p95: quant(a, 0.95), max: Math.max(...a), n: a.length } : { median: NaN, p95: NaN, max: NaN, n: 0 });
const round = (v, d = 2) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const fmt = (v) => (v == null || !Number.isFinite(v) ? '-' : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
const MB = 1048576;
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

// ---- the app's processes (one PowerShell kept open: a sample takes 0.2 s) ------------------------------
// The Grimcold.exe started here and the msedgewebview2.exe processes whose command line holds its data
// folder: CPU seconds used so far, working set and private bytes, by kind (host, browser, renderer, gpu,
// utility).
class Procs {
  constructor() {
    this.ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', '-'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.buf = '';
    this.waiters = [];
    this.ps.stdout.setEncoding('utf8');
    this.ps.stdout.on('data', (d) => {
      this.buf += d;
      for (let i; (i = this.buf.indexOf('<<xo-end>>')) >= 0;) { const c = this.buf.slice(0, i); this.buf = this.buf.slice(i + 10); this.waiters.shift()?.(c); }
    });
    this.ps.on('exit', () => { for (const w of this.waiters) w(''); this.waiters = []; this.gone = true; });
  }

  run(line) {
    if (this.gone) return Promise.resolve('');
    return new Promise((res) => { this.waiters.push(res); this.ps.stdin.write(line + "; '<<xo-end>>'\n"); });
  }

  async list(pid, leaf) {
    const out = await this.run(`Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe' OR Name='Grimcold.exe'" | Where-Object { $_.ProcessId -eq ${pid | 0} -or ($_.CommandLine -and $_.CommandLine.Contains('${leaf.replace(/'/g, "''")}')) } | ForEach-Object { '{0}|{1}|{2}|{3}|{4}|{5}|{6}' -f $_.ProcessId, $_.Name, ($_.KernelModeTime + $_.UserModeTime), $_.WorkingSetSize, $_.PrivatePageCount, $(if ($_.CommandLine -match '--type=([a-z-]+)') { $Matches[1] } else { 'main' }), $_.CreationDate.ToUniversalTime().Ticks }`);
    return out.split(/\r?\n/).map((l) => l.trim().split('|')).filter((p) => p.length === 7 && /^\d+$/.test(p[0])).map(([id, name, cpu, ws, priv, type, ticks]) => ({
      pid: +id, kind: name.toLowerCase() === 'grimcold.exe' ? 'host' : type === 'main' ? 'browser' : type === 'gpu-process' ? 'gpu' : type === 'crashpad-handler' ? 'crashpad' : type,
      cpu: +cpu / 1e7, ws: +ws, priv: +priv, start: Number((BigInt(ticks) - 621355968000000000n) / 10000n),
    }));
  }

  // { at, all: { cpu, ws, priv, n }, host: {...}, renderer: {...}, gpu: {...}, ... }
  async sample(pid, leaf) {
    const list = await this.list(pid, leaf), out = { at: Date.now(), all: { cpu: 0, ws: 0, priv: 0, n: 0 } };
    for (const p of list) {
      const k = (out[p.kind] ||= { cpu: 0, ws: 0, priv: 0, n: 0 });
      for (const o of [k, out.all]) { o.cpu += p.cpu; o.ws += p.ws; o.priv += p.priv; o.n++; }
      if (p.kind === 'host') out.hostStart = p.start;
    }
    return out;
  }

  async machine() {
    const out = (await this.run(`'{0}|{1}|{2}|{3}' -f (Get-CimInstance Win32_Processor).Name, ((Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + ' ' + $_.CurrentHorizontalResolution + 'x' + $_.CurrentVerticalResolution + ' @ ' + $_.CurrentRefreshRate + ' Hz' }) -join '; '), ((Get-CimInstance Win32_OperatingSystem).Caption + ' ' + (Get-CimInstance Win32_OperatingSystem).Version), [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)`)).trim().split('|');
    return { cpu: (out[0] || '').trim(), gpu: out[1] || '', os: out[2] || '', ramGB: +out[3] || 0, cores: os.cpus().length };
  }

  close() { try { this.ps.stdin.end(); } catch { /* gone */ } try { this.ps.kill(); } catch { /* gone */ } }
}
const procs = new Procs();
// How busy the whole machine is, % of all its threads: between two cpuTimes(), or over the next ms.
const cpuTimes = () => { let busy = 0, all = 0; for (const c of os.cpus()) { const t = c.times, b = t.user + t.sys + t.irq + t.nice; busy += b; all += b + t.idle; } return { busy, all }; };
const loadBetween = (a, b) => (b.all > a.all ? round(((b.busy - a.busy) / (b.all - a.all)) * 100, 1) : 0);
async function machineLoad(ms = 1000) { const a = cpuTimes(); await sleep(ms); return loadBetween(a, cpuTimes()); }
// Waits (not for ever) until other programs leave the machine alone: under limit % for 2 s. Resolves to the load then.
async function calmMachine(limit = 12, patience = 45000) {
  const t0 = Date.now();
  let load = await machineLoad(), calm = load < limit ? 1 : 0;
  while (calm < 2 && Date.now() - t0 < patience) { load = await machineLoad(); calm = load < limit ? calm + 1 : 0; }
  return load;
}
const KINDS = ['host', 'browser', 'renderer', 'gpu', 'utility'];
// CPU seconds between two samples, by kind (a process that came or went in between counts with what it has)
const cpuBetween = (a, b) => Object.fromEntries(['all', ...KINDS].map((k) => [k, round(Math.max(0, (b[k]?.cpu || 0) - (a[k]?.cpu || 0)), 3)]));

// ---- requests (DevTools Network events on a second connection to the page) ---------------------------
const routeOf = (url) => {
  if (url.startsWith('https://xo.data/')) { const p = url.slice(16), q = p.search(/[?#]/); return '/' + (q < 0 ? p : p.slice(0, q)); }
  if (url.startsWith('https://xo.app/')) return 'ui files';
  if (url.startsWith('data:') || url.startsWith('blob:')) return null;
  return 'other';
};
class Net {
  constructor() { this.byId = new Map(); this.all = []; this.pending = 0; this.lastActivity = Date.now(); }

  on(m) {
    const p = m.params;
    if (m.method === 'Network.requestWillBeSent') {
      const route = routeOf(p.request.url);
      if (!route) return;
      const stream = p.type === 'Media' || route === '/sound'; // (played as it comes: it may stay open)
      if (!this.byId.has(p.requestId) && !stream) this.pending++;
      const r = { url: p.request.url, route, t0: p.timestamp, t1: 0, ttfb: 0, bytes: 0, failed: '', cached: false, stream };
      this.byId.set(p.requestId, r);
      this.all.push(r);
    } else {
      const r = this.byId.get(p.requestId);
      if (!r) return;
      if (m.method === 'Network.responseReceived') { r.ttfb = p.timestamp - r.t0; r.status = p.response.status; }
      else if (m.method === 'Network.requestServedFromCache') r.cached = true;
      else if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') {
        r.t1 = p.timestamp;
        if (m.method === 'Network.loadingFinished') r.bytes = p.encodedDataLength || 0; else r.failed = p.errorText || 'failed';
        this.byId.delete(p.requestId);
        if (!r.stream) this.pending--;
      } else return;
    }
    this.lastActivity = Date.now();
  }

  mark() { return this.all.length; }
  since(mark) { return this.all.slice(mark); }

  // Nothing asked of the host for ms (resolves to the time of the last activity; null: it never calmed).
  async idle(ms = 400, timeout = 60000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (this.pending <= 0 && Date.now() - this.lastActivity >= ms) return this.lastActivity;
      await sleep(25);
    }
    return null;
  }
}
// Requests by route: [{ route, n, ms, ttfbMs, bytes, slowestMs, slowest, failed, open }], the most time first.
function requestTable(reqs) {
  const by = new Map();
  for (const r of reqs) {
    const o = by.get(r.route) || { route: r.route, n: 0, ms: 0, ttfbMs: 0, bytes: 0, slowestMs: 0, slowest: '', failed: 0, cached: 0, open: 0 };
    by.set(r.route, o);
    o.n++;
    if (!r.t1) { o.open++; continue; }
    const ms = (r.t1 - r.t0) * 1000;
    o.ms += ms; o.ttfbMs += r.ttfb * 1000; o.bytes += r.bytes;
    if (r.failed) o.failed++;
    if (r.cached) o.cached++;
    if (ms > o.slowestMs) { o.slowestMs = ms; o.slowest = decodeURIComponent(r.url.replace(/^https:\/\/xo\.(data|app)/, '')).slice(0, 160); }
  }
  return [...by.values()].sort((a, b) => b.ms - a.ms).map((o) => ({ ...o, ms: round(o.ms, 1), ttfbMs: round(o.ttfbMs, 1), slowestMs: round(o.slowestMs, 1) }));
}
const requestTotals = (table) => ({ n: sum(table.map((r) => r.n)), ms: round(sum(table.map((r) => r.ms)), 1), bytes: sum(table.map((r) => r.bytes)), failed: sum(table.map((r) => r.failed)) });
// The same address asked for more than once in a session: { extra (requests that were repeats), byRoute, most: [{ url, n }] }.
function repeatsOf(reqs) {
  const n = new Map(), byRoute = {};
  for (const r of reqs) if (r.route !== 'ui files') n.set(r.url, (n.get(r.url) || 0) + 1);
  let extra = 0;
  for (const [url, c] of n) if (c > 1) { extra += c - 1; const k = routeOf(url); byRoute[k] = (byRoute[k] || 0) + c - 1; }
  return { extra, byRoute, most: [...n].filter(([, c]) => c > 1).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([url, c]) => ({ url: decodeURIComponent(url.replace('https://xo.data', '')).slice(0, 160), n: c })) };
}

// ---- page side: these functions run in the app's page (sent as text; they see nothing of this file) --
// The start-up watch: when the parts list is first drawn and window.__xoReady turns true (looked at
// every few ms; "late": it already was when the watch began, so the time is an upper bound).
function pgStartWatch() {
  if (window.__benchStart) return window.__benchStart;
  const B = (window.__benchStart = { at: performance.now(), origin: performance.timeOrigin, state: document.readyState });
  try { performance.setResourceTimingBufferSize(4000); performance.addEventListener('resourcetimingbufferfull', () => { B.full = true; }); } catch { /* keeps its 250 */ }
  const tick = () => {
    const now = performance.now();
    if (B.list == null && document.querySelector('#list .row-item')) B.list = now;
    if (B.ready == null && window.__xoReady === true) B.ready = now;
    if (B.ready == null || B.list == null) setTimeout(tick, 0);
  };
  tick();
  B.late = B.ready != null;
  return B;
}
// What the page itself knows of its start: the navigation's timing and every resource it asked for.
function pgStartFacts() {
  const nav = performance.getEntriesByType('navigation')[0], x = window.__xo;
  return {
    watch: window.__benchStart, dcl: nav ? nav.domContentLoadedEventEnd : null, interactive: nav ? nav.domInteractive : null, htmlEnd: nav ? nav.responseEnd : null,
    resources: performance.getEntriesByType('resource').map((e) => [e.name, e.startTime, e.duration]),
    cards: document.querySelectorAll('#list .card').length, pics: x ? x.cardPics().size : 0, warm: x ? x.warmup().left : 0, rows: x ? x.state.rows.length : 0,
    files: x ? x.state.files.length : 0, version: x ? x.state.gameVer : '', size: [innerWidth, innerHeight], dpr: devicePixelRatio,
  };
}
// The probe: long tasks, frames (time in the page's animation callbacks, in Viewer.render, on the GPU;
// draw calls and triangles), input handlers' time, the times of some of the builder's calls, when a
// part goes on screen, list redraws, card pictures, shader builds waited for.
function pgProbe() {
  if (window.__bench) return true;
  const x = window.__xo, v = x.viewer, R = v.renderer, gl = R.getContext();
  const B = (window.__bench = { long: [], loaf: [], frames: null, ev: {}, last: {}, calls: {}, info: [], listAt: 0, listN: 0, pics: [], shader: { wait: 0, n: 0, linked: 0 } });
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) B.long.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true }); } catch { /* not in this WebView2 */ }
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) B.loaf.push([e.startTime, e.duration, e.blockingDuration, e.scripts.map((s) => [s.duration, s.sourceFunctionName || '', s.sourceURL || '', s.invoker || '', s.forcedStyleAndLayoutDuration || 0])]);
    }).observe({ type: 'long-animation-frame', buffered: true });
  } catch { /* not in this WebView2 */ }
  // frames: the app's loop asks for its next frame by the global's name, so it comes through here
  const raf0 = window.requestAnimationFrame.bind(window);
  B.raf0 = raf0;
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const queries = [];
  const pollGpu = () => {
    if (!queries.length) return;
    const bad = gl.getParameter(ext.GPU_DISJOINT_EXT);
    while (queries.length && gl.getQueryParameter(queries[0].q, gl.QUERY_RESULT_AVAILABLE)) {
      const { q, rec } = queries.shift();
      if (!bad) rec.gpu = (rec.gpu < 0 ? 0 : rec.gpu) + gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
      gl.deleteQuery(q);
    }
  };
  let cur = null, open = false;
  window.requestAnimationFrame = (cb) => raf0((t) => {
    const s = performance.now();
    if (!cur || cur.t !== t) {
      cur = { t, js: 0, render: 0, gpu: -1, calls: 0, tris: 0, drew: 0 };
      if (B.frames && !B.frames.closed) B.frames.list.push(cur);
      pollGpu();
    }
    try { return cb(t); } finally { cur.js += performance.now() - s; }
  });
  const render0 = v.render;
  v.render = function (...a) {
    const F = B.frames;
    if (!F || F.closed) return render0.apply(this, a);
    const rec = cur;
    let q = null;
    if (ext && F.gpu && !open && rec) { q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); open = true; }
    R.info.reset();
    const s = performance.now();
    try { return render0.apply(this, a); } finally {
      const d = performance.now() - s;
      if (q) { gl.endQuery(ext.TIME_ELAPSED_EXT); open = false; queries.push({ q, rec }); }
      if (rec) { rec.render += d; rec.calls += R.info.render.calls; rec.tris += R.info.render.triangles; rec.drew++; }
    }
  };
  B.framesStart = (gpu = true) => { R.info.autoReset = false; B.frames = { list: [], gpu, v0: v.frames || 0, t0: performance.now(), closed: false }; };
  B.framesStop = async () => {
    const F = B.frames, ms = performance.now() - F.t0, drawn = (v.frames || 0) - F.v0;
    F.closed = true;
    for (let k = 0; k < 12 && queries.length; k++) { await B.rafs(1); pollGpu(); }
    R.info.autoReset = true;
    B.frames = null;
    return { ms, drawn, gpuTimer: !!ext, list: F.list.map((f, i) => [i ? f.t - F.list[i - 1].t : 0, f.js, f.render, f.gpu, f.calls, f.tris, f.drew]) };
  };
  // input: how long the page's handlers of one event take, from the window's capture phase (first) to
  // its bubble phase (last)
  for (const type of ['pointermove', 'pointerdown', 'pointerup', 'keydown', 'wheel', 'input']) {
    let s = 0;
    window.addEventListener(type, () => { s = performance.now(); B.last[type] = s; }, { capture: true, passive: true });
    window.addEventListener(type, () => { B.ev[type]?.push(performance.now() - s); }, { passive: true });
  }
  // calls: [start, ms (a promise: until it settles), failed]
  B.wrap = (obj, name, label) => {
    const f = obj[name], list = (B.calls[label] = []);
    obj[name] = function (...a) {
      const s = performance.now();
      let r;
      try { r = f.apply(this, a); } catch (e) { list.push([s, performance.now() - s, 1]); throw e; }
      if (r && typeof r.then === 'function') r.then(() => list.push([s, performance.now() - s, 0]), () => list.push([s, performance.now() - s, 1]));
      else list.push([s, performance.now() - s, 0]);
      return r;
    };
  };
  for (const n of ['undo', 'redo', 'setSymmetry', 'selectAll', 'setWelds', 'setArcs', 'updatePlacement', 'commitPlacing', 'startPlacing', 'showSelection', 'showWelds', 'refreshWorld']) B.wrap(x.build, n, 'build.' + n);
  // a part going on screen: state.info is set as it does
  { let val = x.state.info; Object.defineProperty(x.state, 'info', { configurable: true, enumerable: true, get: () => val, set: (nv) => { val = nv; B.info.push([performance.now(), nv ? nv.path : '']); } }); }
  new MutationObserver(() => { B.listAt = performance.now(); B.listN++; }).observe(document.getElementById('list'), { childList: true });
  { const m = x.cardPics(), set0 = m.set; m.set = function (k, val) { B.pics.push(performance.now()); return set0.call(this, k, val); }; }
  { // a program's first question after linking waits until the GPU process has built it (as tools/e2e_warmup.mjs counts it)
    const seen = new WeakSet(), log0 = gl.getProgramInfoLog.bind(gl), link0 = gl.linkProgram.bind(gl);
    gl.getProgramInfoLog = (p) => { if (seen.has(p)) return log0(p); seen.add(p); const t0 = performance.now(), r = log0(p); B.shader.wait += performance.now() - t0; B.shader.n++; return r; };
    gl.linkProgram = (p) => { B.shader.linked++; return link0(p); };
  }
  B.rafs = (n = 2) => new Promise((res) => { const f = () => (--n <= 0 ? res(performance.now()) : raf0(f)); raf0(f); });
  B.until = async (fn, ms = 30000) => { const t0 = performance.now(); while (!fn()) { if (performance.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 1)); } return performance.now(); };
  return true;
}
function pgRefresh() { // the display's frame interval (ms), as the page gets its frames
  return new Promise((res) => { const B = window.__bench, ts = []; const f = (t) => { ts.push(t); if (ts.length < 41) B.raf0(f); else { const d = ts.slice(1).map((v, i) => v - ts[i]).sort((a, b) => a - b); res(d[d.length >> 1]); } }; B.raf0(f); });
}
function pgFacts() { // three's counts, the viewer's caches, the page's heap
  const x = window.__xo, v = x.viewer, i = v.renderer.info, B = window.__bench;
  return { geometries: i.memory.geometries, textures: i.memory.textures, programs: i.programs.length, ...v.stats(), heap: performance.memory ? performance.memory.usedJSHeapSize : 0, shader: B ? { ...B.shader } : null, frames: v.frames || 0, now: performance.now() };
}
function pgSlices() { const B = window.__bench; return { long: B.long, loaf: B.loaf }; }
function pgHave(paths) { const have = new Set(window.__xo.state.files.map((f) => f.name)); return paths.filter((p) => have.has(p)); }
function pgOpenPart(path) {
  const B = window.__bench, x = window.__xo;
  return (async () => {
    const n0 = B.info.length, p0 = x.viewer.renderer.info.programs.length, w0 = B.shader.wait, t0 = performance.now();
    const ok = await x.openModel(path, { assembled: true });
    const loaded = performance.now();
    await B.until(() => !x.state.loading && !x.viewer.tween, 30000).catch(() => {});
    const settled = performance.now(), hit = B.info.slice(n0).find((e) => e[1] === path);
    await B.rafs(2);
    return { ok, t0, shown: (hit ? hit[0] : loaded) - t0, loaded: loaded - t0, settled: settled - t0, programs: x.viewer.renderer.info.programs.length - p0, shaderWait: B.shader.wait - w0, tris: x.state.stats ? x.state.stats.tris : 0, anim: !!(x.state.animator && x.state.animator.animated) };
  })();
}
function pgBrowsePrep(cat) { // the category's list from its top, nothing with the focus
  const x = window.__xo, B = window.__bench;
  document.querySelector(`.cats button[data-cat="${cat}"]`).click();
  if (x.state.cat !== cat) document.querySelector(`.cats button[data-cat="${cat}"]`).click();
  document.getElementById('listWrap').scrollTop = 0;
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  return { sel: x.state.selected, n: B.info.length, rows: x.state.rows.length, view: x.state.view };
}
function pgStepDone(sel0, n0) {
  const B = window.__bench, x = window.__xo;
  return (async () => {
    const k = B.last.keydown;
    try { await B.until(() => x.state.selected !== sel0 && B.info.length > n0 && !x.state.loading, 20000); } catch { return { failed: true, path: x.state.selected, n: B.info.length }; }
    const shown = B.info[B.info.length - 1][0];
    await B.until(() => !x.viewer.tween && !x.state.loading, 10000).catch(() => {});
    const settled = performance.now();
    await B.rafs(2);
    return { path: x.state.selected, n: B.info.length, shown: shown - k, settled: settled - k };
  })();
}
function pgListPrep() {
  const x = window.__xo, box = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; };
  document.querySelector('.cats button[data-cat="All"]').click();
  document.getElementById('listWrap').scrollTop = 0;
  return { search: box('search'), wrap: box('listWrap'), rows: x.state.rows.length, cards: document.querySelectorAll('#list .card').length, models: x.state.catCounts.All, n: window.__bench.listN };
}
function pgKeyDone(n0) {
  const B = window.__bench, x = window.__xo;
  return (async () => {
    const t = B.last.input;
    await B.until(() => B.listN > n0, 5000);
    const redraw = B.listAt - t, f = await B.rafs(2);
    return { redraw, frame: f - t, rows: x.state.rows.length, cards: document.querySelectorAll('#list .card').length, value: document.getElementById('search').value, n: B.listN, pics: B.pics.length };
  })();
}
function pgListState() { const B = window.__bench, w = document.getElementById('listWrap'); return { n: B.listN, pics: B.pics.length, lastPic: B.pics.length ? B.pics[B.pics.length - 1] : 0, top: w.scrollTop, now: performance.now(), blank: document.querySelectorAll('#list .card .pic.ph').length, cards: document.querySelectorAll('#list .card').length }; }
function pgFramesStart(gpu) { window.__bench.framesStart(gpu); return performance.now(); }
function pgFramesStop() { return window.__bench.framesStop(); }
function pgEvents(type, on) { const B = window.__bench; if (on) { B.ev[type] = []; return 0; } const a = B.ev[type] || []; delete B.ev[type]; return a; }
function pgLoadBuild(data) {
  const B = window.__bench, x = window.__xo;
  return (async () => {
    const t0 = performance.now(), failed = await x.loadBuildFile(data, 'bench');
    const resolved = performance.now();
    await B.until(() => !x.build.busy && !x.build.committing && document.getElementById('busy').hidden && !x.viewer.tween && !x.state.loadingBuild, 60000).catch(() => {});
    const calm = performance.now();
    await B.rafs(2);
    return { t0, resolved: resolved - t0, calm: calm - t0, parts: x.build.instances.length, failed: failed ? failed.length : -1, tris: x.build.stats().tris };
  })();
}
function pgRestoreBuild() { // the builder opened: the last build comes back (the same load, from the autosave)
  const B = window.__bench, x = window.__xo;
  return (async () => {
    const t0 = performance.now();
    x.setView('build');
    await B.until(() => x.state.buildRestored && !x.state.restoring && !x.state.loadingBuild, 120000);
    const resolved = performance.now();
    await B.until(() => !x.build.busy && !x.build.committing && document.getElementById('busy').hidden && !x.viewer.tween, 60000).catch(() => {});
    const calm = performance.now();
    await B.rafs(2);
    return { t0, resolved: resolved - t0, calm: calm - t0, parts: x.build.instances.length, failed: 0, tris: x.build.stats().tris };
  })();
}
// A spot of the view with no part and no panel under it, to turn the camera from: { x, y, dir }.
function pgEmptySpot() {
  const x = window.__xo, c = x.viewer.canvas, r = c.getBoundingClientRect();
  for (const [fx, fy] of [[0.08, 0.55], [0.92, 0.55], [0.08, 0.8], [0.92, 0.8], [0.5, 0.92], [0.15, 0.35], [0.85, 0.35]]) {
    const px = Math.round(r.left + r.width * fx), py = Math.round(r.top + r.height * fy);
    if (document.elementFromPoint(px, py) === c && !x.build.instanceAt({ clientX: px, clientY: py })) return { x: px, y: py, dir: fx < 0.5 ? 1 : -1, room: Math.round(r.width * 0.8) };
  }
  return null;
}
// The drag: a part to take (a point of the view that hits it), a point on the far side of the vehicle,
// and a spot on the ground beside it to drop it on.
function pgDragPlan(prefer) {
  const x = window.__xo, b = x.build, v = x.viewer, c = v.canvas, r = c.getBoundingClientRect();
  const hitOf = (i) => {
    const bx = i.box;
    for (const fy of [0.5, 0.7, 0.3]) for (const fx of [0.5, 0.3, 0.7]) for (const fz of [0.5, 0.3, 0.7]) {
      const p = v.project(bx.min.x + (bx.max.x - bx.min.x) * fx, bx.min.y + (bx.max.y - bx.min.y) * fy, bx.min.z + (bx.max.z - bx.min.z) * fz);
      if (p.inFront && document.elementFromPoint(p.x, p.y) === c && b.instanceAt({ clientX: p.x, clientY: p.y })?.id === i.id) return { x: Math.round(p.x), y: Math.round(p.y) };
    }
    return null;
  };
  const order = [...b.instances].sort((i, j) => (prefer.findIndex((s) => i.path.endsWith(s)) + 1 || 99) - (prefer.findIndex((s) => j.path.endsWith(s)) + 1 || 99));
  let inst = null, from = null;
  for (const i of order) { from = hitOf(i); if (from) { inst = i; break; } }
  if (!inst) return null;
  const B = b.box(), pts = [];
  for (const X of [B.min.x, B.max.x]) for (const Y of [B.min.y, B.max.y]) for (const Z of [B.min.z, B.max.z]) pts.push(v.project(X, Y, Z));
  const x0 = Math.min(...pts.map((p) => p.x)), x1 = Math.max(...pts.map((p) => p.x)), y0 = Math.min(...pts.map((p) => p.y)), y1 = Math.max(...pts.map((p) => p.y));
  const far = { x: Math.round(from.x < (x0 + x1) / 2 ? x1 - 40 : x0 + 40), y: Math.round((y0 + y1) / 2) };
  const top = document.getElementById('buildTools').getBoundingClientRect().bottom, cx = (B.min.x + B.max.x) / 2, cz = (B.min.z + B.max.z) / 2;
  let to = null;
  for (const [gx, gz] of [[B.max.x + 2, cz], [B.min.x - 2, cz], [cx, B.max.z + 2], [cx, B.min.z - 2], [B.max.x + 1.5, B.max.z + 1.5], [B.max.x + 1.2, cz], [B.min.x - 1.2, cz]]) {
    const p = v.project(gx, 0, gz);
    if (p.inFront && p.x > r.left + 30 && p.x < r.right - 30 && p.y > top + 30 && p.y < r.bottom - 70 && document.elementFromPoint(p.x, p.y) === c && !b.instanceAt({ clientX: p.x, clientY: p.y })) { to = { x: Math.round(p.x), y: Math.round(p.y) }; break; }
  }
  return { id: inst.id, path: inst.path, from, far, to, pos: inst.group.position.toArray(), history: b.history.length };
}
function pgPicked() { // the part pressed on is on the cursor
  const B = window.__bench, b = window.__xo.build;
  return (async () => { try { await B.until(() => !!b.placing && !b.busy, 20000); } catch { return { failed: true }; } return { ms: performance.now() - B.last.pointerdown, now: performance.now() }; })();
}
function pgDropped(id) {
  const B = window.__bench, b = window.__xo.build;
  return (async () => {
    await B.until(() => !b.placing && !b.busy && !b.committing, 20000).catch(() => {});
    const done = performance.now();
    await B.rafs(2);
    const i = b.get(id);
    return { ms: done - B.last.pointerup, pos: i ? i.group.position.toArray() : null, history: b.history.length, moves: (B.calls['build.updatePlacement'] || []).length };
  })();
}
function pgCallCounts(names) { const B = window.__bench; return names.map((n) => (B.calls[n] || []).length); }
function pgCallsSince(name, n0) { return (window.__bench.calls[name] || []).slice(n0).map((c) => c[1]); }
// The calls a key press set off are over (names: which; n0: how many there were): their time, and how
// long after the key the view had been drawn twice.
function pgCallDone(names, n0) {
  const B = window.__bench, x = window.__xo;
  return (async () => {
    const k = B.last.keydown;
    try { await B.until(() => names.every((n, i) => (B.calls[n] || []).length > n0[i]), 15000); } catch { return { failed: true }; }
    let op = 0, end = 0;
    names.forEach((n, i) => { for (const c of B.calls[n].slice(n0[i])) { op += c[1]; end = Math.max(end, c[0] + c[1]); } });
    await B.until(() => !x.build.restoring && !x.build.busy, 15000).catch(() => {});
    const f = await B.rafs(2);
    return { op, done: end - k, frame: f - k, history: x.build.history.length, future: x.build.future.length, sel: x.build.sel.length, sym: x.build.symmetry, ar: x.state.ar };
  })();
}
function pgBuildState() { const x = window.__xo, b = x.build; return { parts: b.instances.length, sel: b.sel.length, sym: b.symmetry, ar: x.state.ar, welds: b.welds, history: b.history.length, view: x.state.view, restoring: !!x.state.restoring, loading: x.state.loadingBuild || 0 }; }
function pgOpenMap(name) {
  const B = window.__bench, x = window.__xo;
  return (async () => {
    B.map = { t0: performance.now(), v0: x.viewer.frames || 0, shader: { ...B.shader }, programs: x.viewer.renderer.info.programs.length };
    const scene = await x.openMap(name);
    return { ok: !!scene, layout: performance.now() - B.map.t0, t0: B.map.t0 };
  })();
}
function pgMapIn() { const m = window.__xo.maps, l = m && m.loading; return !!l && l.finished !== undefined && !l.decals && !l.terrain && !l.ground && l.models > 0 && l.done >= l.models; }
function pgMapFacts() {
  const B = window.__bench, x = window.__xo, m = x.maps, l = m.loading, s = m.stats(), i = x.viewer.renderer.info;
  return {
    finished: l.finished - B.map.t0, models: l.models, done: l.done, failed: l.failed, errors: l.errors.slice(0, 4), placed: s.placed, decals: s.decals, grass: s.grass ? s.grass.placed : 0,
    frames: (x.viewer.frames || 0) - B.map.v0, shaderWait: B.shader.wait - B.map.shader.wait, shadersAsked: B.shader.n - B.map.shader.n, linked: B.shader.linked - B.map.shader.linked,
    programs: i.programs.length, newPrograms: i.programs.length - B.map.programs, drawn: m.drawn, viewDistance: m.viewDistance, size: m.size, now: performance.now(),
  };
}
function pgViewPoint() { // the middle of the view, where the canvas is on top
  const c = window.__xo.viewer.canvas, r = c.getBoundingClientRect();
  for (const [fx, fy] of [[0.5, 0.5], [0.45, 0.6], [0.55, 0.4], [0.4, 0.5]]) { const px = Math.round(r.left + r.width * fx), py = Math.round(r.top + r.height * fy); if (document.elementFromPoint(px, py) === c) return { x: px, y: py, w: Math.round(r.width), h: Math.round(r.height) }; }
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
}
function pgExportPart(outPath) {
  const x = window.__xo;
  return (async () => { const t0 = performance.now(); const r = await x.call('export', { ...x.exportArgs(), format: 'glb', outPath }); return { ms: performance.now() - t0, path: r.path, files: r.files, warnings: r.warnings.length }; })();
}
function pgExportBuild(outPath) { // what the builder's Export button sends, with the panel's options as they stand
  const x = window.__xo, b = x.build, $ = (id) => document.getElementById(id);
  return (async () => {
    const t0 = performance.now();
    const r = await x.call('exportBuild', {
      parts: b.exportItems({ onlySelected: $('bExpSel').checked }).map((p) => ({ ...p, name: (x.partName(p.path) || p.name) + (p.st && x.garage.stats.hasSteering(p.path) ? ' ST' : '') })),
      name: b.name, format: 'glb', lod: +$('bLod').value, textures: $('bExpTextures').checked, maxTex: +$('bMaxTex').value || 0,
      dds: $('bExpDds').checked, extraMaps: $('bExpExtra').checked, ao: $('bExpAo').checked, split: $('bExpSplit').checked, heat: 0, ...x.editsForExport(),
      stickers: b.exportStickers({ onlySelected: $('bExpSel').checked }), outPath,
    });
    return { ms: performance.now() - t0, path: r.path, files: r.files, warnings: r.warnings.length, parts: b.instances.length };
  })();
}

// ---- a session: the app started, a second connection for its events, the probe -------------------------
const live = new Set(), tempDirs = new Set();
let refreshMs = null; // the display's frame interval, as the page gets its frames
function newProfile() {
  if (opt.data) return opt.data;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xo-bench-'));
  tempDirs.add(dir);
  return dir;
}
async function dropProfile(dir) {
  if (!tempDirs.has(dir)) return;
  if (await removeDir(dir)) tempDirs.delete(dir);
}
const inPage = (S, fn, ...a) => S.js(`(${fn})(${a.map((v) => JSON.stringify(v)).join(', ')})`);

async function openApp(dir, { probe = true } = {}) {
  const spawned = Date.now();
  const app = await launch({ dataDir: dir, size: opt.size, prefix: 'xo-bench-' });
  const S = { app, dir, js: app.js, send: app.send, mouse: app.mouse, spawned, exposed: Date.now(), net: new Net(), spans: [], leaf: path.basename(dir), closed: false };
  live.add(S);
  S.close = async () => {
    if (S.closed) return;
    S.closed = true;
    try { S.ws?.close(); } catch { /* gone */ }
    await app.close();
    live.delete(S);
  };
  try {
    S.watch = await inPage(S, pgStartWatch); // (first of all: the page is still starting)
    // a second connection to the page for its events (cdp.mjs keeps its own to itself)
    const port = +app.proc.spawnargs[app.proc.spawnargs.indexOf('--debug-port') + 1];
    // (a page still starting can be listed as about:blank again for a moment)
    let target;
    for (let i = 0; i < 100 && !target; i++) {
      if (i) await sleep(100);
      target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page' && t.url.startsWith('https://xo.app/'));
    }
    if (!target) throw new Error('the page is not in the DevTools list');
    const ws = (S.ws = new WebSocket(target.webSocketDebuggerUrl));
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let seq = 0;
    const pending = new Map();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id) { const p = pending.get(m.id); pending.delete(m.id); if (p) (m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result)); }
      else if (m.method && m.method.startsWith('Network.')) S.net.on(m);
    };
    ws.onclose = () => { for (const p of pending.values()) p.reject(new Error('the app\'s page closed')); pending.clear(); };
    S.ev = (method, params = {}) => new Promise((resolve, reject) => { if (ws.readyState !== WebSocket.OPEN) { reject(new Error('the app\'s page closed')); return; } const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
    await S.ev('Network.enable', { maxTotalBufferSize: 4096, maxResourceBufferSize: 4096 }); // (no bodies kept: a map's are hundreds of MB)
    await S.ev('Performance.enable');
    // the page's main thread so far: seconds in tasks, in script, in layout, in style; the JS heap
    S.metrics = async () => Object.fromEntries((await S.ev('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    S.procs = () => procs.sample(app.proc.pid, S.leaf);
    // Calm: nothing asked of the host and no card picture made for ms. Resolves to when the last of it was (Date.now()).
    S.quiet = async (ms = 500, timeout = 90000) => {
      const t0 = Date.now();
      let pics = -1, picsAt = Date.now();
      while (Date.now() - t0 < timeout) {
        const n = await S.js('window.__xo ? window.__xo.cardPics().size : -2').catch(() => -3);
        if (n !== pics) { pics = n; picsAt = Date.now(); }
        const last = Math.max(S.net.lastActivity, picsAt);
        if (S.net.pending <= 0 && Date.now() - last >= ms) return last;
        await sleep(40);
      }
      return null;
    };
    // A stretch of the session with a name: its time on the page's clock, the main thread's work in it, its requests.
    S.span = async (name, fn) => {
      const mark = S.net.mark(), m0 = await S.metrics(), t0 = await S.js('performance.now()');
      const out = (await fn()) || {};
      const t1 = await S.js('performance.now()'), m1 = await S.metrics();
      const sp = { name, t0, t1, ms: round(t1 - t0, 1), main: mainBetween(m0, m1), requests: requestTable(S.net.since(mark)), ...out };
      S.spans.push(sp);
      return sp;
    };
    S.ready = async () => {
      await app.waitFor('window.__xoReady === true', 120000);
      if (probe) { await inPage(S, pgProbe); S.refresh = await inPage(S, pgRefresh); refreshMs ??= round(S.refresh, 3); }
    };
    // The end of a scenario: memory, the spans' long tasks, what was asked for twice, the page's errors.
    S.finish = async () => {
      const out = { errors: app.errors.slice(0, 8), repeats: repeatsOf(S.net.all), failedRequests: S.net.all.filter((r) => r.failed && !/ERR_ABORTED/.test(r.failed)).slice(0, 8).map((r) => `${r.failed} ${r.url.slice(0, 120)}`) };
      try {
        const sl = await inPage(S, pgSlices);
        for (const sp of S.spans) {
          const lt = sl.long.filter((l) => l[0] >= sp.t0 - 1 && l[0] < sp.t1);
          sp.long = { n: lt.length, ms: round(sum(lt.map((l) => l[1])), 1), max: round(Math.max(0, ...lt.map((l) => l[1])), 1) };
          const scripts = new Map();
          for (const f of sl.loaf) if (f[0] >= sp.t0 - 1 && f[0] < sp.t1) for (const s of f[3]) { const k = `${String(s[1] || s[3] || '(script)').replace(/data:[^"\]]*/, 'data:...').slice(0, 70)} @ ${s[2].replace('https://xo.app/', '').slice(0, 60) || '(page)'}`; scripts.set(k, (scripts.get(k) || 0) + s[0]); }
          sp.longScripts = [...scripts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, ms]) => ({ script: k, ms: round(ms, 1) }));
        }
        out.memory = await memoryOf(S);
      } catch (e) { out.errors.push('finish: ' + e.message); }
      return out;
    };
    return S;
  } catch (e) {
    await S.close();
    throw e;
  }
}
const mainBetween = (a, b) => ({ task: round((b.TaskDuration - a.TaskDuration) * 1000, 1), script: round((b.ScriptDuration - a.ScriptDuration) * 1000, 1), layout: round((b.LayoutDuration - a.LayoutDuration) * 1000, 1), style: round((b.RecalcStyleDuration - a.RecalcStyleDuration) * 1000, 1) });
async function memoryOf(S) {
  const before = (await S.metrics()).JSHeapUsedSize;
  await S.send('HeapProfiler.collectGarbage').catch(() => {});
  const m = await S.metrics(), p = await S.procs(), f = await inPage(S, pgFacts);
  return {
    workingSetMB: round(p.all.ws / MB, 0), privateMB: round(p.all.priv / MB, 0), processes: p.all.n,
    byKindMB: Object.fromEntries(KINDS.filter((k) => p[k]).map((k) => [k, round(p[k].ws / MB, 0)])),
    heapMB: round(m.JSHeapUsedSize / MB, 1), heapBeforeGcMB: round(before / MB, 1),
    three: { geometries: f.geometries, textures: f.textures, programs: f.programs }, viewer: { textures: f.textures, textureMB: f.textureMB, geometries: f.geometries, materials: f.materials },
  };
}
const memoryRows = (m, at = '') => (m ? [
  row(`memory${at}: working set, all the app's processes`, m.workingSetMB, 'MB', `${m.processes} processes: ${Object.entries(m.byKindMB).map(([k, v]) => `${k} ${v}`).join(', ')}`),
  row(`memory${at}: renderer process (the page)`, m.byKindMB.renderer ?? NaN, 'MB'),
  row(`memory${at}: GPU process`, m.byKindMB.gpu ?? NaN, 'MB'),
  row(`memory${at}: JS heap after a collection`, m.heapMB, 'MB'),
  row(`memory${at}: three.js geometries`, m.three.geometries, ''),
  row(`memory${at}: three.js textures`, m.three.textures, '', `the viewer's cache: ${m.viewer.textureMB} MB`),
  row(`memory${at}: three.js shader programs`, m.three.programs, ''),
] : []);
const row = (metric, value, unit = 'ms', note = '') => ({ metric, value: typeof value === 'number' ? value : NaN, unit, note });

// frames: [[interval, js, render, gpu, calls, triangles, drew]] -> what to say of them
function frameStats(raw, refresh) {
  const f = raw.list, drew = f.filter((x) => x[6]), s = raw.ms / 1000, gpu = drew.filter((x) => x[3] >= 0).map((x) => x[3]);
  const gaps = f.slice(1).map((x) => x[0]);
  return {
    seconds: round(s, 2), callbacks: f.length, drawn: drew.length, fps: round(drew.length / s, 1), jsPerSecond: round(sum(f.map((x) => x[1])) / s, 1),
    js: spreadOf(f.map((x) => x[1])), jsDrawn: spreadOf(drew.map((x) => x[1])), render: spreadOf(drew.map((x) => x[2])), gpu: spreadOf(gpu), gap: spreadOf(gaps),
    late: refresh ? gaps.filter((g) => g > refresh * 1.5).length : 0, calls: spreadOf(drew.map((x) => x[4])), tris: spreadOf(drew.map((x) => x[5])), gpuTimer: raw.gpuTimer,
  };
}
const frameRows = (what, fs_, { draws = true } = {}) => [
  row(`${what}: frames drawn a second`, fs_.fps, 'fps', `${fs_.drawn} in ${fs_.seconds} s; ${fs_.late} came late (over 1.5 display frames)`),
  row(`${what}: page time a frame (median)`, fs_.jsDrawn.median, 'ms', 'all of the page\'s animation callbacks of a frame that drew'),
  row(`${what}: page time a frame (95th percentile)`, fs_.jsDrawn.p95, 'ms'),
  row(`${what}: page time a frame (longest)`, fs_.jsDrawn.max, 'ms'),
  row(`${what}: of it in Viewer.render (median)`, fs_.render.median, 'ms'),
  row(`${what}: GPU time a frame (median)`, fs_.gpu.median, 'ms', fs_.gpuTimer ? `timer query around Viewer.render, ${fs_.gpu.n} frames; longest ${fmt(fs_.gpu.max)}` : 'no timer query in this WebView2'),
  ...(draws ? [row(`${what}: draw calls a frame (median)`, fs_.calls.median, '', `all passes of a frame; most ${fs_.calls.max}`), row(`${what}: triangles a frame (median)`, fs_.tris.median, '', `all passes of a frame (shadows, reflections); most ${fs_.tris.max}`)] : []),
];

// ---- CPU profiles --------------------------------------------------------------------------------------
async function profileStart(S) {
  await S.send('Profiler.enable');
  await S.send('Profiler.setSamplingInterval', { interval: 500 });
  const a = await S.js('performance.now()');
  await S.send('Profiler.start');
  S.profT0 = (a + (await S.js('performance.now()'))) / 2; // (the page's clock as the profile starts, within a ms)
}
async function profileStop(S, name) {
  const { profile } = await S.send('Profiler.stop');
  fs.mkdirSync(PROFILES, { recursive: true });
  fs.writeFileSync(path.join(PROFILES, `${name}.cpuprofile`), JSON.stringify(profile));
  const top = reduceProfile(profile, S.spans.map((s) => ({ name: s.name, t0: s.t0, t1: s.t1 })), S.profT0);
  fs.writeFileSync(path.join(PROFILES, `${name}.top.json`), JSON.stringify({ profile: `${name}.cpuprofile`, samplingMicroseconds: 500, ...top }, null, 1));
  return top;
}
// The functions with the most self time and with the most total time (a function counted once per
// sample, however often it is on the stack); share: of the time the thread was not idle. Per phase too.
function reduceProfile(profile, phases, t0Page) {
  const nodes = new Map(profile.nodes.map((n) => [n.id, n])), parent = new Map();
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const keyOf = (n) => `${n.callFrame.functionName || '(anonymous)'}|${n.callFrame.url}|${n.callFrame.lineNumber + 1}`;
  const N = profile.samples.length, at = new Float64Array(N);
  let t = profile.startTime;
  for (let i = 0; i < N; i++) { t += profile.timeDeltas[i]; at[i] = t; }
  const stacks = new Map();
  const stackOf = (id) => {
    let s = stacks.get(id);
    if (!s) { const chain = []; for (let k = id; k != null; k = parent.get(k)) chain.push(k); s = new Set(chain.map((k) => keyOf(nodes.get(k)))); stacks.set(id, s); }
    return s;
  };
  const tally = (from, to, top) => {
    const self = new Map(), total = new Map(), files = new Map();
    let all = 0, idle = 0;
    for (let i = 0; i < N; i++) {
      const page = t0Page + (at[i] - profile.startTime) / 1000;
      if (page < from || page >= to) continue;
      const d = (i + 1 < N ? at[i + 1] - at[i] : profile.endTime - at[i]) / 1000;
      if (!(d > 0)) continue;
      const n = nodes.get(profile.samples[i]);
      all += d;
      if (n.callFrame.functionName === '(idle)') { idle += d; continue; }
      const k = keyOf(n);
      self.set(k, (self.get(k) || 0) + d);
      const file = n.callFrame.url ? n.callFrame.url.replace('https://xo.app/', '') : n.callFrame.functionName.startsWith('(') ? n.callFrame.functionName : '(native)';
      files.set(file, (files.get(file) || 0) + d);
      for (const kk of stackOf(n.id)) total.set(kk, (total.get(kk) || 0) + d);
    }
    const active = all - idle;
    const rows = (m, key) => [...m].filter(([k]) => !k.startsWith('(root)|')).sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, ms]) => { const [name, url, line] = k.split('|'); return { name, file: url.replace('https://xo.app/', ''), line: +line, [key]: round(ms, 1), share: active ? round(ms / active, 4) : 0 }; });
    return { ms: round(all, 1), activeMs: round(active, 1), idleMs: round(idle, 1), self: rows(self, 'selfMs'), total: rows(total, 'totalMs'), byFile: [...files].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([file, ms]) => ({ file, selfMs: round(ms, 1), share: active ? round(ms / active, 4) : 0 })) };
  };
  const whole = tally(-Infinity, Infinity, 40);
  return { ...whole, phases: Object.fromEntries(phases.map((p) => { const r = tally(p.t0, p.t1, 15); return [p.name, { ms: r.ms, activeMs: r.activeMs, self: r.self, total: r.total.slice(0, 15), byFile: r.byFile.slice(0, 8) }]; })) };
}

// ---- input -----------------------------------------------------------------------------------------------
const KEYS = { ArrowDown: ['ArrowDown', 'ArrowDown', 40], Backspace: ['Backspace', 'Backspace', 8], w: ['w', 'KeyW', 87], f: ['f', 'KeyF', 70], m: ['m', 'KeyM', 77], z: ['z', 'KeyZ', 90], y: ['y', 'KeyY', 89], a: ['a', 'KeyA', 65] };
const keyOf = (k) => KEYS[k] || (/^\d$/.test(k) ? [k, 'Digit' + k, 48 + +k] : [k, 'Key' + k.toUpperCase(), k.toUpperCase().charCodeAt(0)]);
async function keyDown(S, k, { ctrl = false, text = false } = {}) {
  const [key, code, vk] = keyOf(k);
  await S.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers: ctrl ? 2 : 0, ...(text ? { text: key } : {}) });
}
async function keyUp(S, k, { ctrl = false } = {}) { const [key, code, vk] = keyOf(k); await S.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers: ctrl ? 2 : 0 }); }
async function press(S, k, o = {}) { await keyDown(S, k, o); await keyUp(S, k, o); }
// The left button held and moved by time (px a second along x), so the path is the same whatever the frame rate.
async function dragFor(S, from, pxPerSecond, ms) {
  await S.mouse('mouseMoved', from.x, from.y);
  await sleep(50);
  await S.mouse('mousePressed', from.x, from.y);
  const t0 = Date.now();
  let moves = 0;
  for (let el = 0; (el = Date.now() - t0) < ms;) { await S.mouse('mouseMoved', from.x + (pxPerSecond * el) / 1000, from.y, 'left', { held: true }); moves++; await sleep(6); }
  const x = from.x + (pxPerSecond * ms) / 1000;
  await S.mouse('mouseReleased', x, from.y);
  return moves;
}

// ---- scenarios -------------------------------------------------------------------------------------------
// Each resolves to { rows: [{ metric, value, unit, note }], spans, ... } for one run. ctx: { run, profile }.

// A start of the app on dir, until its first quiet moment: times in ms since the process began.
async function measureStart(dir, label) {
  const S = await openApp(dir, { probe: false });
  try {
    await S.app.waitFor('window.__benchStart && window.__benchStart.ready != null && window.__benchStart.list != null', 120000);
    const quietAt = await S.quiet(1000, 90000), facts = await inPage(S, pgStartFacts), p = await S.procs(), W = facts.watch;
    const procStart = p.hostStart || S.spawned, nav = W.origin - procStart; // (the page's clock starts as it begins to load)
    const res = facts.resources, find = (re) => res.find((r) => re.test(r[0]));
    const names = find(/\/names\.json$/), files = find(/xo\.data\/files$/);
    const reqs = res.map((r) => ({ route: routeOf(r[0]), url: r[0], t0: r[1] / 1000, t1: (r[1] + r[2]) / 1000, ttfb: 0, bytes: 0, failed: '' })).filter((r) => r.route);
    const table = requestTable(reqs);
    const rows = [
      row(`${label}: host: process start -> the page begins to load`, nav, 'ms', 'Grimcold.exe: window, WebView2 environment and controller; the archives are indexed beside it'),
      row(`${label}: page: its scripts loaded and run (DOMContentLoaded)`, nav + facts.dcl, 'ms', `the page alone: ${fmt(facts.dcl)} ms; the scripts are fetched by ${fmt(Math.max(...res.filter((r) => /xo\.app\/.*\.js$/.test(r[0])).map((r) => r[1] + r[2])))} ms`),
      row(`${label}: page: init answered (the archives indexed, settings in)`, names ? nav + names[1] : NaN, 'ms'),
      row(`${label}: page: the file list fetched (/files)`, files ? nav + files[1] + files[2] : NaN, 'ms', files ? `the request alone ${fmt(files[2])} ms` : ''),
      row(`${label}: parts list drawn`, nav + W.list, 'ms', W.late ? 'upper bound: it was drawn before the watch began' : ''),
      row(`${label}: window.__xoReady`, nav + W.ready, 'ms', W.late ? 'upper bound: it was ready before the watch began' : `the page alone: ${fmt(W.ready)} ms`),
      row(`${label}: first quiet moment`, quietAt ? quietAt - procStart : NaN, 'ms', `nothing asked of the host and no card picture made for 1 s; ${facts.pics} card pictures, ${res.length} requests until then`),
      row(`${label}: page exposed to DevTools (cdp.mjs sees it)`, S.exposed - procStart, 'ms', 'upper bound: looked for every 100 ms'),
      row(`${label}: requests until quiet`, res.length, '', (W.full ? 'the page\'s list of them ran full: more were made; ' : '') + table.slice(0, 3).map((t) => `${t.route} ${t.n} (${fmt(t.ms)} ms)`).join(', ')),
      row(`${label}: CPU used until quiet, all processes`, p.all.cpu, 's', KINDS.filter((k) => p[k]).map((k) => `${k} ${fmt(p[k].cpu)}`).join(', ')),
    ];
    const log_ = path.join(dir, 'logs', 'grimcold.log');
    return { rows, table, facts: { ...facts, resources: undefined }, version: fs.existsSync(log_) ? (/Grimcold ([\d.]+) started/.exec(fs.readFileSync(log_, 'utf8')) || [])[1] : '', S };
  } catch (e) {
    await S.close();
    throw e;
  }
}
async function startup(ctx) {
  const dir = newProfile(), rows = [], out = { spans: [] };
  try {
    if (!ctx.profile) {
      const cold = await measureStart(dir, FIRST);
      rows.push(...cold.rows);
      out.coldRequests = cold.table; out.version = cold.version; out.game = cold.facts.version; out.window = cold.facts.size;
      await cold.S.close();
      await sleep(300);
    }
    const warm = await measureStart(dir, 'warm');
    const S = warm.S;
    try {
      if (!ctx.profile) rows.push(...warm.rows);
      out.warmRequests = warm.table;
      // the page loaded again under the running host: every mark exact, every request seen
      await S.ready();
      const id = (await S.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pgStartWatch})()` })).identifier;
      if (ctx.profile) await profileStart(S);
      const mark = S.net.mark(), m0 = await S.metrics(), before = S.watch.origin;
      await S.send('Page.reload');
      await S.app.waitFor(`performance.timeOrigin !== ${before} && window.__benchStart && window.__benchStart.ready != null && window.__benchStart.list != null`, 120000); // (the new page's own clock)
      const quietAt = await S.quiet(1000, 90000), m1 = await S.metrics(), facts = await inPage(S, pgStartFacts), W = facts.watch;
      await S.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: id }).catch(() => {});
      if (ctx.profile) S.profT0 -= W.origin - before; // (the profile began on the old page's clock)
      S.watch = W;
      const table = requestTable(S.net.since(mark)), tot = requestTotals(table);
      S.spans.push({ name: 'reload', t0: 0, t1: quietAt ? quietAt - W.origin : W.ready, main: mainBetween(m0, m1), requests: table });
      rows.push(
        row('reload: page: scripts loaded and run (DOMContentLoaded)', facts.dcl, 'ms', 'the page loaded again under a running host'),
        row('reload: parts list drawn', W.list, 'ms'),
        row('reload: window.__xoReady', W.ready, 'ms'),
        row('reload: first quiet moment', quietAt ? quietAt - W.origin : NaN, 'ms'),
        row('reload: requests until quiet', tot.n, '', `${fmt(tot.bytes / MB)} MB; ${table.slice(0, 3).map((t) => `${t.route} ${t.n} (${fmt(t.ms)} ms)`).join(', ')}`),
        row('reload: main thread busy until quiet', mainBetween(m0, m1).task, 'ms', `script ${fmt(mainBetween(m0, m1).script)}, layout ${fmt(mainBetween(m0, m1).layout)}, style ${fmt(mainBetween(m0, m1).style)}`),
      );
      await inPage(S, pgProbe); // (the new page: the probe, with the long tasks of its start)
      S.refresh = await inPage(S, pgRefresh);
      refreshMs ??= round(S.refresh, 3);
      if (ctx.profile) out.top = await profileStop(S, 'startup');
      Object.assign(out, await S.finish());
      rows.push(...memoryRows(out.memory, ' after startup'));
      out.spans = S.spans;
    } finally { await S.close(); }
  } finally { await dropProfile(dir); }
  return { rows, ...out };
}

async function openParts(S, parts, what) {
  const list = [];
  for (const p of parts) {
    const mark = S.net.mark();
    const r = await inPage(S, pgOpenPart, p);
    await S.net.idle(150, 20000);
    const reqs = S.net.since(mark), tot = requestTotals(requestTable(reqs));
    list.push({ path: p, ...r, requests: tot.n, bytes: tot.bytes, requestMs: tot.ms });
  }
  const slow = [...list].sort((a, b) => b.shown - a.shown)[0], name = (p) => p.split('/').pop().replace('.mdl', '');
  return {
    list,
    rows: [
      row(`${what}: until shown, median of ${list.length} parts`, median(list.map((l) => l.shown)), 'ms'),
      row(`${what}: until shown, slowest part`, slow.shown, 'ms', name(slow.path)),
      row(`${what}: until shown, all ${list.length} together`, sum(list.map((l) => l.shown)), 'ms'),
      row(`${what}: until loaded (textures in), median`, median(list.map((l) => l.loaded)), 'ms'),
      row(`${what}: until settled (no camera glide), median`, median(list.map((l) => l.settled)), 'ms'),
      row(`${what}: requests a part, median`, median(list.map((l) => l.requests)), '', `all: ${sum(list.map((l) => l.requests))}`),
      row(`${what}: MB moved a part, median`, median(list.map((l) => l.bytes)) / MB, 'MB', `all: ${fmt(sum(list.map((l) => l.bytes)) / MB)} MB`),
      row(`${what}: shader programs built, all parts`, sum(list.map((l) => l.programs)), '', `the page waited ${fmt(sum(list.map((l) => l.shaderWait)))} ms on them`),
    ],
  };
}
async function part(ctx) {
  const dir = newProfile(), rows = [], out = {};
  try {
    let S = await openApp(dir);
    try {
      await S.ready();
      await S.quiet();
      if (ctx.profile) await profileStart(S);
      const parts = await inPage(S, pgHave, PARTS);
      out.missing = PARTS.filter((p) => !parts.includes(p));
      let first, again;
      const a = await S.span('first', async () => { first = await openParts(S, parts, `first time (${opt.data ? 'given' : 'new'} profile)`); });
      const b = await S.span('again', async () => { again = await openParts(S, parts, 'again (cached)'); });
      rows.push(...first.rows, row(`first time (${opt.data ? 'given' : 'new'} profile): main thread busy, all parts`, a.main.task, 'ms', `script ${fmt(a.main.script)}`), ...again.rows.slice(0, 6), row('again (cached): main thread busy, all parts', b.main.task, 'ms', `script ${fmt(b.main.script)}`));
      out.first = first.list; out.again = again.list;
      if (ctx.profile) out.top = await profileStop(S, 'part');
      Object.assign(out, await S.finish());
      rows.push(...memoryRows(out.memory, ' after part'));
      out.spans = S.spans;
    } finally { await S.close(); }
    if (!ctx.profile) {
      // a new session on the same profile: the GPU's shader cache and WebView2's caches are there
      await sleep(300);
      S = await openApp(dir);
      try {
        await S.ready();
        await S.quiet();
        const parts = await inPage(S, pgHave, PARTS);
        let warm;
        const c = await S.span('first, profile reused', async () => { warm = await openParts(S, parts, 'first time in a new session (profile reused)'); });
        rows.push(...warm.rows, row('first time in a new session (profile reused): main thread busy, all parts', c.main.task, 'ms'));
        out.warm = warm.list;
        const fin = await S.finish();
        out.errors = [...(out.errors || []), ...fin.errors];
        out.spans = [...out.spans, ...S.spans];
      } finally { await S.close(); }
    }
  } finally { await dropProfile(dir); }
  return { rows, ...out };
}

async function browse(ctx) {
  const dir = newProfile(), rows = [], out = {};
  try {
    const S = await openApp(dir);
    try {
      await S.ready();
      await S.quiet();
      if (ctx.profile) await profileStart(S);
      const steps = [];
      await S.span('steps', async () => {
        let st = await inPage(S, pgBrowsePrep, 'Cabins');
        for (let i = 0; i < 31; i++) {
          const mark = S.net.mark();
          await press(S, 'ArrowDown');
          const r = await inPage(S, pgStepDone, st.sel, st.n);
          if (r.failed) { out.failedStep = i; break; }
          const tot = requestTotals(requestTable(S.net.since(mark)));
          if (i) steps.push({ ...r, requests: tot.n, bytes: tot.bytes }); // (the first press opens the first part: not a step)
          st = { sel: r.path, n: r.n };
          await sleep(150);
        }
      });
      const shown = steps.map((s) => s.shown), slow = [...steps].sort((a, b) => b.shown - a.shown)[0];
      rows.push(
        row(`arrow key -> next part shown, median of ${steps.length} steps`, median(shown), 'ms', 'Base (cabins and frames) from its first card; 150 ms between steps'),
        row('arrow key -> next part shown, 95th percentile', quant(shown, 0.95), 'ms'),
        row('arrow key -> next part shown, slowest', slow ? slow.shown : NaN, 'ms', slow ? slow.path.split('/').pop() : ''),
        row('arrow key -> settled (no camera glide), median', median(steps.map((s) => s.settled)), 'ms'),
        row('requests a step, median', median(steps.map((s) => s.requests)), '', `MB a step: ${fmt(median(steps.map((s) => s.bytes)) / MB)}`),
      );
      out.steps = steps;
      if (ctx.profile) out.top = await profileStop(S, 'browse');
      Object.assign(out, await S.finish());
      rows.push(...memoryRows(out.memory, ' after browse').slice(0, 4));
      out.spans = S.spans;
    } finally { await S.close(); }
  } finally { await dropProfile(dir); }
  return { rows, ...out };
}

async function wheelFor(S, at, ticks, every) {
  for (let i = 0; i < ticks; i++) { await S.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: 120, button: 'none', buttons: 0, modifiers: 0 }); await sleep(every); }
}
async function list(ctx) {
  const dir = newProfile(), rows = [], out = {};
  try {
    const S = await openApp(dir);
    try {
      await S.ready();
      await S.quiet();
      if (ctx.profile) await profileStart(S);
      const prep = await inPage(S, pgListPrep);
      await S.quiet();
      await S.app.click(prep.search.x, prep.search.y);
      const keys = [];
      await S.span('typing', async () => {
        let n = (await inPage(S, pgListState)).n;
        const word = 'wheel';
        for (const k of [...word, ...Array(word.length).fill('Backspace')]) {
          const m0 = await S.metrics();
          if (k === 'Backspace') await press(S, k); else { await keyDown(S, k, { text: true }); await keyUp(S, k); }
          const r = await inPage(S, pgKeyDone, n);
          const m1 = await S.metrics();
          keys.push({ key: k, ...r, main: mainBetween(m0, m1) });
          n = r.n;
          await S.quiet(300, 30000); // (the cards' pictures of what it found are made before the next key)
          n = (await inPage(S, pgListState)).n;
        }
      });
      const redraw = keys.map((k) => k.redraw), work = keys.map((k) => k.main.task), slow = [...keys].sort((a, b) => b.redraw - a.redraw)[0];
      rows.push(
        row(`key -> list redrawn, median of ${keys.length} keys`, median(redraw), 'ms', `"wheel" typed into All (${prep.models} models, ${prep.rows} cards) and deleted again; of it 120 ms is the search box waiting for the next key`),
        row('key -> list redrawn, slowest', slow.redraw, 'ms', `after "${slow.value}": ${slow.rows} rows`),
        row('key -> a frame after the redraw, median', median(keys.map((k) => k.frame)), 'ms'),
        row('key: main thread busy, median', median(work), 'ms', `script ${fmt(median(keys.map((k) => k.main.script)))}, layout ${fmt(median(keys.map((k) => k.main.layout)))}, style ${fmt(median(keys.map((k) => k.main.style)))}`),
        row('key: main thread busy, most', Math.max(...work), 'ms'),
      );
      out.keys = keys;
      await S.js(`document.activeElement && document.activeElement.blur()`);
      // scrolling: 40 notches of the wheel in 2 s over the cards, their pictures being made; then the same again with them kept
      const scroll = async (name) => {
        await S.js(`document.getElementById('listWrap').scrollTop = 0`);
        await S.quiet(400, 60000);
        await S.mouse('mouseMoved', prep.wrap.x, prep.wrap.y);
        let st0, fr, st1, caught;
        const sp = await S.span(name, async () => {
          st0 = await inPage(S, pgListState);
          await inPage(S, pgFramesStart, false);
          await wheelFor(S, prep.wrap, 40, 50);
          await sleep(400); // (the smooth scroll runs out)
          fr = frameStats(await inPage(S, pgFramesStop), S.refresh);
          st1 = await inPage(S, pgListState);
          const t0 = Date.now();
          await S.quiet(500, 120000);
          caught = Date.now() - t0 - 500;
        });
        const end = await inPage(S, pgListState);
        return { sp, fr, redraws: st1.n - st0.n, px: st1.top - st0.top, picsDuring: st1.pics - st0.pics, pics: end.pics - st0.pics, caught: Math.max(0, caught), picMs: end.pics - st0.pics > 0 ? (end.lastPic - st0.now) / (end.pics - st0.pics) : NaN };
      };
      const a = await scroll('scroll, pictures made');
      for (let top = 0; top <= a.px + prep.wrap.h; top += Math.max(150, prep.wrap.h * 0.5)) { await S.js(`document.getElementById('listWrap').scrollTop = ${Math.round(top)}`); await S.quiet(350, 60000); } // (every card of the stretch has its picture now)
      const b = await scroll('scroll, pictures kept');
      rows.push(
        row('scroll (pictures being made): page time a frame, median', a.fr.js.median, 'ms', `${a.px} px in ${a.fr.seconds} s, ${a.redraws} list redraws, ${a.fr.callbacks} frames`),
        row('scroll (pictures being made): page time a frame, 95th percentile', a.fr.js.p95, 'ms'),
        row('scroll (pictures being made): page time a frame, longest', a.fr.js.max, 'ms'),
        row('scroll (pictures being made): frames that came late', a.fr.late, '', `of ${a.fr.callbacks}; the longest gap ${fmt(a.fr.gap.max)} ms`),
        row('scroll (pictures being made): main thread busy', a.sp.main.task, 'ms', `script ${fmt(a.sp.main.script)}, layout ${fmt(a.sp.main.layout)}, style ${fmt(a.sp.main.style)}`),
        row('card picture: time each, made new', a.picMs, 'ms', `${a.pics} pictures; the last ready ${fmt(a.caught)} ms after the scroll stopped`),
        row('scroll (pictures kept): page time a frame, median', b.fr.js.median, 'ms', `${b.px} px, ${b.redraws} list redraws; ${b.pics} pictures made, ${requestTotals(b.sp.requests).n} requests`),
        row('scroll (pictures kept): page time a frame, longest', b.fr.js.max, 'ms'),
        row('scroll (pictures kept): frames that came late', b.fr.late, '', `of ${b.fr.callbacks}; the longest gap ${fmt(b.fr.gap.max)} ms`),
        row('scroll (pictures kept): main thread busy', b.sp.main.task, 'ms', `script ${fmt(b.sp.main.script)}, layout ${fmt(b.sp.main.layout)}, style ${fmt(b.sp.main.style)}`),
      );
      out.scroll = { made: { ...a, sp: undefined }, kept: { ...b, sp: undefined } };
      if (ctx.profile) out.top = await profileStop(S, 'list');
      Object.assign(out, await S.finish());
      rows.push(...memoryRows(out.memory, ' after list').slice(0, 4));
      out.spans = S.spans;
    } finally { await S.close(); }
  } finally { await dropProfile(dir); }
  return { rows, ...out };
}

const readBuild = () => { if (!opt.build || !fs.existsSync(opt.build)) throw new Error('no build file (--build <file.xobuild>)'); return JSON.parse(fs.readFileSync(opt.build, 'utf8')); };
// data null: the builder opened for the first time in a session, where the last build (autosaved) comes back.
async function loadBuild(S, data, name = 'load') {
  if (data) {
    await S.js(`window.__xo.setView('build')`);
    await S.app.waitFor('window.__xo.state.buildRestored && !window.__xo.state.restoring && !window.__xo.state.loadingBuild', 120000).catch(() => {});
  }
  let r, settled;
  const sp = await S.span(name, async () => {
    r = data ? await inPage(S, pgLoadBuild, data) : await inPage(S, pgRestoreBuild);
    const last = await S.net.idle(300, 60000);
    settled = Math.max(r.calm, last ? last - S.watch.origin - r.t0 : 0); // (its last texture in)
  });
  return { r, settled, sp };
}
// A key the builder answers with calls of its own (names): their time, the frame after, the main thread's work.
async function keyAction(S, names, doPress) {
  const m0 = await S.metrics(), n0 = await inPage(S, pgCallCounts, names);
  await doPress();
  const r = await inPage(S, pgCallDone, names, n0);
  const m1 = await S.metrics();
  return { ...r, main: mainBetween(m0, m1) };
}
async function orbit(S, name, what) {
  const spot = await inPage(S, pgEmptySpot);
  if (!spot) return { rows: [row(`${what}: no empty spot of the view to turn the camera from`, NaN, '')] };
  let fr;
  const sp = await S.span(name, async () => {
    await inPage(S, pgFramesStart, true);
    await dragFor(S, spot, spot.dir * Math.min(110, spot.room / 3.2), 3000);
    fr = frameStats(await inPage(S, pgFramesStop), S.refresh);
  });
  return { fr, sp, rows: frameRows(what, fr) };
}
async function builder(ctx) {
  const data = readBuild(), dir = newProfile(), rows = [], out = {};
  try {
    const S = await openApp(dir);
    try {
      await S.ready();
      await S.quiet();
      if (ctx.profile) await profileStart(S);
      const p0 = await S.procs();
      const { r, settled, sp } = await loadBuild(S, data);
      const p1 = await S.procs(), cpu = cpuBetween(p0, p1), tot = requestTotals(sp.requests);
      const N = r.parts;
      rows.push(
        row(`open the ${N}-part build: loadBuildFile done`, r.resolved, 'ms', r.failed ? `${r.failed} part(s) failed` : `${r.tris.toLocaleString('en')} triangles`),
        row(`open the ${N}-part build: settled (pill gone, camera still, last texture in)`, settled, 'ms'),
        row(`open the ${N}-part build: requests`, tot.n, '', `${fmt(tot.bytes / MB)} MB; ${sp.requests.slice(0, 3).map((t) => `${t.route} ${t.n} (${fmt(t.ms)} ms)`).join(', ')}`),
        row(`open the ${N}-part build: main thread busy`, sp.main.task, 'ms', `script ${fmt(sp.main.script)}, layout ${fmt(sp.main.layout)}, style ${fmt(sp.main.style)}`),
        row(`open the ${N}-part build: CPU used, all processes`, cpu.all, 's', KINDS.map((k) => `${k} ${fmt(cpu[k])}`).join(', ')),
      );
      out.load = { ...r, settled };
      await sleep(700); // (the autosave after a load)
      const o1 = await orbit(S, 'orbit', 'camera turned 3 s (nothing selected)');
      rows.push(...o1.rows);
      out.orbit = o1.fr;

      // the drag, twice (the first of a session builds what the part on the cursor is drawn with): press on a
      // part, over the vehicle to its far side, out onto the ground beside it, let go; then Ctrl+Z
      const dragOnce = async (name) => {
        const plan = await inPage(S, pgDragPlan, ['decor/moby/spoiler.mdl', 'hood_01.mdl', 'diffuser_02.mdl', 'wing_01_l.mdl']);
        if (!plan) return null;
        const end = plan.to || plan.far, pts = [], d = { plan };
        for (let i = 1; i <= 60; i++) pts.push({ x: plan.from.x + ((plan.far.x - plan.from.x) * i) / 60, y: plan.from.y + ((plan.far.y - plan.from.y) * i) / 60 });
        for (let i = 1; i <= 60; i++) pts.push({ x: plan.far.x + ((end.x - plan.far.x) * i) / 60, y: plan.far.y + ((end.y - plan.far.y) * i) / 60 });
        d.sp = await S.span(name, async () => {
          await S.mouse('mouseMoved', plan.from.x, plan.from.y);
          await sleep(60);
          await S.mouse('mousePressed', plan.from.x, plan.from.y);
          await S.mouse('mouseMoved', plan.from.x + 5, plan.from.y + 4, 'left', { held: true });
          await S.mouse('mouseMoved', plan.from.x + 9, plan.from.y + 7, 'left', { held: true });
          d.picked = await inPage(S, pgPicked);
          if (d.picked.failed) { await S.mouse('mouseReleased', plan.from.x + 9, plan.from.y + 7); return; }
          const n0 = (await inPage(S, pgCallCounts, ['build.updatePlacement']))[0];
          await inPage(S, pgEvents, 'pointermove', true);
          await inPage(S, pgFramesStart, true);
          for (const p of pts) { await S.mouse('mouseMoved', p.x, p.y, 'left', { held: true }); await sleep(8); }
          d.fr = frameStats(await inPage(S, pgFramesStop), S.refresh);
          d.handlers = await inPage(S, pgEvents, 'pointermove', false);
          d.places = await inPage(S, pgCallsSince, 'build.updatePlacement', n0);
          await S.mouse('mouseReleased', end.x, end.y);
          d.dropped = await inPage(S, pgDropped, plan.id);
        });
        d.moved = !!d.dropped?.pos && d.dropped.pos.some((v, i) => Math.abs(v - plan.pos[i]) > 0.01);
        d.step = !!d.dropped && d.dropped.history > plan.history;
        return d;
      };
      const undoRedo = [];
      const d1 = await dragOnce('drag');
      if (!d1) rows.push(row('drag: no part of the build could be taken with the mouse', NaN, ''));
      else if (d1.picked.failed) rows.push(row('drag: the part was not picked up', NaN, ''));
      else {
        await sleep(700);
        if (d1.step) { undoRedo.push(['z', await keyAction(S, ['build.undo'], () => press(S, 'z', { ctrl: true }))]); await sleep(500); }
        const d2 = await dragOnce('drag again');
        const ok2 = d2 && !d2.picked.failed, h = spreadOf([...d1.handlers, ...(ok2 ? d2.handlers : [])]), u = spreadOf([...d1.places, ...(ok2 ? d2.places : [])]);
        const frs = [d1.fr, ...(ok2 ? [d2.fr] : [])];
        rows.push(
          row('drag: press -> the part is on the cursor, first drag of the session', d1.picked.ms, 'ms', d1.plan.path.split('/').pop()),
          row('drag: press -> the part is on the cursor, again', ok2 ? d2.picked.ms : NaN, 'ms'),
          row(`drag: a mouse move's handlers, median of ${h.n} moves`, h.median, 'ms', 'two drags: over the vehicle to its far side, then out onto the ground'),
          row('drag: a mouse move\'s handlers, 95th percentile', h.p95, 'ms'),
          row('drag: a mouse move\'s handlers, longest', h.max, 'ms'),
          row('drag: of it Build.updatePlacement, median', u.median, 'ms', `${u.n} calls, longest ${fmt(u.max)} ms`),
          row('drag: page time a frame, median', median(frs.map((f) => f.jsDrawn.median)), 'ms', `${fmt(median(frs.map((f) => f.fps)))} frames a second, ${sum(frs.map((f) => f.late))} late`),
          row('drag: page time a frame, longest', Math.max(...frs.map((f) => f.jsDrawn.max)), 'ms'),
          row('drag: main thread busy, first drag', d1.sp.main.task, 'ms', `script ${fmt(d1.sp.main.script)}`),
          row('drag: main thread busy, again', ok2 ? d2.sp.main.task : NaN, 'ms', ok2 ? `script ${fmt(d2.sp.main.script)}` : ''),
          row('drag: let go -> dropped', median([d1.dropped.ms, ...(ok2 ? [d2.dropped.ms] : [])]), 'ms', d1.moved ? 'dropped on the ground beside the vehicle' : 'put back where it was'),
        );
        out.drag = { first: { ...d1, sp: undefined, handlers: spreadOf(d1.handlers), places: spreadOf(d1.places) }, again: ok2 ? { ...d2, sp: undefined, handlers: spreadOf(d2.handlers), places: spreadOf(d2.places) } : null };
        // Ctrl+Z / Ctrl+Y (the move undone, done again, undone: the build as it was)
        if (ok2 && d2.step) {
          await sleep(700);
          undoRedo.push(['z', await keyAction(S, ['build.undo'], () => press(S, 'z', { ctrl: true }))]);
          await sleep(300);
          undoRedo.push(['y', await keyAction(S, ['build.redo'], () => press(S, 'y', { ctrl: true }))]);
          await sleep(300);
          undoRedo.push(['z', await keyAction(S, ['build.undo'], () => press(S, 'z', { ctrl: true }))]);
        }
        const zs = undoRedo.filter((e) => e[0] === 'z' && !e[1].failed).map((e) => e[1]), ys = undoRedo.filter((e) => e[0] === 'y' && !e[1].failed).map((e) => e[1]);
        if (zs.length) rows.push(row('Ctrl+Z (the move undone): Build.undo', median(zs.map((z) => z.op)), 'ms', `${zs.length} times; key -> a frame after: ${fmt(median(zs.map((z) => z.frame)))} ms; main thread ${fmt(median(zs.map((z) => z.main.task)))} ms`));
        else rows.push(row('Ctrl+Z: the drop made no step to undo', NaN, ''));
        if (ys.length) rows.push(row('Ctrl+Y (done again): Build.redo', median(ys.map((y) => y.op)), 'ms', `key -> a frame after: ${fmt(median(ys.map((y) => y.frame)))} ms; main thread ${fmt(median(ys.map((y) => y.main.task)))} ms`));
        out.undo = undoRedo;
      }
      await sleep(700);
      // Symmetry on (M), select everything (Ctrl+A), augmented reality off and on again (F)
      const sym = await keyAction(S, ['build.setSymmetry'], () => press(S, 'm'));
      await sleep(400);
      const all = await keyAction(S, ['build.selectAll'], () => press(S, 'a', { ctrl: true }));
      await sleep(400);
      const arOff = await keyAction(S, ['build.setWelds', 'build.setArcs'], () => press(S, 'f'));
      await sleep(400);
      const arOn = await keyAction(S, ['build.setWelds', 'build.setArcs'], () => press(S, 'f'));
      await sleep(400);
      const act = (what, a, note = '') => [row(`${what}: the builder's own call`, a.op, 'ms', note), row(`${what}: key -> a frame after`, a.frame, 'ms'), row(`${what}: main thread busy`, a.main ? a.main.task : NaN, 'ms', a.main ? `script ${fmt(a.main.script)}, layout ${fmt(a.main.layout)}, style ${fmt(a.main.style)}` : '')];
      rows.push(...act('Symmetry on (M)', sym, `symmetry ${sym.sym}`), ...act('select everything (Ctrl+A)', all, `${all.sel} parts selected`), ...act('augmented reality off (F), everything selected', arOff, `AR ${arOff.ar}`), ...act('augmented reality on (F): weld points + arcs, everything selected', arOn, `AR ${arOn.ar}`));
      out.actions = { sym, all, arOff, arOn };
      const o2 = await orbit(S, 'orbit, all selected', 'camera turned 3 s (everything selected, Symmetry, AR)');
      rows.push(...o2.rows);
      out.orbitSelected = o2.fr;
      out.state = await inPage(S, pgBuildState);
      if (ctx.profile) out.top = await profileStop(S, 'builder');
      Object.assign(out, await S.finish());
      rows.push(...memoryRows(out.memory, ' after builder'));
      out.spans = S.spans;
    } finally { await S.close(); }
    if (!ctx.profile) {
      // a new session on the same profile: the builder brings the last build back (shaders from the GPU's
      // disk cache); then the file opened again in that session (everything in memory)
      await sleep(300);
      const S2 = await openApp(dir);
      try {
        await S2.ready();
        await S2.quiet();
        const p0 = await S2.procs(), w = await loadBuild(S2, null, 'restore'), cpu = cpuBetween(p0, await S2.procs());
        const what = `the build back in a new session (profile reused, ${w.r.parts} parts)`;
        rows.push(
          row(`${what}: loaded`, w.r.resolved, 'ms'),
          row(`${what}: settled`, w.settled, 'ms'),
          row(`${what}: main thread busy`, w.sp.main.task, 'ms', `script ${fmt(w.sp.main.script)}`),
          row(`${what}: CPU used, all processes`, cpu.all, 's', KINDS.map((k) => `${k} ${fmt(cpu[k])}`).join(', ')),
        );
        await sleep(900);
        const again = await loadBuild(S2, data, 'load again');
        rows.push(
          row(`open the ${again.r.parts}-part build again in the same session: loadBuildFile done`, again.r.resolved, 'ms'),
          row(`open the ${again.r.parts}-part build again in the same session: main thread busy`, again.sp.main.task, 'ms', `script ${fmt(again.sp.main.script)}; ${requestTotals(again.sp.requests).n} requests`),
        );
        out.warm = { restore: { ...w.r, settled: w.settled }, again: again.r };
        const fin = await S2.finish();
        out.errors = [...(out.errors || []), ...fin.errors];
        out.spans = [...out.spans, ...S2.spans];
      } finally { await S2.close(); }
    }
  } finally { await dropProfile(dir); }
  return { rows, ...out };
}

// Opens the map in Maps and waits until all of it is in: { rows, facts }.
async function openMapTimed(S, name, what) {
  await S.js(`window.__xo.setView('map')`);
  await S.app.waitFor('Array.isArray(window.__xo.mapList()) && window.__xo.mapList().length > 0', 60000);
  await S.net.idle(300, 30000);
  const p0 = await S.procs();
  let lay, facts, quiet;
  const sp = await S.span(`${what} load`, async () => {
    lay = await inPage(S, pgOpenMap, name);
    await S.app.waitFor(`(${pgMapIn})()`, 900000);
    facts = await inPage(S, pgMapFacts);
  });
  const p1 = await S.procs(), cpu = cpuBetween(p0, p1), tot = requestTotals(sp.requests);
  const last = await S.net.idle(500, 20000);
  quiet = Math.max(facts.finished, last ? last - S.watch.origin - lay.t0 : NaN);
  const rows = [
    row(`${what}: layout in (the map can be flown)`, lay.layout, 'ms'),
    row(`${what}: all of it in`, facts.finished / 1000, 's', `${facts.models} models, ${facts.placed.toLocaleString('en')} objects${facts.errors.length ? '; ' + facts.errors[0].slice(0, 80) : ''}`),
    row(`${what}: quiet (its last request answered)`, quiet / 1000, 's', Number.isFinite(quiet) ? '' : 'requests went on for 20 s more'),
    row(`${what}: frames drawn while it came in`, facts.frames, ''),
    row(`${what}: the page waited on shader builds`, facts.shaderWait / 1000, 's', `${facts.shadersAsked} programs asked about, ${facts.linked} linked, ${facts.programs} alive at the end`),
    row(`${what}: requests`, tot.n, '', `${fmt(tot.bytes / MB)} MB, ${fmt(tot.ms / 1000)} s summed; ${sp.requests.slice(0, 4).map((t) => `${t.route} ${t.n} (${fmt(t.ms / 1000)} s)`).join(', ')}`),
    row(`${what}: main thread busy`, sp.main.task / 1000, 's', `script ${fmt(sp.main.script / 1000)} s, layout ${fmt(sp.main.layout)} ms, style ${fmt(sp.main.style)} ms`),
    row(`${what}: CPU used, all processes`, cpu.all, 's', KINDS.map((k) => `${k} ${fmt(cpu[k])}`).join(', ')),
  ];
  return { rows, facts: { ...facts, layout: lay.layout, quiet, cpu } };
}
// 5 s of W at 60 m/s from the start point, the view turned slowly to the right with the mouse.
async function flight(S, what, name = 'flight') {
  const at = await inPage(S, pgViewPoint);
  await S.mouse('mouseMoved', at.x, at.y);
  await press(S, '6');
  await sleep(300);
  let fr;
  const sp = await S.span(name, async () => {
    await inPage(S, pgFramesStart, true);
    await keyDown(S, 'w');
    await dragFor(S, at, 60, 5000);
    await keyUp(S, 'w');
    fr = frameStats(await inPage(S, pgFramesStop), S.refresh);
  });
  await sleep(600); // (it glides to a stop)
  const tot = requestTotals(sp.requests);
  return { fr, rows: [...frameRows(what, fr), row(`${what}: frames that came late`, fr.late, '', `of ${fr.callbacks}; the longest gap ${fmt(fr.gap.max)} ms`), row(`${what}: main thread busy`, sp.main.task, 'ms', `script ${fmt(sp.main.script)}; ${tot.n} requests, ${fmt(tot.bytes / MB)} MB`)] };
}
async function map(ctx) {
  const dir = newProfile(), rows = [], out = {};
  try {
    let S = await openApp(dir);
    try {
      await S.ready();
      await S.quiet();
      if (ctx.profile) await profileStart(S);
      const a = await openMapTimed(S, opt.map, `${opt.map} ${FIRST}`);
      rows.push(...a.rows);
      out.cold = a.facts;
      await sleep(1500);
      const f = await flight(S, `${opt.map} flight`);
      rows.push(...f.rows);
      out.flight = f.fr;
      if (ctx.profile) out.top = await profileStop(S, 'map');
      Object.assign(out, await S.finish());
      rows.push(...memoryRows(out.memory, ` with ${opt.map} open`));
      out.spans = S.spans;
      await S.app.waitFor(`JSON.parse(localStorage.getItem('xo.mapShaders.v1') || '[]').length > 0`, 20000).catch(() => {}); // (its shaders' recipes are kept 8 s after it is in: warmup.js)
      out.recipes = await S.js(`JSON.parse(localStorage.getItem('xo.mapShaders.v1') || '[]').length`);
    } finally { await S.close(); }
    // a new session on the same profile: the garage builds the map's shaders ahead while idle, then the map again
    await sleep(300);
    S = await openApp(dir);
    try {
      await S.ready();
      const left = await S.js('window.__xo.warmup().left'), p0 = await S.procs(), t0 = Date.now();
      if (ctx.profile) await profileStart(S);
      await S.span('warm-up', async () => { await S.app.waitFor('window.__xo.warmup().left === 0', 300000); });
      const warmMs = Date.now() - t0, cpu = cpuBetween(p0, await S.procs());
      rows.push(
        row('garage shader warm-up after a restart: until all are built', warmMs / 1000, 's', `${left} recipes; it waits 1.5 s without input before each batch of 8`),
        row('garage shader warm-up after a restart: CPU used, all processes', cpu.all, 's', KINDS.map((k) => `${k} ${fmt(cpu[k])}`).join(', ')),
      );
      const b = await openMapTimed(S, opt.map, `${opt.map} warm`);
      rows.push(...b.rows);
      out.warm = { ...b.facts, recipes: left, warmupMs: warmMs };
      if (ctx.profile) out.topWarm = await profileStop(S, 'map-warm');
      const fin = await S.finish();
      out.errors = [...(out.errors || []), ...fin.errors];
      out.spans = [...out.spans, ...S.spans];
    } finally { await S.close(); }
  } finally { await dropProfile(dir); }
  return { rows, ...out };
}
async function bigmap(ctx) {
  if (!opt.bigMap || opt.bigMap === 'none') return { rows: [], skipped: true };
  const dir = newProfile(), rows = [], out = {};
  try {
    const S = await openApp(dir);
    try {
      await S.ready();
      await S.quiet();
      if (ctx.profile) await profileStart(S);
      const a = await openMapTimed(S, opt.bigMap, `${opt.bigMap} ${FIRST}`);
      rows.push(...a.rows);
      out.cold = a.facts;
      await sleep(1500);
      const f = await flight(S, `${opt.bigMap} flight`);
      rows.push(...f.rows);
      out.flight = f.fr;
      if (ctx.profile) out.top = await profileStop(S, 'bigmap');
      Object.assign(out, await S.finish());
      rows.push(...memoryRows(out.memory, ` with ${opt.bigMap} open`));
      out.spans = S.spans;
    } finally { await S.close(); }
  } finally { await dropProfile(dir); }
  return { rows, ...out };
}

async function exportScenario(ctx) {
  const data = readBuild(), dir = newProfile(), rows = [], out = {};
  try {
    const S = await openApp(dir);
    try {
      await S.ready();
      await S.quiet();
      const outDir = path.join(dir, 'bench-out');
      fs.mkdirSync(outDir, { recursive: true });
      const size = (r) => sum([...new Set([r.path, ...(r.files || [])].map((f) => (path.isAbsolute(f) ? f : path.join(outDir, f))))].map((f) => { try { return fs.statSync(f).size; } catch { return 0; } }));
      const cabin = (await inPage(S, pgHave, [VIEW_PART]))[0] || (await inPage(S, pgHave, PARTS))[0];
      await inPage(S, pgOpenPart, cabin);
      await S.net.idle(300, 20000);
      if (ctx.profile) await profileStart(S);
      const timed = async (name, fn) => { const p0 = await S.procs(); let r; const sp = await S.span(name, async () => { r = await fn(); }); return { r, sp, cpu: cpuBetween(p0, await S.procs()) }; };
      const c1 = await timed('cabin', () => inPage(S, pgExportPart, path.join(outDir, 'cabin.glb')));
      const c2 = await timed('cabin again', () => inPage(S, pgExportPart, path.join(outDir, 'cabin2.glb')));
      const name = cabin.split('/').pop().replace('.mdl', '');
      rows.push(
        row(`a cabin (${name}) as GLB`, c1.r.ms, 'ms', `host CPU ${fmt(c1.cpu.host)} s`),
        row(`a cabin (${name}) as GLB: file`, size(c1.r) / MB, 'MB'),
        row(`a cabin (${name}) as GLB, again`, c2.r.ms, 'ms', `host CPU ${fmt(c2.cpu.host)} s`),
      );
      await loadBuild(S, data);
      await sleep(500);
      const b1 = await timed('build', () => inPage(S, pgExportBuild, path.join(outDir, 'build.glb')));
      const b2 = await timed('build again', () => inPage(S, pgExportBuild, path.join(outDir, 'build2.glb')));
      rows.push(
        row(`the ${b1.r.parts}-part build as GLB`, b1.r.ms, 'ms', `host CPU ${fmt(b1.cpu.host)} s (${fmt((b1.cpu.host * 1000) / Math.max(1, b1.r.ms))} cores busy); ${b1.r.warnings} warnings`),
        row(`the ${b1.r.parts}-part build as GLB: file`, size(b1.r) / MB, 'MB'),
        row(`the ${b1.r.parts}-part build as GLB, again`, b2.r.ms, 'ms', `host CPU ${fmt(b2.cpu.host)} s`),
      );
      out.exports = { cabin: [c1.r.ms, c2.r.ms], build: [b1.r.ms, b2.r.ms], cabinBytes: size(c1.r), buildBytes: size(b1.r) };
      if (ctx.profile) out.top = await profileStop(S, 'export');
      Object.assign(out, await S.finish());
      rows.push(...memoryRows(out.memory, ' after export').slice(0, 1), row('memory after export: host process (Grimcold.exe)', out.memory ? out.memory.byKindMB.host : NaN, 'MB'));
      out.spans = S.spans;
    } finally { await S.close(); }
  } finally { await dropProfile(dir); }
  return { rows, ...out };
}

// build\xotest.exe from the command line (no app, no page): the core alone.
let scanned = false;
async function core(ctx) {
  if (ctx.profile) return { rows: [], skipped: true }; // (no page to profile)
  if (!fs.existsSync(XOTEST)) throw new Error('build\\xotest.exe is not built (build.cmd core)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xo-bench-core-'));
  tempDirs.add(dir);
  const rows = [], out = {};
  const run = (args, timeout = 600000) => { const t0 = process.hrtime.bigint(); const r = spawnSync(XOTEST, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 256 << 20 }); return { ms: Number(process.hrtime.bigint() - t0) / 1e6, out: `${r.stdout || ''}${r.stderr || ''}`, status: r.status }; };
  const sizeOf = (d) => sum(fs.readdirSync(d, { withFileTypes: true }).map((e) => (e.isDirectory() ? sizeOf(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size)));
  try {
    const open = run(['find', 'xo-bench-nothing-by-this-name', '1']);
    rows.push(row('xotest: the game archives opened (a command that does nothing else)', open.ms, 'ms'));
    fs.mkdirSync(path.join(dir, 'all'), { recursive: true });
    const all = run(['exportall', '20', path.join(dir, 'all')]);
    const made = fs.existsSync(path.join(dir, 'all')) ? fs.readdirSync(path.join(dir, 'all')).filter((f) => f.endsWith('.glb')).length : 0;
    rows.push(
      row('xotest exportall 20: a model as GLB, average', made ? (all.ms - open.ms) / made : NaN, 'ms', `${made} models spread over the game's list, every third with all its LODs; ${(/exportall: .*/.exec(all.out) || [''])[0]}`),
      row('xotest exportall 20: files written', made ? sizeOf(path.join(dir, 'all')) / MB : NaN, 'MB'),
    );
    const glb = path.join(dir, `${opt.map}.glb`), m = run(['map', opt.map, glb]);
    rows.push(
      row(`xotest map ${opt.map} <out.glb>`, m.ms / 1000, 's', m.status === 0 ? (/map .*: .*/.exec(m.out) || [''])[0].slice(0, 110) : `failed: ${m.out.slice(-160)}`),
      row(`xotest map ${opt.map}: file`, fs.existsSync(glb) ? fs.statSync(glb).size / MB : NaN, 'MB'),
    );
    if (!scanned) {
      scanned = true; // (16 s of one thread: once a bench, not once a run)
      const s = run(['scan']);
      rows.push(row('xotest scan: every model parsed and decoded', s.ms / 1000, 's', (/scan: .*/.exec(s.out) || [''])[0].slice(0, 120)));
    }
    out.outputs = { exportall: all.out.slice(-300), map: m.out.slice(-600) };
  } finally {
    if (await removeDir(dir)) tempDirs.delete(dir);
  }
  return { rows, ...out, spans: [] };
}

// 5 s with nothing touched: frames drawn, the page's time, the CPU the app's processes used.
async function idleFor(S, what, name) {
  await S.quiet(600, 60000);
  await sleep(1200);
  await S.mouse('mouseMoved', 5, 5); // (the cursor off the view)
  await sleep(800);
  let fr, cpu;
  const sp = await S.span(name, async () => {
    const p0 = await S.procs();
    await inPage(S, pgFramesStart, true);
    await sleep(5000);
    fr = frameStats(await inPage(S, pgFramesStop), S.refresh);
    const p1 = await S.procs();
    cpu = cpuBetween(p0, p1);
    cpu.seconds = (p1.at - p0.at) / 1000;
  });
  const pc = (k) => round((cpu[k] / cpu.seconds) * 100, 1);
  return {
    fr, cpu, sp,
    rows: [
      row(`${what}: frames drawn in 5 s`, fr.drawn, '', `${fr.callbacks} animation callbacks ran (${fmt(fr.callbacks / fr.seconds)} a second)`),
      row(`${what}: page time in animation callbacks`, fr.jsPerSecond, 'ms/s'),
      row(`${what}: main thread busy`, sp.main.task / (sp.ms / 1000), 'ms/s', `script ${fmt(sp.main.script / (sp.ms / 1000))} ms/s`),
      row(`${what}: GPU time a drawn frame (median)`, fr.gpu.median, 'ms', `${fr.gpu.n} frames timed`),
      row(`${what}: CPU, all the app's processes`, pc('all'), '% of a core', KINDS.map((k) => `${k} ${fmt(pc(k))}`).join(', ')),
      row(`${what}: CPU, renderer (the page)`, pc('renderer'), '% of a core'),
      row(`${what}: CPU, GPU process`, pc('gpu'), '% of a core'),
    ],
  };
}
async function idle(ctx) {
  const data = opt.build && fs.existsSync(opt.build) ? readBuild() : null, dir = newProfile(), rows = [], out = { views: {} };
  try {
    const S = await openApp(dir);
    try {
      await S.ready();
      await S.quiet();
      if (ctx.profile) await profileStart(S);
      const cabin = (await inPage(S, pgHave, [VIEW_PART]))[0] || (await inPage(S, pgHave, PARTS))[0];
      await inPage(S, pgOpenPart, cabin);
      const a = await idleFor(S, `idle, 3D Viewer (${cabin.split('/').pop().replace('.mdl', '')})`, 'idle viewer');
      rows.push(...a.rows, ...memoryRows(await memoryOf(S), ' in the 3D Viewer').slice(0, 4));
      out.views.viewer = { frames: a.fr, cpu: a.cpu };
      if (data) {
        await loadBuild(S, data);
        const b = await idleFor(S, `idle, Vehicle Builder (${data.parts.length} parts)`, 'idle builder');
        rows.push(...b.rows, ...memoryRows(await memoryOf(S), ' in the builder').slice(0, 4));
        out.views.builder = { frames: b.fr, cpu: b.cpu };
      }
      await openMapTimed(S, opt.map, opt.map);
      await sleep(8500); // (8 s after a map is in, its shaders' recipes are noted: not in the idle window)
      const c = await idleFor(S, `idle, Maps (${opt.map})`, 'idle map');
      rows.push(...c.rows);
      out.views.map = { frames: c.fr, cpu: c.cpu };
      if (ctx.profile) out.top = await profileStop(S, 'idle');
      Object.assign(out, await S.finish());
      rows.push(...memoryRows(out.memory, ` in Maps (${opt.map})`).slice(0, 4));
      out.spans = S.spans;
    } finally { await S.close(); }
  } finally { await dropProfile(dir); }
  return { rows, ...out };
}

const SCENARIOS = { startup, part, browse, list, builder, map, bigmap, export: exportScenario, core, idle };
const ONCE = new Set(['bigmap']); // (too long to repeat)

// ---- the report ----------------------------------------------------------------------------------------------
function summarize(runs) { // rows of several runs -> [{ metric, unit, median, min, max, n, values, note }]
  const by = new Map();
  for (const r of runs) for (const x of r.rows || []) {
    const o = by.get(x.metric) || { metric: x.metric, unit: x.unit, values: [], note: x.note };
    by.set(x.metric, o);
    if (Number.isFinite(x.value)) o.values.push(x.value);
  }
  return [...by.values()].map((o) => ({ metric: o.metric, unit: o.unit, median: round(median(o.values), 3), min: o.values.length ? round(Math.min(...o.values), 3) : null, max: o.values.length ? round(Math.max(...o.values), 3) : null, n: o.values.length, values: o.values.map((v) => round(v, 3)), note: o.note }));
}
// The spans' request tables of every run, added up by span and route, a run's share each.
function mergeRequests(runs) {
  const by = new Map();
  for (const r of runs) for (const sp of r.spans || []) for (const t of sp.requests || []) {
    const k = `${sp.name}\n${t.route}`, o = by.get(k) || { span: sp.name, route: t.route, n: 0, ms: 0, bytes: 0, slowestMs: 0, slowest: '', failed: 0 };
    by.set(k, o);
    o.n += t.n; o.ms += t.ms; o.bytes += t.bytes; o.failed += t.failed;
    if (t.slowestMs > o.slowestMs) { o.slowestMs = t.slowestMs; o.slowest = t.slowest; }
  }
  const n = Math.max(1, runs.length);
  return [...by.values()].map((o) => ({ ...o, n: round(o.n / n, 1), ms: round(o.ms / n, 1), bytes: Math.round(o.bytes / n), failed: round(o.failed / n, 1) }));
}
function writeReport(results) {
  const base = opt.compare && fs.existsSync(path.join(opt.compare, 'results.json')) ? JSON.parse(fs.readFileSync(path.join(opt.compare, 'results.json'), 'utf8')) : null;
  const baseOf = (sc, metric) => base?.scenarios?.[sc]?.summary?.find((r) => r.metric === metric)?.median;
  const L = [], m = results.meta;
  L.push(`# Grimcold speed ${path.basename(opt.out) === 'baseline' ? 'baseline' : 'run'}`, '');
  L.push(`${m.date} · Grimcold ${m.version || '?'} · Crossout ${m.game || '?'} · ${m.machine.cpu} (${m.machine.cores} threads), ${m.machine.gpu}, ${m.machine.ramGB} GB, ${m.machine.os}`, '');
  L.push(`Window ${m.size.replace(',', ' x ')} (headless, cloaked), display frame ${fmt(m.refreshMs)} ms. ${m.runs} run(s) of each scenario${m.profile ? ' + one more under the CPU profiler (profiles\\, not in the medians)' : ''}; spread = least .. most. Whole run: ${fmt(m.seconds / 60)} min.`, '');
  if (m.machineLoad) L.push(`The machine was ${fmt(m.machineLoad.median)} % busy with other programs before a run (median; ${fmt(m.machineLoad.min)} .. ${fmt(m.machineLoad.max)} %)${m.machineLoad.max >= 12 ? ': the runs that began under load are slower and less steady (each run\'s machineLoad and machineBusy are in results.json)' : ''}.`, '');
  L.push('Again: `' + m.command + '`', '');
  for (const [name, sc] of Object.entries(results.scenarios)) {
    L.push(`## ${name}`, '');
    if (sc.error) L.push(`**Failed:** ${sc.error}`, '');
    if (!sc.summary?.length) continue;
    L.push(`| metric | median | spread | unit |${base ? ' before | change |' : ''} note |`, `|---|---:|---:|---|${base ? '---:|---:|' : ''}---|`);
    for (const r of sc.summary) {
      const b = base ? baseOf(name, r.metric) : null;
      const change = b != null && r.median != null && b !== 0 ? `${r.median >= b ? '+' : ''}${(((r.median - b) / b) * 100).toFixed(0)} %` : '';
      L.push(`| ${r.metric} | ${fmt(r.median)} | ${r.n > 1 ? `${fmt(r.min)} .. ${fmt(r.max)}` : ''} | ${r.unit} |${base ? ` ${b != null ? fmt(b) : ''} | ${change} |` : ''} ${String(r.note || '').replace(/\|/g, '/')} |`);
    }
    L.push('');
  }
  L.push('# Where the time goes', '');
  for (const [name, sc] of Object.entries(results.scenarios)) {
    const parts = [];
    const reqs = (sc.requests || []).filter((r) => r.ms >= 1);
    for (const span of [...new Set(reqs.map((r) => r.span))]) {
      const rs = reqs.filter((r) => r.span === span).sort((a, b) => b.ms - a.ms), total = sum(rs.map((r) => r.ms));
      if (total < 20) continue;
      parts.push(`Requests, ${span} (a run: ${fmt(sum(rs.map((r) => r.n)))} requests, ${fmt(sum(rs.map((r) => r.bytes)) / MB)} MB, ${fmt(total)} ms summed over requests that overlap):`, '', '| route | requests | ms summed | share | MB | slowest ms | slowest |', '|---|---:|---:|---:|---:|---:|---|');
      for (const r of rs.slice(0, 8)) parts.push(`| ${r.route} | ${fmt(r.n)} | ${fmt(r.ms)} | ${((r.ms / total) * 100).toFixed(0)} % | ${fmt(r.bytes / MB)} | ${fmt(r.slowestMs)} | ${r.slowest.replace(/\|/g, '/')} |`);
      parts.push('');
    }
    const spans = (sc.runs?.[0]?.spans || []).filter((s) => s.main);
    if (spans.length) {
      parts.push('Main thread of the page by phase (run 1):', '', '| phase | wall ms | busy ms | script | layout | style | long tasks | longest scripts (long frames) |', '|---|---:|---:|---:|---:|---:|---|---|');
      for (const s of spans) parts.push(`| ${s.name} | ${fmt(s.ms ?? s.t1 - s.t0)} | ${fmt(s.main.task)} | ${fmt(s.main.script)} | ${fmt(s.main.layout)} | ${fmt(s.main.style)} | ${s.long ? `${s.long.n} (${fmt(s.long.ms)} ms, longest ${fmt(s.long.max)})` : ''} | ${(s.longScripts || []).slice(0, 3).map((q) => `${q.script} ${fmt(q.ms)}`).join('; ').replace(/\|/g, '/')} |`);
      parts.push('');
    }
    for (const [label, top] of [['', sc.profiled?.top], [' (warm session)', sc.profiled?.topWarm]]) {
      if (!top) continue;
      parts.push(`CPU profile${label}: ${fmt(top.activeMs)} ms busy of ${fmt(top.ms)} ms sampled. By file: ${top.byFile.slice(0, 6).map((f) => `${f.file} ${(f.share * 100).toFixed(0)} %`).join(', ')}.`, '', '| self ms | share | function | where |', '|---:|---:|---|---|');
      for (const f of top.self.slice(0, 14)) parts.push(`| ${fmt(f.selfMs)} | ${(f.share * 100).toFixed(1)} % | ${f.name} | ${f.file}${f.file ? ':' + f.line : ''} |`);
      parts.push('', 'Most total time (the app\'s own functions): ' + top.total.filter((f) => f.file && !f.file.startsWith('lib/')).slice(0, 10).map((f) => `${f.name} (${f.file}:${f.line}) ${(f.share * 100).toFixed(0)} %`).join(', ') + '.', '');
      for (const [ph, t] of Object.entries(top.phases || {})) {
        if (t.activeMs < 30) continue;
        parts.push(`- ${ph}: ${fmt(t.activeMs)} ms busy: ${t.self.slice(0, 6).map((f) => `${f.name}${f.file ? ` (${f.file}:${f.line})` : ''} ${(f.share * 100).toFixed(0)} %`).join(', ')}`);
      }
      parts.push('');
    }
    if (parts.length) L.push(`## ${name}`, '', ...parts);
  }
  if (results.notes.length) L.push('# Noticed', '', ...results.notes.map((n) => `- ${n}`), '');
  const file = path.join(opt.out, path.basename(opt.out) === 'baseline' ? 'BASELINE.md' : 'REPORT.md');
  fs.writeFileSync(file, L.join('\n'));
  return file;
}
// What a reader should not have to find for themselves.
function notesOf(results) {
  const notes = [], failedAll = new Map();
  for (const [name, sc] of Object.entries(results.scenarios)) {
    if (sc.error) notes.push(`${name}: failed: ${sc.error}`);
    const runs = [...(sc.runs || []), ...(sc.profiled ? [sc.profiled] : [])];
    const errs = [...new Set(runs.flatMap((r) => r.errors || []))];
    if (errs.length) notes.push(`${name}: the page logged ${errs.length} error(s) or warning(s): ${errs.slice(0, 3).map((e) => String(e).slice(0, 200)).join(' | ')}`);
    const rep = runs[0]?.repeats;
    if (rep?.extra) notes.push(`${name}: ${rep.extra} request(s) of a run asked the host for an address already asked for in that session (${Object.entries(rep.byRoute).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}), e.g. ${rep.most.slice(0, 2).map((r) => `${r.url} x${r.n}`).join('; ')}`);
    for (const f of runs.flatMap((r) => r.failedRequests || [])) { if (!failedAll.has(f)) failedAll.set(f, name); }
    for (const r of sc.summary || []) if (/^idle, .*frames drawn in 5 s$/.test(r.metric) && r.median > 5) notes.push(`${r.metric.replace(': frames drawn in 5 s', '')} keeps drawing with nothing touched: ${fmt(r.median)} frames in 5 s`);
  }
  const ml = results.meta.machineLoad;
  if (ml && ml.max >= 12) notes.push(`other programs had the machine ${fmt(ml.median)} % busy before a run (median of all its threads; ${fmt(ml.min)} .. ${fmt(ml.max)} %): the runs that began under load are slower`);
  if (failedAll.size) notes.push(`requests that failed (first seen in ${[...new Set(failedAll.values())].join(', ')}): ${[...failedAll.keys()].slice(0, 8).join(' | ')}`);
  return notes;
}

// ---- run --------------------------------------------------------------------------------------------------
async function cleanup() {
  for (const S of [...live]) await S.close().catch(() => {});
  for (const d of [...tempDirs]) if (await removeDir(d)) tempDirs.delete(d);
}
process.on('SIGINT', () => { cleanup().finally(() => { procs.close(); process.exit(130); }); });

const started = Date.now();
fs.mkdirSync(opt.out, { recursive: true });
const names = Object.keys(SCENARIOS).filter((n) => !opt.only || opt.only.includes(n) || (n === 'idle' && opt.only.includes('memory')));
if (opt.only) for (const n of opt.only) if (!SCENARIOS[n] && n !== 'memory') { console.error(`no scenario "${n}" (${Object.keys(SCENARIOS).join(', ')})`); procs.close(); process.exit(2); }
const results = {
  meta: { date: new Date().toISOString(), command: `node tools/bench.mjs ${argv.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`.trim(), runs: opt.runs, profile: opt.profile, size: opt.size, map: opt.map, bigMap: opt.bigMap, build: opt.build, data: opt.data, machine: await procs.machine(), node: process.version, exe: fs.statSync(path.join(ROOT, process.env.XO_EXE || 'Grimcold.exe')).mtime.toISOString(), refreshMs: null, version: '', game: '' },
  scenarios: {}, notes: [],
};
const save = () => {
  results.meta.seconds = round((Date.now() - started) / 1000, 0);
  results.meta.refreshMs = refreshMs;
  results.meta.machineLoad = loads.length ? { median: median(loads), min: Math.min(...loads), max: Math.max(...loads) } : null;
  results.notes = notesOf(results);
  fs.writeFileSync(path.join(opt.out, 'results.json'), JSON.stringify(results, null, 1));
  return writeReport(results);
};
let failed = 0;
const loads = []; // the machine's load before each run, %
try {
  for (const name of names) {
    const sc = (results.scenarios[name] = { runs: [], summary: [], requests: [] });
    const n = ONCE.has(name) ? 1 : opt.runs;
    try {
      for (let run = 1; run <= n; run++) {
        const t0 = Date.now();
        const load = await calmMachine(), c0 = cpuTimes(); // (before the app is started: what else the machine is doing)
        loads.push(load);
        log(`${name}: run ${run} of ${n}${load >= 12 ? ` (the machine is ${load} % busy with other things)` : ''}`);
        const r = await SCENARIOS[name]({ run, profile: false });
        r.machineLoad = load;
        r.machineBusy = loadBetween(c0, cpuTimes()); // (during the run, the app included)
        if (r.skipped) break;
        r.seconds = round((Date.now() - t0) / 1000, 1);
        sc.runs.push(r);
        if (r.version) results.meta.version = r.version;
        if (r.game) results.meta.game = r.game;
        log(`${name}: run ${run} took ${r.seconds} s`);
        sc.summary = summarize(sc.runs);
        sc.requests = mergeRequests(sc.runs);
        save();
      }
      if (opt.profile) {
        const t0 = Date.now();
        await calmMachine();
        log(`${name}: under the CPU profiler`);
        const r = await SCENARIOS[name]({ run: 0, profile: true });
        if (!r.skipped) { r.seconds = round((Date.now() - t0) / 1000, 1); sc.profiled = r; }
      }
    } catch (e) {
      failed++;
      sc.error = e.message;
      log(`${name}: FAILED: ${e.stack || e.message}`);
      await cleanup();
    }
    save();
  }
} finally {
  await cleanup();
  // (nothing of ours may be left running: the app's helper processes of a profile of this run)
  await sleep(1500);
  const left = opt.data ? [] : await procs.list(0, 'xo-bench-');
  for (const p of left) { try { process.kill(p.pid); } catch { /* gone */ } }
  if (left.length) results.notes.push(`${left.length} process(es) of this run were still there at the end and were ended`);
  procs.close();
}
const file = save();
for (const [name, sc] of Object.entries(results.scenarios)) {
  console.log(`\n${name}${sc.error ? '  FAILED: ' + sc.error : ''}`);
  for (const r of sc.summary) console.log(`  ${r.metric.padEnd(78)} ${fmt(r.median).padStart(9)} ${r.unit.padEnd(12)}${r.n > 1 ? ` (${fmt(r.min)} .. ${fmt(r.max)})` : ''}`);
}
for (const n of results.notes) console.log('note: ' + n);
console.log(`\n${file}\n${path.join(opt.out, 'results.json')}${opt.profile ? '\n' + PROFILES : ''}\n${fmt((Date.now() - started) / 60000)} min`);
process.exit(failed ? 1 : 0);
