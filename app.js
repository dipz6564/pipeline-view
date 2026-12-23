import { STATIONS, KINDS, buildModel, assignColumns, columnsAt, stateAt, failed } from './model.js';
import { groupings, boardColumns } from './board.js';
import { createStore, github } from './store.js';

const $ = (id) => document.getElementById(id);
const ROWS = 10;
const LIVE_DELAY = 60_000; // GitHub is asked every 45 s, so live shows a moment that is already known
const SLIDE = 700; // ms for a new bead to reach its place on the thread
const PULSE = 1600; // ms the ring around a failed bead lasts
const SHOWN = 60; // cards in a board column before "Show all"
const INK = '#1b2340', MUTED = '#56607a', RED = '#c4161c', GROOVE = '#c3ccd7', RIM = '#a4b0bf', LIT = '#f6f8fb', THREAD = '#7b7468';
const color = Object.fromEntries(KINDS.map((k) => [k.key, k.color]));
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

const EMPTY = { runs: [], lanes: new Map(), steps: [], pipeline: true, stations: STATIONS, control: [] };
let model = EMPTY;
let data = null;
let strings = new Map(); // run -> its steps in order
let plan = { changes: [], hidden: [] };
let events = [];
let from = Date.now() - 86_400_000;
let to = Date.now();
let t = from;
let view = 'runs';
let mode = 'replay';
let playing = !calm;
let started = false;
let selected = null;
let born = new Map(); // step id -> when its bead appeared on screen
let pulses = new Map(); // step id -> when it failed on screen
let store = null;
let shownRepo = ''; // what this tab shows; another tab may show, and store, a different one
const stores = new Map(); // repository -> its store, so switching back is instant and asks nothing twice
let limit = { until: 0, message: '' };

// ---------- layout, in board units ----------
const W = 1240, H = 800;
const EDGE = 12, LABEL = 250, ROW_Y = 46, ROW_H = 61, CONTROL_Y = 694, BEAD = 14;
const stationW = () => (W - EDGE - LABEL) / Math.max(1, model.stations.length);
const controlW = () => (W - EDGE * 2) / Math.max(1, model.control.length);

// ---------- drawing ----------
const canvas = $('board');
const g = canvas.getContext('2d');
let screen = { scale: 1, dx: 0, dy: 0 };
const FONT = 'Bahnschrift, "DIN Alternate", "Roboto Condensed", system-ui, sans-serif';
const fitted = new Map();
function fit(s, size, bold, width) {
  const key = `${size}|${bold}|${width}|${s}`;
  if (!fitted.has(key)) {
    if (fitted.size > 4000) fitted.clear();
    let out = s;
    if (g.measureText(out).width > width) {
      while (out && g.measureText(`${out}…`).width > width) out = out.slice(0, -1);
      out = `${out.trimEnd()}…`;
    }
    fitted.set(key, out);
  }
  return fitted.get(key);
}
function text(s, x, y, size, fill, width, bold = false, align = 'left') {
  g.font = `${bold ? 600 : 400} ${size}px ${FONT}`;
  g.fillStyle = fill;
  g.textAlign = align;
  g.fillText(width ? fit(s, size, bold, width) : s, x, y);
}
// Two lines at most, broken between words.
function lines(s, x, y, size, fill, width) {
  g.font = `400 ${size}px ${FONT}`;
  let first = '';
  const words = s.split(' ');
  while (words.length && g.measureText(`${first} ${words[0]}`).width <= width) first = `${first} ${words.shift()}`.trim();
  if (!first) return text(s, x, y, size, fill, width);
  text(first, x, y, size, fill);
  if (words.length) text(words.join(' '), x, y + size + 3, size, fill, width);
}

// A bead is as long as its step took: a few seconds make a seed, half an hour a long tube.
const beadLength = (seconds) => 5 + 6 * Math.log2(1 + Math.max(0, seconds) / 12);
let beads = new Map(); // color -> boxes, drawn together at the end of a frame
let rings = [];
function thread(run, x, y, width, start, clock) {
  const steps = (strings.get(run) || []).filter((s) => s.start <= t);
  const lengths = steps.map((s) => beadLength((Math.min(s.end, t) - s.start) / 1000));
  const total = lengths.reduce((a, b) => a + b, 0);
  const squeeze = Math.min(1, width / total);
  let at = x;
  steps.forEach((s, i) => {
    const w = lengths[i] * squeeze;
    const age = born.has(s.id) ? (clock - born.get(s.id)) / SLIDE : 1;
    const px = age < 1 ? start + (at - start) * (1 - (1 - age) ** 3) : at;
    const c = s.failed && s.end <= t ? RED : color[s.kind];
    if (!beads.has(c)) beads.set(c, []);
    beads.get(c).push([px, y - BEAD / 2, Math.max(0.8, w - 0.8 * squeeze), BEAD]);
    if (pulses.has(s.id)) rings.push([px + w / 2, y, (clock - pulses.get(s.id)) / PULSE]);
    at += w;
  });
  return at;
}
function drawBeads() {
  for (const [c, boxes] of beads) {
    g.beginPath();
    for (const [x, y, w, h] of boxes) g.roundRect(x, y, w, h, Math.min(w / 2, 4.5));
    g.fillStyle = c;
    g.fill();
    // light on the upper side of the glass, shade on the lower
    g.beginPath();
    for (const [x, y, w] of boxes) if (w > 2.5) g.roundRect(x + 1.4, y + 2.4, w - 2.8, 2.6, 1.3);
    g.fillStyle = '#ffffffa6';
    g.fill();
    g.beginPath();
    for (const [x, y, w, h] of boxes) if (w > 2.5) g.roundRect(x + 1.2, y + h - 3, w - 2.4, 2, 1);
    g.fillStyle = '#00000038';
    g.fill();
    if (c === RED) {
      // failed beads also carry a cross, for eyes that do not tell the colors apart
      g.beginPath();
      for (const [x, y, w, h] of boxes) {
        const mx = x + w / 2, my = y + h / 2;
        g.moveTo(mx - 3.5, my - 3.5);
        g.lineTo(mx + 3.5, my + 3.5);
        g.moveTo(mx + 3.5, my - 3.5);
        g.lineTo(mx - 3.5, my + 3.5);
      }
      g.strokeStyle = '#ffffff';
      g.lineWidth = 1.8;
      g.stroke();
    }
  }
  for (const [x, y, f] of rings) {
    if (f >= 1) continue;
    g.beginPath();
    g.arc(x, y, 8 + f * 26, 0, 7);
    g.strokeStyle = RED;
    g.globalAlpha = 1 - f;
    g.lineWidth = 2.5;
    g.stroke();
    g.globalAlpha = 1;
  }
}
function groove(x, y, w, lit) {
  g.beginPath();
  g.roundRect(x, y - 11, w, 22, 11);
  g.fillStyle = lit ? LIT : GROOVE;
  g.fill();
  g.strokeStyle = lit ? INK : RIM;
  g.lineWidth = lit ? 1.3 : 0.8;
  g.stroke();
}
function needle(x, y) {
  g.beginPath();
  g.moveTo(x + 1, y - 2);
  g.lineTo(x + 20, y);
  g.lineTo(x + 1, y + 2);
  g.closePath();
  g.fillStyle = INK;
  g.fill();
}

const minutes = (msec) => (msec < 60_000 ? `${Math.max(0, Math.round(msec / 1000))} s` : msec < 5_400_000 ? `${Math.round(msec / 60_000)} min` : `${(msec / 3_600_000).toFixed(1)} h`);

// What a station shows at time t: the run that is working, else the latest one.
function current(runs) {
  const begun = runs.filter((r) => r.start <= t);
  const going = begun.filter((r) => t < r.end);
  const run = going.find((r) => stateAt(r, t) === 'working') || going.at(-1) || begun.filter((r) => r.conclusion !== 'cancelled').at(-1) || begun.at(-1);
  return { run, state: run ? stateAt(run, t) : 'none', count: begun.length, going: going.length };
}
function station(x, y, w, now, start, active, clock) {
  const { run, state, count, going } = now;
  if (!run) return;
  const busy = state === 'working' || state === 'waiting';
  const said = busy ? (state === 'waiting' ? `waiting ${minutes(t - run.start)}` : minutes(t - run.start)) : state === 'done' ? minutes(run.end - run.start) : state;
  const more = going > 1 ? `${going} at once` : count > 1 ? `${count} runs` : '';
  text(said, x + 8, y - 16, 11.5, state === 'failed' ? RED : busy ? INK : MUTED, w - 12, busy || state === 'failed');
  const room = w - 26 - g.measureText(said).width;
  if (more && g.measureText(more).width < room) text(more, x + w - 8, y - 16, 11, MUTED, 0, false, 'right');
  const end = thread(run, x + 8, y, w - (state === 'working' ? 36 : 16), start, clock);
  if (state === 'working') needle(end, y);
  const step = active.filter((s) => s.run === run).at(-1);
  if (step) text(step.name, x + 8, y + 23, 11.5, INK, w - 14);
}

function draw(clock) {
  const dpr = devicePixelRatio || 1;
  const { clientWidth: cw, clientHeight: ch } = canvas;
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }
  const scale = Math.min(cw / W, ch / H) * dpr;
  screen = { scale, dx: (canvas.width - W * scale) / 2, dy: (canvas.height - H * scale) / 2 };
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, canvas.width, canvas.height);
  g.setTransform(scale, 0, 0, scale, screen.dx, screen.dy);
  beads = new Map();
  rings = [];
  const active = model.steps.filter((s) => s.start <= t && t < s.end);
  const sw = stationW();

  model.stations.forEach((s, i) => text(s.name, LABEL + i * sw + 6, 26, 15, INK, sw - 10, true));
  const hidden = plan.hidden.filter((r) => r.start <= t && t < r.end).length;
  if (hidden) text(`${hidden} more running than fit here`, EDGE, 26, 12.5, RED);

  columnsAt(plan, ROWS, t).forEach((key, row) => {
    const top = ROW_Y + row * ROW_H;
    const y = top + 32;
    const lane = key && model.lanes.get(key);
    if (lane && key === selected) {
      g.beginPath();
      g.roundRect(4, top + 2, W - 8, ROW_H - 3, 10);
      g.fillStyle = '#ffffff8c';
      g.fill();
    }
    const cells = model.stations.map((s) => (lane ? current(lane.runs.filter((r) => r.station === s.key)) : { state: 'none' }));
    cells.forEach((c, i) => groove(LABEL + i * sw + 2, y, sw - 6, c.state === 'working' || c.state === 'waiting'));
    if (!lane) return;
    const reached = cells.findLastIndex((c) => c.run);
    if (reached >= 0) {
      g.beginPath();
      g.moveTo(LABEL - 14, y);
      g.lineTo(LABEL + reached * sw + 10, y);
      g.strokeStyle = THREAD;
      g.lineWidth = 1.6;
      g.stroke();
      g.beginPath();
      g.arc(LABEL - 15, y, 3, 0, 7);
      g.fillStyle = THREAD;
      g.fill();
    }
    text(lane.key, EDGE, top + 19, 16, INK, LABEL - 40, true);
    lines(lane.title || (lane.key.startsWith('#') ? 'No pull request yet' : ''), EDGE, top + 35, 12, MUTED, LABEL - 40);
    cells.forEach((c, i) => station(LABEL + i * sw + 2, y, sw - 6, c, LABEL - 15, active, clock));
  });

  const kw = controlW();
  if (model.control.length) text('Runs that belong to no single issue or pull request', EDGE, CONTROL_Y, 12.5, MUTED);
  model.control.forEach((s, i) => {
    const x = EDGE + i * kw;
    const now = current(model.runs.filter((r) => !r.lane && r.station === s.key));
    text(s.name, x + 6, CONTROL_Y + 24, 14, INK, kw - 16, true);
    groove(x, CONTROL_Y + 62, kw - 10, now.state === 'working' || now.state === 'waiting');
    station(x, CONTROL_Y + 62, kw - 10, now, x, active, clock);
  });
  drawBeads();
}

// ---------- time ----------
function mark(before, after, clock) {
  if (calm) return;
  for (const s of model.steps) {
    if (s.start > after) break;
    if (s.start > before) born.set(s.id, clock);
    if (s.failed && s.end > before && s.end <= after) pulses.set(s.id, clock);
  }
  for (const [id, at] of born) if (clock - at > SLIDE) born.delete(id);
  for (const [id, at] of pulses) if (clock - at > PULSE) pulses.delete(id);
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
  if (view === 'runs') {
    const before = t;
    if (mode === 'live') t = Date.now() - LIVE_DELAY;
    else if (playing && started) {
      t = Math.min(to, t + passed * Number($('speed').value));
      skipQuiet();
      if (t >= to) setPlaying(false);
    }
    if (t > before && t - before < 600_000) mark(before, t, clock);
    draw(clock);
    if (clock - lastPanel > 200) {
      lastPanel = clock;
      panel();
    }
  }
  requestAnimationFrame(frame);
}

// ---------- text beside the threads ----------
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
  for (const k of KINDS) {
    let now = 0, done = 0, bad = 0;
    for (const s of model.steps) {
      if (s.kind !== k.key || s.start > t) continue;
      if (t < s.end) now += 1;
      else if (s.end >= from) s.failed ? (bad += 1) : (done += 1);
    }
    set(`k-${k.key}`, `${now ? `${now} now, ` : ''}${done} done${bad ? `, ${bad} failed` : ''}`);
  }

  let n = events.findIndex((e) => e.at > t);
  if (n < 0) n = events.length;
  const lane = selected && model.lanes.get(selected);
  const stamp = `${n}/${events.length}/${selected}/${lane ? lane.runs.map((r) => stateAt(r, t)) : ''}`;
  if (stamp === shown) return;
  shown = stamp;
  $('feed').replaceChildren(...events.slice(Math.max(0, n - 40), n).reverse().map((e) => {
    const bead = el('i', { className: 'bead' });
    bead.style.background = e.color;
    return el('li', {}, bead, el('span', {}, el('time', { textContent: hm(e.at) }), ` ${e.text}`));
  }));
  if (!lane) {
    $('detail').replaceChildren(el('p', { textContent: 'Each thread is one issue or pull request. Each bead is a real step of a GitHub run, and the longer the bead, the longer the step took. Click a thread to list its runs.' }));
    return;
  }
  $('detail').replaceChildren(
    el('h2', { textContent: lane.key }),
    el('p', { textContent: lane.pr ? `PR ${lane.pr.number}: ${lane.title}` : lane.title || (lane.key.startsWith('#') ? 'No pull request yet' : 'Runs on this branch') }),
    el('ul', {}, ...lane.runs.filter((r) => r.start <= t).slice(-12).reverse().map((r) => el('li', {}, `${hm(r.start)} `, el('a', { href: r.url, target: '_blank', rel: 'noreferrer', textContent: r.stationName }), ` ${stateAt(r, t)}`))),
  );
}
function makeEvents() {
  const who = (r) => (r.lane ? `${r.lane} ${r.stationName}` : r.stationName);
  const out = [];
  for (const r of model.runs) {
    out.push({ at: r.start, color: '#ffffff', text: `${who(r)}: started` });
    if (Number.isFinite(r.end)) out.push({ at: r.end, color: failed(r.conclusion) ? RED : INK, text: `${who(r)}: ${{ success: 'done', failure: 'failed' }[r.conclusion] || r.conclusion}` });
  }
  for (const s of model.steps) {
    if (s.failed) out.push({ at: s.end, color: RED, text: `${who(s.run)}: "${s.name}" failed` });
    else if (['claude', 'build', 'test'].includes(s.kind)) out.push({ at: s.start, color: color[s.kind], text: `${who(s.run)}: ${s.name}` });
  }
  return out.filter((e) => e.at >= from).sort((a, b) => a.at - b.at);
}

// ---------- the board: issues, pull requests, runs or runners in columns ----------
const ago = (x) => {
  const m = Math.max(0, Date.now() - x) / 60_000;
  return m < 1 ? 'just now' : m < 60 ? `${Math.round(m)} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};
const expanded = new Set();
let drawn = '';
function drawBoard() {
  if (view !== 'board' || !data) return;
  if (data.loading && !model.runs.length) return; // the runs decide which groupings there are
  const choices = groupings(model.pipeline);
  if ([...$('by').options].map((o) => o.value).join() !== choices.join()) {
    const wanted = localStorage.getItem(KEYS.by);
    $('by').replaceChildren(...choices.map((c) => el('option', { value: c, textContent: c })));
    $('by').value = choices.includes(wanted) ? wanted : choices[0];
  }
  const by = $('by').value;
  const fromRuns = by === 'Workflow' || by === 'Machine';
  $('hours-label').hidden = !fromRuns;
  set('board-note', !fromRuns && data.itemsError ? data.itemsError : NOTES[by]);
  const columns = boardColumns(by, data, model).map((c) => {
    const all = expanded.has(`${by}/${c.name}`);
    return { ...c, total: c.cards.length, cards: (all ? c.cards : c.cards.slice(0, SHOWN)).map((k) => ({ ...k, when: `${k.note} ${ago(k.at)}`.trim() })) };
  });
  const stamp = JSON.stringify([by, columns]);
  if (stamp === drawn) return;
  drawn = stamp;
  const box = $('columns');
  const left = box.scrollLeft;
  const tops = Object.fromEntries([...box.children].map((c) => [c.dataset.name, c.lastChild.scrollTop]));
  const focus = box.contains(document.activeElement) ? document.activeElement.href : null;
  box.replaceChildren(...columns.map((c) => {
    const list = el('ul', {}, ...c.cards.map((k) => {
      const li = el('li', {}, el('i', { className: `bead ${k.tone.toLowerCase()}` }), el('a', { href: k.url, target: '_blank', rel: 'noreferrer' },
        el('span', { className: 'top' }, el('b', { textContent: k.id }), el('span', { textContent: k.tone === 'Done' || k.tone === 'Waiting' ? '' : k.tone })),
        el('span', { className: 'title', textContent: k.title }), el('span', { className: 'when', textContent: k.when })));
      return li;
    }));
    if (c.total > c.cards.length) {
      list.append(el('li', { className: 'more' }, el('button', { type: 'button', textContent: `Show all ${c.total}`, onclick: () => { expanded.add(`${by}/${c.name}`); drawBoard(); } })));
    }
    const section = el('section', { className: c.total ? '' : 'empty' }, el('h2', {}, c.name, el('span', { textContent: ` ${c.total}` })), list);
    section.dataset.name = c.name;
    return section;
  }));
  box.scrollLeft = left;
  for (const c of box.children) c.lastChild.scrollTop = tops[c.dataset.name] || 0;
  if (focus) [...box.querySelectorAll('a')].find((a) => a.href === focus)?.focus({ preventScroll: true });
}
const NOTES = {
  Stage: 'Worked out from labels, pull requests and runs. Closed items stay for 7 days.',
  State: 'Worked out from labels, pull requests and runs. Closed items stay for 7 days.',
  Status: 'In progress means a run is going, a pull request is open, or work has begun. Closed items stay for 7 days.',
  Workflow: 'Every workflow that ran in the chosen time, newest run first.',
  Machine: 'Every runner that took a job in the chosen time. An idle runner may also be switched off.',
};

// ---------- data and controls ----------
let timer;
function load() {
  clearTimeout(timer);
  if (!store) return;
  let wait = 5000;
  if (!document.hidden) {
    data = store.read(Number($('hours').value));
    if (data.denied) return signOut(data.error);
    model = buildModel(data);
    strings = new Map(model.runs.map((r) => [r, []]));
    for (const s of model.steps) {
      s.id = `${s.run.id}/${s.run.attempt}/${s.job}/${s.name}/${s.start}`;
      strings.get(s.run).push(s);
    }
    plan = assignColumns(model, ROWS);
    if (!started || mode === 'live') from = data.from;
    to = data.now;
    events = makeEvents();
    shown = '';
    if (!started && model.runs.length && !data.loading) {
      started = true;
      t = from;
    }
    drawBoard();
    const quiet = !data.loading && !model.runs.length && view === 'runs' ? 'No runs in this time. Choose a longer one.' : '';
    set('note', data.loading && !started ? `Loading from GitHub, ${data.loading} runs to go` : data.error || quiet || (data.cut && (view === 'runs' || !$('hours-label').hidden) ? 'GitHub lists only the newest 1000 runs' : mode === 'live' && view === 'runs' ? 'About a minute behind' : ''));
    if (data.loading) wait = 1500;
  }
  timer = setTimeout(load, wait);
}
function setPlaying(on) {
  playing = on;
  $('play').textContent = on ? 'Pause' : 'Play';
}
function setMode(m) {
  mode = m;
  born.clear();
  $('live').setAttribute('aria-pressed', m === 'live');
  $('replay').setAttribute('aria-pressed', m === 'replay');
  $('play').disabled = $('speed').disabled = m === 'live';
}
function setView(v) {
  view = v;
  keep(KEYS.view, v);
  document.body.dataset.view = v;
  $('v-runs').setAttribute('aria-pressed', v === 'runs');
  $('v-board').setAttribute('aria-pressed', v === 'board');
  $('hours-label').hidden = false;
  drawn = '';
  load();
}
$('v-runs').onclick = () => setView('runs');
$('v-board').onclick = () => setView('board');
$('by').onchange = () => { keep(KEYS.by, $('by').value); drawBoard(); };
$('live').onclick = () => { setMode('live'); load(); };
$('replay').onclick = () => { setMode('replay'); t = from; setPlaying(true); };
$('play').onclick = () => { if (!playing && t >= to) t = from; setPlaying(!playing); };
$('hours').onchange = () => { started = false; load(); };
$('scrub').oninput = (e) => {
  if (mode === 'live') setMode('replay');
  started = true;
  born.clear();
  t = from + (Number(e.target.value) / 1000) * (to - from);
};
canvas.onclick = (e) => {
  const y = (e.offsetY * (devicePixelRatio || 1) - screen.dy) / screen.scale;
  const row = Math.floor((y - ROW_Y) / ROW_H);
  selected = row >= 0 && row < ROWS ? columnsAt(plan, ROWS, t)[row] : null;
};
$('legend').append(...[...KINDS, { key: '', name: 'Failed step', color: RED }].map((k) => {
  const bead = el('i', { className: k.key ? 'bead long' : 'bead long failed' });
  if (k.key) bead.style.background = k.color;
  return el('li', {}, bead, k.name, el('span', { id: `k-${k.key}` }));
}));

// ---------- sign-in and repositories: both stay in this browser ----------
const KEYS = { repo: 'pipeline-view.repo', repos: 'pipeline-view.repos', token: 'pipeline-view.token', jobs: 'pipeline-view.jobs2', view: 'pipeline-view.view', by: 'pipeline-view.by' };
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
// Choices matter more than the saved runs, so those make room when the storage is full.
function keep(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    localStorage.removeItem(KEYS.jobs);
    localStorage.setItem(key, value);
  }
}
function repoList() {
  let list = [];
  try {
    list = JSON.parse(localStorage.getItem(KEYS.repos)) || [];
  } catch { /* unreadable: start again from the current one */ }
  return shownRepo && !list.includes(shownRepo) ? [...list, shownRepo] : list;
}
function saveRepos(list) {
  keep(KEYS.repos, JSON.stringify(list));
  $('repo').replaceChildren(...list.map((r) => el('option', { value: r, textContent: r.split('/')[1], title: r })), el('option', { value: '', textContent: 'Add or remove…' }));
  $('repo').value = shownRepo;
  $('repo-list').replaceChildren(...list.map((r) => el('li', {}, r, el('button', { type: 'button', textContent: 'Remove', ariaLabel: `Remove ${r}`, disabled: list.length === 1, onclick: () => {
    const rest = repoList().filter((x) => x !== r);
    if (!rest.length) return saveRepos(repoList()); // another tab removed the others
    stores.get(r)?.stop();
    stores.delete(r);
    const current = shownRepo === r;
    if (current) shownRepo = rest[0];
    saveRepos(rest);
    if (current) open(rest[0]);
  } }))));
}
function reset() {
  store = null;
  data = null;
  model = EMPTY;
  strings = new Map();
  plan = { changes: [], hidden: [] };
  events = [];
  born.clear();
  pulses.clear();
  expanded.clear();
  selected = null;
  started = false;
  shown = drawn = '';
  $('columns').replaceChildren();
  set('note', '');
}
function open(repo) {
  reset();
  shownRepo = repo;
  keep(KEYS.repo, repo);
  saveRepos(repoList());
  document.title = `${repo.split('/')[1]} pipeline`;
  $('signin').hidden = true;
  if (!stores.has(repo)) stores.set(repo, createStore({ repo, get: github(localStorage.getItem(KEYS.token)), cache, limit }));
  store = stores.get(repo);
  store.reopen();
  load();
}
function signOut(message = '') {
  reset();
  for (const s of stores.values()) s.stop();
  stores.clear();
  limit = { until: 0, message: '' };
  shownRepo = '';
  for (const k of [KEYS.token, KEYS.jobs]) localStorage.removeItem(k);
  document.title = 'Pipeline view';
  set('signin-error', message);
  $('f-token').value = '';
  $('f-repo').value = localStorage.getItem(KEYS.repo) || '';
  if ($('repos').open) $('repos').close();
  $('signin').hidden = false;
}
$('repo').onchange = () => {
  if ($('repo').value) return open($('repo').value);
  saveRepos(repoList());
  $('repos').showModal();
};
$('repos-close').onclick = () => $('repos').close();
$('add').onsubmit = (e) => {
  e.preventDefault();
  const repo = $('f-add').value.trim();
  $('f-add').value = '';
  $('repos').close();
  open(repo);
};
$('signin').onsubmit = (e) => {
  e.preventDefault();
  keep(KEYS.token, $('f-token').value.trim());
  $('f-token').value = '';
  open($('f-repo').value.trim());
};
$('forget').onclick = () => {
  for (const k of [KEYS.repo, KEYS.repos, KEYS.view, KEYS.by]) localStorage.removeItem(k);
  signOut();
};
// Signing out in one tab ends the others too.
addEventListener('storage', (e) => {
  if (store && (e.key === null || (e.key === KEYS.token && !e.newValue))) signOut();
});
document.addEventListener('visibilitychange', load);

localStorage.removeItem('pipeline-view.jobs'); // the first version's saved runs, without runner names
setPlaying(playing);
if (localStorage.getItem(KEYS.token) && localStorage.getItem(KEYS.repo)) open(localStorage.getItem(KEYS.repo));
else signOut();
setView(localStorage.getItem(KEYS.view) === 'board' ? 'board' : 'runs');
requestAnimationFrame(frame);
