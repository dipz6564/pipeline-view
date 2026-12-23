import { STATIONS, CONTROL, KINDS, buildModel, assignColumns, columnsAt, stateAt, failed } from './model.js';
import { createStore, github } from './store.js';

const $ = (id) => document.getElementById(id);
const COLUMNS = 10;
const LIVE_DELAY = 60_000; // GitHub is asked every 45 s, so live shows a moment that is already known
const FLIGHT = 1100; // ms on screen for one ball
const MAX_BALLS = 350;
const RED = '#ff4d5e';
const color = Object.fromEntries(KINDS.map((k) => [k.key, k.color]));
const LAMP = { working: '#2ee6a6', waiting: '#ffb347', done: '#4da3ff', failed: RED, cancelled: '#77908a', none: '#1d3832' };

let model = { runs: [], lanes: new Map(), steps: [] };
let plan = { changes: [], hidden: [] };
let events = [];
let from = Date.now() - 86_400_000;
let to = Date.now();
let t = from;
let mode = 'replay';
let playing = !matchMedia('(prefers-reduced-motion: reduce)').matches;
let started = false;
let selected = null;
let balls = [];
let store = null;

// ---------- layout, in board units ----------
const W = 1200, H = 760;
const CONTROL_Y = 26, CONTROL_H = 74, LANE_X = 16, LANE_Y = 140, LANE_W = 88, LANE_GAP = 7, HEAD = 40, CELL = 63;
const BUS_TOP = 120, BUS_LOW = 712, TRUNK = 978, MACHINE_X = 1006, MACHINE_W = 180;
const laneX = (c) => LANE_X + c * (LANE_W + LANE_GAP);
const controlW = (laneX(COLUMNS) - LANE_GAP - LANE_X - (CONTROL.length - 1) * 8) / CONTROL.length;
const machineH = (H - 48) / KINDS.length - 8;
const machineY = (k) => 26 + KINDS.findIndex((x) => x.key === k) * (machineH + 8);
const controlBox = (i) => ({ x: LANE_X + i * (controlW + 8), y: CONTROL_Y, w: controlW, h: CONTROL_H });
const cellBox = (c, s) => ({ x: laneX(c) + 4, y: LANE_Y + HEAD + s * CELL, w: LANE_W - 8, h: CELL - 5 });

function route(run, kind, columns) {
  const my = machineY(kind) + machineH / 2;
  if (!run.lane) {
    const b = controlBox(CONTROL.findIndex((s) => s.key === run.station));
    const x = b.x + b.w / 2;
    return [[x, b.y + b.h], [x, BUS_TOP], [TRUNK, BUS_TOP], [TRUNK, my], [MACHINE_X, my]];
  }
  const c = columns.indexOf(run.lane);
  if (c < 0) return null;
  const b = cellBox(c, STATIONS.findIndex((s) => s.key === run.station));
  const x = laneX(c) + LANE_W + LANE_GAP / 2;
  return [[b.x + b.w, b.y + b.h / 2], [x, b.y + b.h / 2], [x, BUS_LOW], [TRUNK, BUS_LOW], [TRUNK, my], [MACHINE_X, my]];
}
function along(points, f) {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1]));
  let d = Math.max(0, Math.min(1, f)) * lengths.reduce((a, b) => a + b, 0);
  for (let i = 0; i < lengths.length; i += 1) {
    if (d <= lengths[i]) {
      const r = lengths[i] ? d / lengths[i] : 0;
      return [points[i][0] + (points[i + 1][0] - points[i][0]) * r, points[i][1] + (points[i + 1][1] - points[i][1]) * r];
    }
    d -= lengths[i];
  }
  return points.at(-1);
}

// ---------- drawing ----------
const canvas = $('board');
const g = canvas.getContext('2d');
let view = { scale: 1, dx: 0, dy: 0 };
const sprites = {};
function glow(c) {
  if (sprites[c]) return sprites[c];
  const s = document.createElement('canvas');
  s.width = s.height = 64;
  const x = s.getContext('2d');
  const grad = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, '#ffffff');
  grad.addColorStop(0.18, c);
  grad.addColorStop(1, `${c}00`);
  x.fillStyle = grad;
  x.fillRect(0, 0, 64, 64);
  return (sprites[c] = s);
}
function text(s, x, y, size, fill, width, bold) {
  g.font = `${bold ? 600 : 400} ${size}px system-ui, "Segoe UI", sans-serif`;
  g.fillStyle = fill;
  let out = s;
  if (width && g.measureText(out).width > width) {
    while (out && g.measureText(`${out}…`).width > width) out = out.slice(0, -1);
    out += '…';
  }
  g.fillText(out, x, y);
}
function box(b, stroke, fill = '#071b18', lit = 0) {
  g.beginPath();
  g.roundRect(b.x, b.y, b.w, b.h, 5);
  g.fillStyle = fill;
  g.fill();
  if (lit) {
    g.shadowColor = stroke;
    g.shadowBlur = lit * view.scale;
  }
  g.strokeStyle = stroke;
  g.lineWidth = 1;
  g.stroke();
  g.shadowBlur = 0;
}
function lamp(x, y, state) {
  g.beginPath();
  g.arc(x, y, 3.2, 0, 7);
  g.fillStyle = LAMP[state];
  if (state === 'working' || state === 'failed') {
    g.shadowColor = LAMP[state];
    g.shadowBlur = 8 * view.scale;
  }
  g.fill();
  g.shadowBlur = 0;
}

const nowIn = (steps, run) => steps.filter((s) => s.run === run).at(-1);
const minutes = (msec) => (msec < 60_000 ? `${Math.max(0, Math.round(msec / 1000))} s` : `${Math.round(msec / 60_000)} min`);

function station(b, name, runs, active) {
  const begun = runs.filter((r) => r.start <= t);
  const going = begun.filter((r) => t < r.end);
  const last = going.find((r) => stateAt(r, t) === 'working') || going.at(-1) || begun.filter((r) => r.conclusion !== 'cancelled').at(-1) || begun.at(-1);
  const state = last ? stateAt(last, t) : 'none';
  const busy = state === 'working' || state === 'waiting';
  box(b, state === 'none' ? '#12302a' : busy || state === 'failed' ? LAMP[state] : '#1f4d43', busy ? '#0a2c26' : '#061714', state === 'working' ? 9 : 0);
  lamp(b.x + 8, b.y + 10, state);
  const count = begun.length > 1 ? `×${begun.length}` : '';
  text(name, b.x + 15, b.y + 13, 9.5, state === 'none' ? '#4f7068' : '#dcefe9', b.w - (count ? 38 : 20), true);
  if (count) text(count, b.x + b.w - 20, b.y + 13, 8.5, '#7fa198', 18);
  if (!last) return;
  const step = nowIn(active, last);
  const what = step ? step.name : state === 'working' ? 'working' : { waiting: 'waiting for a runner', done: 'done', failed: 'failed', cancelled: 'cancelled' }[state];
  text(what, b.x + 7, b.y + 29, 8.5, step ? color[step.kind] : '#7fa198', b.w - 12);
  text(busy ? minutes(t - last.start) : `took ${minutes(last.end - last.start)}`, b.x + 7, b.y + 42, 8.5, '#7fa198', b.w - 12);
  if (going.length > 1) text(`${going.length} at once`, b.x + 7, b.y + 54, 8.5, LAMP.working, b.w - 12);
}

function draw(clock) {
  const dpr = devicePixelRatio || 1;
  const { clientWidth: cw, clientHeight: ch } = canvas;
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }
  const scale = Math.min(cw / W, ch / H) * dpr;
  view = { scale, dx: (canvas.width - W * scale) / 2, dy: (canvas.height - H * scale) / 2 };
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, canvas.width, canvas.height);
  g.setTransform(scale, 0, 0, scale, view.dx, view.dy);

  const columns = columnsAt(plan, COLUMNS, t);
  const active = model.steps.filter((s) => s.start <= t && t < s.end);

  // wires
  g.strokeStyle = '#14443a';
  g.lineWidth = 2;
  g.beginPath();
  for (let c = 0; c < COLUMNS; c += 1) {
    const x = laneX(c) + LANE_W + LANE_GAP / 2;
    g.moveTo(x, LANE_Y + HEAD);
    g.lineTo(x, BUS_LOW);
  }
  g.moveTo(laneX(0) + LANE_W, BUS_LOW);
  g.lineTo(TRUNK, BUS_LOW);
  g.moveTo(controlBox(0).x + controlW / 2, BUS_TOP);
  g.lineTo(TRUNK, BUS_TOP);
  g.moveTo(TRUNK, machineY(KINDS[0].key) + machineH / 2);
  g.lineTo(TRUNK, BUS_LOW);
  for (const k of KINDS) {
    g.moveTo(TRUNK, machineY(k.key) + machineH / 2);
    g.lineTo(MACHINE_X, machineY(k.key) + machineH / 2);
  }
  CONTROL.forEach((_, i) => {
    const b = controlBox(i);
    g.moveTo(b.x + b.w / 2, b.y + b.h);
    g.lineTo(b.x + b.w / 2, BUS_TOP);
  });
  g.stroke();
  // wires of steps that are running now
  g.globalAlpha = 0.45;
  for (const s of active) {
    const p = route(s.run, s.kind, columns);
    if (!p) continue;
    g.strokeStyle = color[s.kind];
    g.lineWidth = 1.2;
    g.beginPath();
    p.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.stroke();
  }
  g.globalAlpha = 1;

  text('CONTROL ROOM', LANE_X, 18, 9, '#7fa198');
  CONTROL.forEach((s, i) => station(controlBox(i), s.name, model.runs.filter((r) => !r.lane && r.station === s.key), active));

  text('LANES: ONE PER ISSUE OR PULL REQUEST', LANE_X, 134, 9, '#7fa198');
  const hidden = plan.hidden.filter((r) => r.start <= t && t < r.end).length;
  if (hidden) text(`+${hidden} more running in lanes that do not fit`, 640, 134, 9, LAMP.waiting);
  columns.forEach((key, c) => {
    const lane = key && model.lanes.get(key);
    const b = { x: laneX(c), y: LANE_Y, w: LANE_W, h: HEAD + STATIONS.length * CELL };
    box(b, key && key === selected ? '#dcefe9' : '#174038', '#04120f');
    if (!lane) return;
    text(lane.key, b.x + 7, b.y + 15, 11.5, '#ffffff', b.w - 12, true);
    text(lane.title || 'no pull request', b.x + 7, b.y + 29, 8.5, '#7fa198', b.w - 12);
    STATIONS.forEach((s, i) => station(cellBox(c, i), s.name, lane.runs.filter((r) => r.station === s.key), active));
  });

  text('WHAT THE STEPS USE', MACHINE_X, 18, 9, '#7fa198');
  for (const k of KINDS) {
    const b = { x: MACHINE_X, y: machineY(k.key), w: MACHINE_W, h: machineH };
    const users = active.filter((s) => s.kind === k.key);
    let done = 0;
    let bad = 0;
    for (const s of model.steps) if (s.kind === k.key && s.end <= t && s.end >= from) s.failed ? (bad += 1) : (done += 1);
    box(b, users.length ? k.color : '#1f4d43', users.length ? '#0a2c26' : '#061714', users.length ? 12 : 0);
    g.beginPath();
    g.arc(b.x + 14, b.y + 17, 5, 0, 7);
    g.fillStyle = k.color;
    g.globalAlpha = users.length ? 1 : 0.35;
    g.fill();
    g.globalAlpha = 1;
    text(k.name, b.x + 26, b.y + 21, 12, '#ffffff', b.w - 34, true);
    text(users.length ? `${users.length} running now` : 'idle', b.x + 12, b.y + 40, 9.5, users.length ? k.color : '#4f7068');
    text(`${done} done`, b.x + 12, b.y + 56, 9.5, '#7fa198');
    if (bad) text(`${bad} failed`, b.x + 75, b.y + 56, 9.5, RED);
    const who = [...new Set(users.map((s) => `${s.run.lane || ''} ${s.run.stationName}`.trim()))].join(', ');
    if (who) text(who, b.x + 12, b.y + 72, 8.5, '#dcefe9', b.w - 22);
  }

  // balls
  g.globalCompositeOperation = 'lighter';
  balls = balls.filter((b) => clock - b.born < FLIGHT);
  for (const b of balls) {
    const f = (clock - b.born) / FLIGHT;
    const sprite = glow(b.color);
    for (let i = 7; i >= 0; i -= 1) {
      const at = f - i * 0.016;
      if (at < 0) continue;
      const [x, y] = along(b.path, b.back ? 1 - at : at);
      const r = b.size * (1 - i * 0.09);
      g.globalAlpha = (1 - i / 8) * 0.8;
      g.drawImage(sprite, x - r, y - r, r * 2, r * 2);
    }
  }
  g.globalAlpha = 1;
  g.globalCompositeOperation = 'source-over';
}

// ---------- time ----------
// A ball leaves for the machine when a step starts and comes back when it ends, red if it failed.
function launch(before, after, clock) {
  const columns = columnsAt(plan, COLUMNS, after);
  for (const s of model.steps) {
    if (s.start > after) break;
    const starts = s.start > before;
    const ends = s.end > before && s.end <= after;
    if (!starts && !ends) continue;
    const path = route(s.run, s.kind, columns);
    if (!path) continue;
    const seconds = (Math.min(s.end, after) - s.start) / 1000;
    const size = 5 + Math.min(13, Math.log2(1 + (Number.isFinite(s.end) ? (s.end - s.start) / 1000 : seconds)) * 1.5);
    if (starts && balls.length < MAX_BALLS) balls.push({ path, size, color: color[s.kind], born: clock, back: false });
    if (ends && (s.failed || balls.length < MAX_BALLS)) balls.push({ path, size, color: s.failed ? RED : color[s.kind], born: clock + (starts ? FLIGHT * 0.3 : 0), back: true });
  }
}
// Nothing runs at t: go on at the next start, so quiet nights take no time.
function skipQuiet() {
  if (model.runs.some((r) => r.start <= t && t < r.end)) return;
  const next = model.runs.find((r) => r.start > t);
  if (next && next.start - t > 60_000) t = next.start - 1000;
}

let lastClock = performance.now();
let lastPanel = 0;
function frame(clock) {
  const passed = Math.min(200, clock - lastClock);
  lastClock = clock;
  const before = t;
  if (mode === 'live') t = Date.now() - LIVE_DELAY;
  else if (playing && started) {
    t = Math.min(to, t + passed * Number($('speed').value));
    skipQuiet();
    if (t >= to) setPlaying(false);
  }
  if (t > before && t - before < 600_000) launch(before, t, clock);
  draw(clock);
  if (clock - lastPanel > 200) {
    lastPanel = clock;
    panel();
  }
  requestAnimationFrame(frame);
}

// ---------- text beside the board ----------
const hm = (x) => new Date(x).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const set = (id, v) => { if ($(id).textContent !== String(v)) $(id).textContent = v; };
let shown = '';
function panel() {
  const counts = { working: 0, waiting: 0, done: 0, failed: 0, cancelled: 0, none: 0 };
  for (const r of model.runs) counts[stateAt(r, t)] += 1;
  for (const k of ['working', 'waiting', 'done', 'failed']) set(`s-${k}`, counts[k]);
  set('clock', `${new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${hm(t)}`);
  if (document.activeElement !== $('scrub') || playing || mode === 'live') $('scrub').value = ((t - from) / (to - from)) * 1000;

  let n = events.findIndex((e) => e.at > t);
  if (n < 0) n = events.length;
  const lane = selected && model.lanes.get(selected);
  const stamp = `${n}/${events.length}/${selected}/${lane ? lane.runs.map((r) => stateAt(r, t)) : ''}`;
  if (stamp === shown) return;
  shown = stamp;
  $('feed').replaceChildren(...events.slice(Math.max(0, n - 40), n).reverse().map((e) => {
    const li = el('li', {}, el('time', { textContent: hm(e.at) }), e.text);
    li.style.borderColor = e.color;
    return li;
  }));
  if (!lane) {
    $('detail').replaceChildren(el('p', { textContent: 'Click a lane to see its runs. Every ball is a real step of a GitHub run: it flies out when the step starts and back when it ends. The bigger the ball, the longer the step took.' }));
    return;
  }
  $('detail').replaceChildren(
    el('p', {}, el('strong', { textContent: lane.key })),
    el('p', { textContent: lane.pr ? `PR ${lane.pr.number}: ${lane.title}` : 'No pull request found' }),
    el('ul', {}, ...lane.runs.filter((r) => r.start <= t).slice(-12).reverse().map((r) => el('li', {}, `${hm(r.start)} `, el('a', { href: r.url, target: '_blank', rel: 'noreferrer', textContent: r.stationName }), ` ${stateAt(r, t)}`))),
  );
}
function makeEvents() {
  const who = (r) => (r.lane ? `${r.lane} ${r.stationName}` : r.stationName);
  const out = [];
  for (const r of model.runs) {
    out.push({ at: r.start, color: '#7fa198', text: `${who(r)}: started` });
    if (Number.isFinite(r.end)) out.push({ at: r.end, color: failed(r.conclusion) ? RED : LAMP.done, text: `${who(r)}: ${{ success: 'done', failure: 'failed' }[r.conclusion] || r.conclusion}` });
  }
  for (const s of model.steps) {
    if (s.failed) out.push({ at: s.end, color: RED, text: `${who(s.run)}: "${s.name}" failed` });
    else if (['claude', 'build', 'test'].includes(s.kind)) out.push({ at: s.start, color: color[s.kind], text: `${who(s.run)}: ${s.name}` });
  }
  return out.filter((e) => e.at >= from).sort((a, b) => a.at - b.at);
}

// ---------- data and controls ----------
let timer;
function load() {
  clearTimeout(timer);
  if (!store) return;
  let wait = 5000;
  if (!document.hidden) {
    const data = store.read(Number($('hours').value));
    if (data.denied) return signOut(data.error);
    model = buildModel(data);
    plan = assignColumns(model, COLUMNS);
    if (!started || mode === 'live') from = data.from;
    to = data.now;
    events = makeEvents();
    shown = '';
    set('repo', data.repo);
    document.title = `${data.repo} pipeline`;
    if (!started && model.runs.length && !data.loading) {
      started = true;
      t = from;
    }
    set('note', data.loading && !started ? `Loading from GitHub, ${data.loading} runs to go` : data.error || (data.cut ? 'GitHub lists only the newest 1000 runs' : mode === 'live' ? 'about a minute behind' : ''));
    if (data.loading) wait = 1500;
  }
  timer = setTimeout(load, wait);
}
function setPlaying(on) {
  playing = on;
  $('play').textContent = on ? 'Pause' : 'Play';
  $('play').setAttribute('aria-label', on ? 'Pause' : 'Play');
}
function setMode(m) {
  mode = m;
  balls = [];
  $('live').setAttribute('aria-pressed', m === 'live');
  $('replay').setAttribute('aria-pressed', m === 'replay');
  $('play').disabled = $('speed').disabled = m === 'live';
}
$('live').onclick = () => { setMode('live'); load(); };
$('replay').onclick = () => { setMode('replay'); t = from; setPlaying(true); };
$('play').onclick = () => { if (!playing && t >= to) t = from; setPlaying(!playing); };
$('hours').onchange = () => { started = false; load(); };
$('scrub').oninput = (e) => {
  if (mode === 'live') setMode('replay');
  started = true;
  balls = [];
  t = from + (Number(e.target.value) / 1000) * (to - from);
};
canvas.onclick = (e) => {
  const dpr = devicePixelRatio || 1;
  const x = (e.offsetX * dpr - view.dx) / view.scale;
  const y = (e.offsetY * dpr - view.dy) / view.scale;
  const c = Math.floor((x - LANE_X) / (LANE_W + LANE_GAP));
  selected = y > LANE_Y && y < BUS_LOW && c >= 0 && c < COLUMNS ? columnsAt(plan, COLUMNS, t)[c] : null;
};
$('legend').append(
  ...KINDS.map((k) => [k.color, k.name]).concat([[RED, 'Failed'], [LAMP.working, 'Lamp: working'], [LAMP.waiting, 'Lamp: waiting'], [LAMP.done, 'Lamp: done']]).map(([c, name]) => {
    const dot = el('i');
    dot.style.background = c;
    return el('div', {}, dot, name);
  }),
);

// ---------- sign-in: the token stays in this browser ----------
const KEYS = { repo: 'pipeline-view.repo', token: 'pipeline-view.token', jobs: 'pipeline-view.jobs' };
const cache = {
  load() {
    try {
      return JSON.parse(localStorage.getItem(KEYS.jobs)) || {};
    } catch {
      return {};
    }
  },
  save(jobs) {
    try {
      localStorage.setItem(KEYS.jobs, JSON.stringify(jobs));
    } catch { /* storage is full: finished runs are asked for again next time */ }
  },
};
function signIn(repo, token) {
  $('signin').hidden = true;
  store?.stop();
  store = createStore({ repo, get: github(token), cache });
  load();
}
function signOut(message = '') {
  store?.stop();
  store = null;
  for (const k of [KEYS.token, KEYS.jobs]) localStorage.removeItem(k);
  model = { runs: [], lanes: new Map(), steps: [] };
  plan = { changes: [], hidden: [] };
  events = [];
  balls = [];
  selected = null;
  started = false;
  shown = '';
  set('repo', 'Pipeline view');
  document.title = 'Pipeline view';
  set('note', '');
  set('signin-error', message);
  $('f-token').value = '';
  $('f-repo').value = localStorage.getItem(KEYS.repo) || '';
  $('signin').hidden = false;
}
$('signin').onsubmit = (e) => {
  e.preventDefault();
  const repo = $('f-repo').value.trim();
  const token = $('f-token').value.trim();
  localStorage.setItem(KEYS.repo, repo);
  localStorage.setItem(KEYS.token, token);
  $('f-token').value = '';
  signIn(repo, token);
};
$('forget').onclick = () => {
  localStorage.removeItem(KEYS.repo);
  signOut();
};
// "Forget" in one tab ends the others too.
addEventListener('storage', (e) => {
  if (store && (e.key === null || (e.key === KEYS.token && !e.newValue))) signOut();
});
document.addEventListener('visibilitychange', load);

setPlaying(playing);
if (localStorage.getItem(KEYS.token)) signIn(localStorage.getItem(KEYS.repo), localStorage.getItem(KEYS.token));
else signOut();
requestAnimationFrame(frame);
