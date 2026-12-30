import { STATIONS, KINDS, buildModel, assignColumns, columnsAt, stateAt, failed } from './model.js';
import { EVERYTHING, VIEWS, groupings, boardColumns, currentMilestone, laneUrl } from './board.js';
import { createOrbit } from './orbit.js';
import { createStore, github } from './store.js';

const $ = (id) => document.getElementById(id);
const ROWS = 8; // rows in view; more running ones are below, to scroll to
const LIVE_DELAY = 60_000; // GitHub is asked every 45 s, so live shows a moment that is already known
const FLIGHT = 1000; // ms on screen for one light from a stage to what its step uses
const EVERY = 320; // ms between the lights of a step that is still running
const GLOW = 1100; // ms a stage stays lit after its step, so quick steps can be seen in a fast replay
const MAX_LIGHTS = 260;
const SHOWN = 12; // quiet items in a board column before "Show more"
const BG = '#0f1118', TEXT = '#eef0f7', MUTED = '#9198ad', FAINT = '#2b3042', CARD = '#171a24', ACCENT = '#7d8cff', RED = '#ff5c6c', GREEN = '#3ddba0';
const color = Object.fromEntries(KINDS.map((k) => [k.key, k.color]));
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

const EMPTY = { runs: [], lanes: new Map(), steps: [], pipeline: true, stations: STATIONS, control: [] };
let model = EMPTY;
let data = null;
let plan = { changes: [] };
let events = [];
let from = Date.now() - 86_400_000;
let to = Date.now();
let t = from;
let view = 'runs';
let mode = 'live';
let playing = !calm;
let started = false;
let loaded = false; // this repository and time have been read completely once
let selected = null;
let lights = []; // { step, at }: lights on their way
const lit = new Map(); // stage or tool -> { step, at, bad }: the last step seen there
const sent = new Map(); // step -> when its last light left
let store = null;
let shownRepo = ''; // what this tab shows; another tab may show, and store, a different one
const stores = new Map(); // repository -> its store, so switching back is instant and asks nothing twice
let limit = { until: 0, message: '' };

// ---------- layout, in CSS pixels: rows of work on top, what the steps use in the middle, shared work below ----------
const EDGE = 20, ROW_Y = 42, GAP = 14, TOOL_H = 60, CONTROL_H = 52;
let L = { w: 0, h: 0, label: 0, row: 60, stage: 0, tool: 0, toolsY: 0, control: 0, controlY: 0, end: 0 };
function layout(w, h) {
  const label = Math.min(260, Math.max(180, w * 0.18));
  const controlY = h - 16 - CONTROL_H;
  const toolsY = (model.control.length ? controlY - 38 : h - 16) - TOOL_H;
  const end = toolsY - 46;
  const across = w - EDGE * 2 + GAP;
  L = { w, h, label, controlY, toolsY, end, row: (end - ROW_Y) / ROWS, stage: (w - EDGE - label) / Math.max(1, model.stations.length), tool: across / KINDS.length, control: across / Math.max(1, model.control.length) };
}
const toolX = (i) => EDGE + i * L.tool;
const controlX = (i) => EDGE + i * L.control;

// ---------- drawing ----------
const canvas = $('board');
const scroller = $('rows'); // lies over the rows: the canvas draws them where it is scrolled to
let scrolled = 0;
const g = canvas.getContext('2d');
let hover = -1;
let mouse = null; // where it last was over the sheet
let ratio = 1;
const FONT = '"Segoe UI Variable Text", system-ui, sans-serif';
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
  const out = width ? fit(s, size, bold, width) : s;
  g.fillText(out, x, y);
  return [x, y, g.measureText(out).width, size];
}
// Two lines at most, broken between words.
function lines(s, x, y, size, fill, width, bold = false) {
  g.font = `${bold ? 600 : 400} ${size}px ${FONT}`;
  let first = '';
  const words = s.split(' ');
  while (words.length && g.measureText(`${first} ${words[0]}`).width <= width) first = `${first} ${words.shift()}`.trim();
  if (!first) return [text(s, x, y, size, fill, width, bold)];
  const drawnAt = [text(first, x, y, size, fill, 0, bold)];
  if (words.length) drawnAt.push(text(words.join(' '), x, y + size + 3, size, fill, width, bold));
  return drawnAt;
}
function dot(x, y, r, fill) {
  g.beginPath();
  g.arc(x, y, r, 0, 7);
  g.fillStyle = fill;
  g.fill();
}
function panelBox(x, y, w, h, tint, strength) {
  g.beginPath();
  g.roundRect(x, y, w, h, 12);
  g.fillStyle = CARD;
  if (strength) {
    g.shadowColor = tint;
    g.shadowBlur = 22 * strength * ratio;
  }
  g.fill();
  g.shadowBlur = 0;
  if (strength) {
    const wash = g.createLinearGradient(x, y, x + w, y + h);
    wash.addColorStop(0, `${tint}55`);
    wash.addColorStop(1, `${tint}14`);
    g.fillStyle = wash;
    g.fill();
  }
  g.strokeStyle = strength ? tint : '#262b3b';
  g.lineWidth = strength ? 1.5 : 1;
  g.stroke();
}
const ICONS = Object.fromEntries(Object.entries({
  claude: 'M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4',
  build: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9',
  test: 'M4.5 12.5l5 5L19.5 7',
  git: 'M9.5 5.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0M9.5 18.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0M19.5 5.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0M7 8v8M17 8c0 5-10 3-10 8',
  files: 'M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  github: 'M4 5h16v11H11l-5 4v-4H4z',
  runner: 'M4 5h16v6H4zM4 13h16v6H4zM8 8h.01M8 16h.01',
}).map(([k, d]) => [k, new Path2D(d)]));
function icon(kind, x, y, size, stroke) {
  g.save();
  g.translate(x - size / 2, y - size / 2);
  g.scale(size / 24, size / 24);
  g.strokeStyle = stroke;
  g.lineWidth = 2;
  g.lineCap = g.lineJoin = 'round';
  g.stroke(ICONS[kind]);
  g.restore();
}

const minutes = (msec) => (msec < 60_000 ? `${Math.max(0, Math.round(msec / 1000))} s` : msec < 5_400_000 ? `${Math.round(msec / 60_000)} min` : `${(msec / 3_600_000).toFixed(1)} h`);
const who = (r) => (r.lane ? `${r.lane} ${r.stationName}` : r.stationName);
const place = (r) => `${r.lane || ''}/${r.station}`;
// The log of the job a step belongs to, else its run.
const stepUrl = (run, step) => run.jobs.find((j) => j.name === step?.job)?.url || run.url;
const pageOf = (lane) => (data ? laneUrl(data.repo, lane) : '');

// ---------- links over the picture: real ones, so they open, copy and take focus like those on the board ----------
let spots = []; // what the last picture drew that has a page
// `words` are the pieces of text that are the link, as [left, baseline, width, size]. Only they take a click.
// Those of a row are in the scroller, so that they move, and are reached, with it.
const spot = (key, url, label, words, inRow = false) => {
  const shown = words.filter(([, , wide]) => wide > 0);
  if (!url || !shown.length) return;
  const x = Math.round(Math.min(...shown.map(([left]) => left)));
  const y = Math.round(Math.min(...shown.map(([, base, , size]) => base - size)));
  const pieces = shown.map(([left, base, wide, size]) => [left - x, base - size - y, wide, size + 4].map(Math.round));
  const w = Math.max(...pieces.map(([left, , wide]) => left + wide));
  const h = Math.max(...pieces.map(([, top, , tall]) => top + tall));
  spots.push({ key, url, label, box: [x, inRow ? Math.round(y - ROW_Y + scrolled) : y, w, h], pieces, inRow });
};
const links = new Map(); // key -> its link, changed in place so that focus and a click are not lost
// The links of the rows stand in the order they are drawn, so that Tab goes down the rows. The one with focus stays
// where it is, as moving it would drop the focus; the others are put around it.
function keepOrder(row) {
  const held = Math.max(0, row.indexOf(document.activeElement));
  for (let i = held - 1; i >= 0; i--) if (row[i].nextElementSibling !== row[i + 1]) row[i + 1].before(row[i]);
  for (let i = held + 1; i < row.length; i++) if (row[i].previousElementSibling !== row[i - 1]) row[i - 1].after(row[i]);
}
function placeLinks() {
  const layer = $('links');
  const kept = new Set();
  for (const s of spots) {
    let a = links.get(s.key);
    if (!a) {
      a = document.createElement('a');
      a.target = '_blank';
      a.rel = 'noreferrer';
      links.set(s.key, a);
      (s.inRow ? scroller : layer).append(a);
    }
    kept.add(s.key);
    if (a.getAttribute('href') !== s.url) a.href = s.url;
    if (a.title !== s.label) { a.title = s.label; a.ariaLabel = s.label; }
    const at = s.box.join();
    if (a.dataset.at !== at) {
      a.dataset.at = at;
      [a.style.left, a.style.top, a.style.width, a.style.height] = s.box.map((v) => `${v}px`);
    }
    const words = s.pieces.join(';');
    if (a.dataset.words !== words) {
      a.dataset.words = words;
      a.replaceChildren(...s.pieces.map(([left, top, wide, tall]) => {
        const piece = document.createElement('i');
        Object.assign(piece.style, { left: `${left}px`, top: `${top}px`, width: `${wide}px`, height: `${tall}px` });
        return piece;
      }));
    }
  }
  for (const [key, a] of links) if (!kept.has(key)) { a.remove(); links.delete(key); }
  keepOrder(spots.filter((s) => s.inRow).map((s) => links.get(s.key)));
}

// What a station shows at time t: the run that is working, else the latest one.
function current(runs) {
  const begun = runs.filter((r) => r.start <= t);
  const going = begun.filter((r) => t < r.end);
  const run = going.find((r) => stateAt(r, t) === 'working') || going.at(-1) || begun.filter((r) => r.conclusion !== 'cancelled').at(-1) || begun.at(-1);
  return { run, state: run ? stateAt(run, t) : 'none', count: begun.length, going: going.length };
}
// How brightly a place shines, and for which step: fully while a step runs there, then fading.
function light(key, step, clock) {
  const last = lit.get(key);
  if (!last?.bad || clock - last.at > GLOW) lit.set(key, { step, at: clock }); // a failure stays visible for a moment
}
function shine(key, clock, step) {
  const last = lit.get(key);
  const f = last ? 1 - (clock - last.at) / GLOW : 0;
  if (step && !(last?.bad && f > 0)) return { step, tint: color[step.kind], f: 1 };
  return f > 0 ? { step: last.step, tint: last.bad ? RED : color[last.step.kind], f, bad: last.bad } : null;
}

// The way from a stage to the tool its step uses, as points close together.
function wayOf(run, kind, rows) {
  const tx = toolX(KINDS.findIndex((k) => k.key === kind)) + (L.tool - GAP) / 2;
  const points = [];
  const curve = (x0, y0, x1, y1) => {
    const mid = (y0 + y1) / 2;
    for (let i = 0; i <= 24; i++) {
      const f = i / 24, e = 1 - f;
      points.push([e ** 3 * x0 + 3 * e * e * f * x0 + 3 * e * f * f * x1 + f ** 3 * x1, e ** 3 * y0 + 3 * e * e * f * mid + 3 * e * f * f * mid + f ** 3 * y1]);
    }
  };
  if (run.lane) {
    const row = rows.indexOf(run.lane);
    if (row < 0) return null;
    const x = L.label + (model.stations.findIndex((s) => s.key === run.station) + 1) * L.stage - GAP;
    const y = ROW_Y + (row + 0.5) * L.row - scrolled, gx = x + GAP / 2;
    // From a row that is scrolled out of view the light comes from that edge.
    if (y > ROW_Y && y < L.end) points.push([x, y], [gx - 2, y + 1.5], [gx, y + 7]);
    else if (y <= ROW_Y) points.push([gx, ROW_Y]);
    curve(gx, L.end, tx, L.toolsY);
  } else {
    curve(controlX(model.control.findIndex((s) => s.key === run.station)) + (L.control - GAP) / 2, L.controlY, tx, L.toolsY + TOOL_H);
  }
  let total = 0;
  const far = points.map((p, i) => (total += i ? Math.hypot(p[0] - points[i - 1][0], p[1] - points[i - 1][1]) : 0));
  const at = (d) => {
    if (d <= 0) return points[0];
    const i = far.findIndex((x) => x >= d);
    if (i < 1) return points.at(-1);
    const f = (d - far[i - 1]) / (far[i] - far[i - 1] || 1);
    return [points[i - 1][0] + (points[i][0] - points[i - 1][0]) * f, points[i - 1][1] + (points[i][1] - points[i - 1][1]) * f];
  };
  return { points, total, at };
}
const sprites = {};
function sprite(tint) {
  if (sprites[tint]) return sprites[tint];
  const s = document.createElement('canvas');
  s.width = s.height = 64;
  const c = s.getContext('2d');
  const fade = c.createRadialGradient(32, 32, 0, 32, 32, 32);
  fade.addColorStop(0, '#ffffff');
  fade.addColorStop(0.2, tint);
  fade.addColorStop(0.45, `${tint}44`);
  fade.addColorStop(1, `${tint}00`);
  c.fillStyle = fade;
  c.fillRect(0, 0, 64, 64);
  return (sprites[tint] = s);
}
function drawFlow(active, rows, clock) {
  g.lineCap = g.lineJoin = 'round';
  for (const s of active) {
    const way = wayOf(s.run, s.kind, rows);
    if (!way) continue;
    g.beginPath();
    way.points.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.strokeStyle = `${color[s.kind]}66`;
    g.lineWidth = 1.5;
    g.stroke();
    if (!calm && clock - (sent.get(s) ?? -Infinity) > EVERY) {
      sent.set(s, clock);
      if (lights.length < MAX_LIGHTS) lights.push({ step: s, at: clock });
    }
  }
  lights = lights.filter((l) => clock - l.at < FLIGHT);
  for (const l of lights) {
    const way = wayOf(l.step.run, l.step.kind, rows);
    if (!way) continue;
    const f = Math.max(0, (clock - l.at) / FLIGHT);
    const head = way.total * f * (2 - f);
    const tint = color[l.step.kind];
    g.strokeStyle = tint;
    g.lineWidth = 3;
    for (let i = 0; i < 8; i++) {
      const a = way.at(head - i * 7), b = way.at(head - (i + 1) * 7);
      g.globalAlpha = 0.75 * (1 - i / 8) ** 2;
      g.beginPath();
      g.moveTo(...a);
      g.lineTo(...b);
      g.stroke();
    }
    g.globalAlpha = 1;
    const [x, y] = way.at(head);
    g.drawImage(sprite(tint), x - 13, y - 13, 26, 26);
  }
}

// A stage that is working: a lit box with the step's name and its time.
function working(x, y, w, h, shown, now) {
  cover(x, y, w, h);
  g.globalAlpha = Math.min(1, shown.f * 2);
  panelBox(x, y, w, h, shown.tint, shown.f);
  const time = shown.bad ? 'failed' : `${minutes(Math.min(t, now.run.end) - now.run.start)}${now.going > 1 ? `, ${now.going} at once` : ''}`;
  let name;
  if (h >= 48) {
    name = lines(shown.step ? shown.step.name : 'Working', x + 10, y + 16, 11.5, TEXT, w - 18, true);
    text(time, x + 10, y + h - 7, 11, shown.tint, w - 18);
  } else {
    name = [text(shown.step ? shown.step.name : 'Working', x + 10, y + h / 2 - 3, 11.5, TEXT, w - 18, true)];
    text(time, x + 10, y + h / 2 + 11, 11, shown.tint, w - 18);
  }
  g.globalAlpha = 1;
  return name;
}
// Covers the line behind a box or a label.
let behind = BG; // the color of the row being drawn
function cover(x, y, w, h) {
  g.fillStyle = behind;
  g.fillRect(x, y, w, h);
}
// A stage that has finished or waits: a mark on the line, quiet on purpose.
const MARK = { done: GREEN, failed: RED, cancelled: '#6d7694', waiting: '#ffc77d' };
function stop(x, y, w, now) {
  const { run, state, count } = now;
  const tint = MARK[state] || ACCENT;
  dot(x + 9, y, 12, behind);
  g.beginPath();
  g.arc(x + 9, y, 8.5, 0, 7);
  g.fillStyle = `${tint}22`;
  g.fill();
  g.strokeStyle = tint;
  g.lineWidth = 1.5;
  if (state === 'waiting') g.setLineDash([3, 3]);
  g.stroke();
  g.setLineDash([]);
  g.beginPath();
  if (state === 'done') { g.moveTo(x + 5.5, y + 0.5); g.lineTo(x + 8, y + 3); g.lineTo(x + 12.5, y - 2.5); }
  if (state === 'failed') { g.moveTo(x + 6, y - 3); g.lineTo(x + 12, y + 3); g.moveTo(x + 12, y - 3); g.lineTo(x + 6, y + 3); }
  if (state === 'cancelled') { g.moveTo(x + 5.5, y); g.lineTo(x + 12.5, y); }
  g.stroke();
  const said = state === 'waiting' ? `waits ${minutes(t - run.start)}` : state === 'failed' ? 'failed' : state === 'cancelled' ? 'cancelled' : minutes(run.end - run.start);
  g.font = `400 12px ${FONT}`;
  const wide = g.measureText(said).width;
  const times = count > 1 && wide + 52 < w ? `×${count}` : '';
  cover(x + 21, y - 9, wide + (times ? 30 : 8), 18);
  const word = text(said, x + 24, y + 4, 12, state === 'failed' ? '#ff9aa4' : state === 'done' ? '#c3c8d8' : MUTED);
  if (times) text(times, x + 30 + wide, y + 4, 11, '#767e96');
  return word;
}

function placeScroller(count) {
  const set = (node, name, value) => { if (node.style[name] !== value) node.style[name] = value; };
  set(scroller, 'top', `${ROW_Y}px`);
  set(scroller, 'height', `${Math.round(L.row * ROWS)}px`);
  set(scroller.firstElementChild, 'height', `${Math.round(L.row * count)}px`);
  scrolled = scroller.scrollTop;
}
function draw(clock) {
  ratio = devicePixelRatio || 1;
  const { clientWidth: cw, clientHeight: ch } = canvas;
  if (canvas.width !== Math.round(cw * ratio) || canvas.height !== Math.round(ch * ratio)) {
    canvas.width = Math.round(cw * ratio);
    canvas.height = Math.round(ch * ratio);
  }
  layout(cw, ch);
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, cw, ch);
  spots = [];
  const rows = columnsAt(plan, ROWS, t);
  placeScroller(rows.length);
  const active = model.steps.filter((s) => s.start <= t && t < s.end);
  for (const s of active) for (const key of [place(s.run), s.kind]) light(key, s, clock);
  const w = L.stage - GAP;
  const h = Math.min(56, L.row - 8);

  model.stations.forEach((s, i) => text(s.name, L.label + i * L.stage + 1, 26, 13, active.some((a) => a.run.lane && a.run.station === s.key) ? TEXT : MUTED, w, true));
  const below = Math.round(rows.length - ROWS - scrolled / L.row);
  if (below > 0) text(`${below} more running below`, EDGE, 26, 12.5, '#ffc77d', L.label - 40);
  g.save();
  g.beginPath();
  g.rect(0, ROW_Y - 6, L.w, L.end - ROW_Y + 12);
  g.clip();

  rows.forEach((key, row) => {
    const top = ROW_Y + row * L.row - scrolled;
    const y = top + L.row / 2;
    const lane = key && model.lanes.get(key);
    if (!lane) return;
    behind = key === selected ? '#212329' : row === hover ? '#171920' : BG;
    if (behind !== BG) {
      g.beginPath();
      g.roundRect(8, top + 1, L.w - 16, L.row - 2, 14);
      g.fillStyle = behind;
      g.fill();
    }
    const cells = model.stations.map((s) => current(lane.runs.filter((r) => r.station === s.key)));
    const reached = cells.findLastIndex((c) => c.run);
    const busy = cells.some((c) => c.state === 'working');
    g.beginPath();
    g.moveTo(L.label + 9, y);
    g.lineTo(L.label + Math.max(0, reached) * L.stage + 9, y);
    g.strokeStyle = '#363d54';
    g.lineWidth = 2;
    g.stroke();
    const title = lane.title || (lane.key.startsWith('#') ? 'No pull request yet' : '');
    const roomy = L.row >= 52;
    const number = text(lane.key, EDGE, y - (roomy ? 11 : 3), 14, busy ? '#ffffff' : '#b9bfd0', L.label - 44, true);
    const tint = busy ? '#b9bfd0' : '#9aa2b8';
    const named = roomy ? lines(title, EDGE, y + 6, 12, tint, L.label - 44) : [text(title, EDGE, y + 13, 12, tint, L.label - 44)];
    spot(`${key}`, pageOf(key), `Open ${key}`, [number], true);
    if (title) spot(`${key}/title`, lane.pr?.url || pageOf(key), lane.pr ? `PR ${lane.pr.number}: ${title}` : `Open ${key}`, named, true);
    cells.forEach((c, i) => {
      const x = L.label + i * L.stage;
      if (!c.run) return dot(x + 9, y, 3, i < reached ? '#4a5270' : FAINT);
      const step = c.state === 'working' && active.filter((s) => s.run === c.run).at(-1);
      const shown = shine(`${lane.key}/${model.stations[i].key}`, clock, step) || (c.state === 'working' && { tint: ACCENT, f: 1 });
      const cell = `${lane.key}/${model.stations[i].key}/run`;
      const said = `${lane.key} ${model.stations[i].name}: open ${shown && shown.step ? 'the log' : 'the run'}`;
      if (shown) {
        const name = working(x, y - h / 2, w, h, shown, c);
        spot(cell, stepUrl(c.run, shown.step), said, name, true);
      } else {
        spot(cell, c.run.url, said, [stop(x, y, w, c)], true);
      }
    });
  });
  g.restore();

  model.control.forEach((s, i) => {
    const x = controlX(i), wide = L.control - GAP, y = L.controlY;
    const now = current(model.runs.filter((r) => !r.lane && r.station === s.key));
    const step = now.state === 'working' && active.filter((a) => a.run === now.run).at(-1);
    const shown = shine(`/${s.key}`, clock, step) || (now.state === 'working' && { tint: ACCENT, f: 1 });
    panelBox(x, y, wide, CONTROL_H, shown ? shown.tint : FAINT, shown ? shown.f : 0);
    const name = text(s.name, x + 12, y + 21, 12.5, shown ? TEXT : now.run ? '#b9bfd0' : '#8a92a8', wide - (now.count > 1 ? 50 : 24), true);
    if (now.count > 1) text(`×${now.count}`, x + wide - 12, y + 21, 11, MUTED, 0, false, 'right');
    const said = !now.run ? 'not run yet' : shown ? (shown.step ? shown.step.name : 'Working') : now.state === 'done' ? `done in ${minutes(now.run.end - now.run.start)}` : now.state === 'waiting' ? `waits ${minutes(t - now.run.start)}` : now.state;
    text(said, x + 12, y + 39, 11.5, shown ? shown.tint : now.state === 'failed' ? '#ff9aa4' : now.run ? MUTED : '#8a92a8', wide - 24);
    if (now.run) spot(`/${s.key}`, stepUrl(now.run, shown && shown.step), `${s.name}: open ${shown && shown.step ? 'the log' : 'the run'}`, [name]);
  });

  drawFlow(active, rows, clock);

  KINDS.forEach((k, i) => {
    const x = toolX(i), y = L.toolsY, wide = L.tool - GAP;
    const users = active.filter((s) => s.kind === k.key);
    const shown = shine(k.key, clock, users.at(-1));
    panelBox(x, y, wide, TOOL_H, shown ? shown.tint : FAINT, shown ? shown.f : 0);
    dot(x + 28, y + TOOL_H / 2, 17, shown ? `${k.color}40` : '#ffffff0a');
    icon(k.key, x + 28, y + TOOL_H / 2, 18, shown ? '#ffffff' : k.color);
    const room = wide - 64;
    const using = users.at(-1) || shown?.step;
    const name = text(k.name, x + 54, y + 25, 13, shown ? '#ffffff' : '#c3c8d8', room, true);
    if (using) spot(`tool/${k.key}`, stepUrl(using.run, using), `${k.name}: open the log of ${who(using.run)}`, [name]);
    const names = [...new Set((users.length ? users : shown ? [shown.step] : []).map((s) => who(s.run)))];
    const { done, bad } = totals[k.key] || { done: 0, bad: 0 };
    if (names.length) text(names.length > 1 ? `${names.length} at once` : names[0], x + 54, y + 43, 11.5, shown.tint, room);
    else {
      text(`${done} done`, x + 54, y + 43, 11.5, MUTED, room);
      if (bad) text(`${bad} failed`, x + 60 + g.measureText(`${done} done`).width, y + 43, 11.5, '#ff9aa4');
    }
  });
}

// How many runs were going over the whole time, behind the slider. Red marks a failed run.
const density = $('density');
let bars = [];
function measure() {
  const n = 180, size = (to - from) / n;
  bars = Array.from({ length: n }, () => ({ count: 0, bad: false }));
  for (const r of model.runs) {
    const last = Math.min(n - 1, Math.floor((Math.min(r.end, to) - from) / size));
    for (let i = Math.max(0, Math.floor((r.start - from) / size)); i <= last; i++) bars[i].count += 1;
    if (last >= 0 && failed(r.conclusion)) bars[last].bad = true;
  }
}
function drawDensity() {
  const dpr = devicePixelRatio || 1;
  const w = density.clientWidth, h = density.clientHeight;
  density.width = Math.round(w * dpr);
  density.height = Math.round(h * dpr);
  const d = density.getContext('2d');
  d.scale(dpr, dpr);
  const most = Math.max(1, ...bars.map((b) => b.count));
  const step = w / Math.max(1, bars.length);
  bars.forEach((b, i) => {
    const tall = b.count ? 3 + (h - 5) * Math.sqrt(b.count / most) : 2;
    d.fillStyle = b.bad ? RED : ACCENT;
    d.globalAlpha = from + ((i + 0.5) / bars.length) * (to - from) <= t ? 1 : 0.32;
    d.beginPath();
    d.roundRect(i * step, h - tall, Math.max(1, step - 1.5), tall, 1.5);
    d.fill();
  });
}

// ---------- time ----------
function mark(before, after, clock) {
  for (const s of model.steps) {
    if (s.start > after) break;
    if (s.start > before) {
      for (const key of [place(s.run), s.kind]) light(key, s, clock);
      if (!calm && lights.length < MAX_LIGHTS) lights.push({ step: s, at: clock });
      sent.set(s, clock);
    }
    if (s.failed && s.end > before && s.end <= after) for (const key of [place(s.run), s.kind]) lit.set(key, { step: s, at: clock, bad: true });
  }
  for (const [s] of sent) if (s.end < after) sent.delete(s);
}
// A refresh builds new steps: point the lights at them, so nothing on its way disappears.
function keepLights() {
  const id = (s) => `${s.run.id}/${s.job}/${s.name}/${s.start}`;
  const steps = new Map(model.steps.map((s) => [id(s), s]));
  const same = (s) => steps.get(id(s));
  lights = lights.map((l) => ({ ...l, step: same(l.step) })).filter((l) => l.step);
  for (const [key, l] of [...lit]) {
    const step = same(l.step);
    if (step) lit.set(key, { ...l, step });
    else lit.delete(key);
  }
  const left = [...sent];
  sent.clear();
  for (const [s, at] of left) if (same(s)) sent.set(same(s), at);
}
function clearLights() {
  lights = [];
  lit.clear();
  sent.clear();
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
    placeLinks();
    if (clock - lastPanel > 200) {
      lastPanel = clock;
      panel();
    }
  } else if (!calm) orbit.draw(clock);
  requestAnimationFrame(frame);
}

// ---------- text beside the picture ----------
const hm = (x) => new Date(x).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const set = (id, v) => { if ($(id).textContent !== String(v)) $(id).textContent = v; };
// A link to GitHub, or plain words where there is no page.
function point(a, words, url) {
  if (a.textContent !== words) a.textContent = words;
  if (!url) a.removeAttribute('href');
  else if (a.getAttribute('href') !== url) a.href = url;
}
const link = (words = '', url = '') => {
  const a = el('a', { target: '_blank', rel: 'noreferrer' });
  point(a, words, url);
  return a;
};
let shown = '';
let totals = {}; // per tool: steps done and failed so far
function panel() {
  const counts = { working: 0, waiting: 0, done: 0, failed: 0, cancelled: 0, none: 0 };
  for (const r of model.runs) counts[stateAt(r, t)] += 1;
  for (const k of ['working', 'waiting', 'done', 'failed']) set(`s-${k}`, counts[k]);
  set('clock', `${new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${hm(t)}`);
  if (document.activeElement !== $('scrub') || playing || mode === 'live') $('scrub').value = ((t - from) / (to - from)) * 1000;
  drawDensity();
  totals = Object.fromEntries(KINDS.map((k) => [k.key, { done: 0, bad: 0 }]));
  for (const s of model.steps) if (s.end <= t && s.end >= from) totals[s.kind][s.failed ? 'bad' : 'done'] += 1;

  const going = model.runs.filter((r) => r.start <= t && t < r.end).map((r) => {
    const step = model.steps.findLast((s) => s.run === r && s.start <= t && t < s.end);
    const waits = stateAt(r, t) === 'waiting';
    return { r, url: stepUrl(r, step), tint: step ? color[step.kind] : waits ? '#ffc77d' : ACCENT, what: step ? step.name : waits ? 'Waiting' : 'Working', time: minutes(t - r.start) };
  }).sort((a, b) => b.r.start - a.r.start); // one fixed order, so no card jumps while you reach for it
  // Cards are changed in place, so a link keeps its focus and a click is not lost.
  const list = $('now'), old = new Map([...list.children].map((li) => [li.dataset.run, li]));
  const cards = going.map((x) => {
    const li = old.get(String(x.r.id)) || el('li', {}, el('b', {}, link(), ' ', link()), el('time'), el('a', { className: 'what', target: '_blank', rel: 'noreferrer' }));
    li.dataset.run = x.r.id;
    li.style.setProperty('--c', x.tint);
    const [head, time, what] = li.children;
    const [ref, run] = head.children;
    ref.hidden = !x.r.lane;
    point(ref, x.r.lane || '', x.r.lane ? pageOf(x.r.lane) : '');
    point(run, x.r.stationName, x.r.url);
    point(what, x.what, x.url);
    if (time.textContent !== x.time) time.textContent = x.time;
    return li;
  });
  if (!cards.length) {
    const li = old.get('none') || el('li', { className: 'none' });
    li.dataset.run = 'none';
    const said = !loaded ? 'Waiting for the first runs.' : model.runs.length ? 'Nothing is running at this moment.' : 'Nothing ran in this time.';
    if (li.textContent !== said) li.textContent = said;
    cards.push(li);
  }
  for (const li of old.values()) if (!cards.includes(li)) li.remove();
  cards.forEach((li, i) => { if (list.children[i] !== li) list.insertBefore(li, list.children[i] || null); });

  let n = events.findIndex((e) => e.at > t);
  if (n < 0) n = events.length;
  const lane = selected && model.lanes.get(selected);
  const stamp = `${n}/${events.length}/${selected}/${lane ? lane.runs.map((r) => stateAt(r, t)) : ''}`;
  if (stamp === shown) return;
  shown = stamp;
  $('feed').replaceChildren(...events.slice(Math.max(0, n - 40), n).reverse().map((e) => {
    const mark = el('i', { className: 'dot' });
    mark.style.background = e.color;
    return el('li', {}, mark, el('span', {}, link(e.text, e.url)), el('time', { textContent: hm(e.at) }));
  }));
  $('detail').hidden = !lane && !model.lanes.size;
  if (!lane) return $('detail').replaceChildren(el('p', { textContent: 'Click a row to see its runs.' }));
  $('detail').replaceChildren(
    el('h2', {}, link(lane.key, pageOf(lane.key))),
    el('p', {}, link(lane.pr ? `PR ${lane.pr.number}: ${lane.title}` : lane.title || (lane.key.startsWith('#') ? 'No pull request yet' : 'Runs on this branch'), lane.pr?.url || pageOf(lane.key))),
    el('ul', {}, ...lane.runs.filter((r) => r.start <= t).slice(-12).reverse().map((r) => el('li', { className: stateAt(r, t) }, el('i', { className: 'dot' }), el('a', { href: r.url, target: '_blank', rel: 'noreferrer', textContent: r.stationName }), el('span', {}, link(stateAt(r, t), r.url)), el('time', { textContent: hm(r.start) })))),
  );
}
function makeEvents() {
  const out = [];
  for (const r of model.runs) {
    out.push({ at: r.start, color: '#5a6280', url: r.url, text: `${who(r)}: started` });
    if (Number.isFinite(r.end)) out.push({ at: r.end, url: r.url, color: failed(r.conclusion) ? RED : r.conclusion === 'success' ? GREEN : '#6d7694', text: `${who(r)}: ${{ success: 'done', failure: 'failed' }[r.conclusion] || r.conclusion}` });
  }
  for (const s of model.steps) {
    if (s.failed) out.push({ at: s.end, url: stepUrl(s.run, s), color: RED, text: `${who(s.run)}: "${s.name}" failed` });
    else if (['claude', 'build', 'test'].includes(s.kind)) out.push({ at: s.start, url: stepUrl(s.run, s), color: color[s.kind], text: `${who(s.run)}: ${s.name}` });
  }
  return out.filter((e) => e.at >= from).sort((a, b) => a.at - b.at);
}

// ---------- the board: issues, pull requests, runs or runners in columns ----------
const ago = (x) => {
  const m = Math.max(0, Date.now() - x) / 60_000;
  return m < 1 ? 'just now' : m < 60 ? `${Math.round(m)} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};
const expanded = new Set();
let only = null; // show just the items in this state
let drawn = '';
const orbit = createOrbit($('sky'), calm);
let groups = []; // what the board shows now
const URGENT = ['Running', 'Queued', 'Failed', 'Blocked'];
const TONES = [...URGENT, 'Waiting', 'Done', 'Cancelled', 'Skipped', 'Idle'];
const WAY = ['Plan', 'Build', 'Review', 'UI review', 'Gate'];
// The sign inside each state's ring.
const MARKS = {
  Running: 'M12 2.5a9.5 9.5 0 0 1 9.5 9.5', Queued: 'M12 7v5l3 2', Failed: 'M9 9l6 6M15 9l-6 6', Blocked: 'M8 12h8', Waiting: '', Done: 'M8 12.5l2.8 2.8L16 9.5',
  Cancelled: 'M8.5 15.5l7-7', Skipped: 'M8.5 15.5l7-7', Idle: 'M12 12h.01',
};
function stateMark(tone) {
  const make = (tag, attrs, ...kids) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    node.append(...kids);
    return node;
  };
  return make('svg', { class: `mark ${tone.toLowerCase()}`, viewBox: '0 0 24 24', 'aria-hidden': 'true' },
    make('circle', { class: 'ring', cx: 12, cy: 12, r: 9.5 }), make('path', { class: 'sign', d: MARKS[tone] }));
}
const wayAt = (stage) => (['Assess', 'Design', 'Ready'].includes(stage) ? 0 : WAY.indexOf(stage));
const tally = (cards) => TONES.map((tone) => [tone, cards.filter((c) => c.tone === tone).length]).filter(([, n]) => n);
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
  // The views go by the pipeline's labels, so a repository without it has none.
  $('show-label').hidden = fromRuns || !model.pipeline;
  const show = $('show-label').hidden ? EVERYTHING : $('show').value;
  const milestone = show === 'Current milestone' ? currentMilestone(data.items) : '';
  const alert = !fromRuns && data.itemsRefused;
  set('board-note', !fromRuns && data.itemsError && !alert ? data.itemsError : milestone ? `Open issues in ${milestone}.` : show !== EVERYTHING ? 'Worked out from labels, pull requests and runs. Only open items are in this view.' : NOTES[by]);
  $('board-alert').hidden = !alert;
  if (alert) set('alert-text', data.itemsError);
  groups = boardColumns(by, data, model, show);
  const counts = tally(groups.flatMap((c) => c.cards));
  if (only && !counts.some(([tone]) => tone === only)) only = null;
  const hot = (tone) => URGENT.includes(tone) && !(fromRuns && tone === 'Failed');
  const columns = groups.map((c) => {
    let cards = only ? c.cards.filter((k) => k.tone === only) : c.cards;
    if (!fromRuns) cards = [...cards].sort((a, b) => (URGENT.indexOf(a.tone) + 1 || 9) - (URGENT.indexOf(b.tone) + 1 || 9));
    const urgent = fromRuns ? 0 : cards.filter((k) => URGENT.includes(k.tone)).length;
    const all = cards.some((k) => k.role) || expanded.has(`${by}/${c.name}`);
    return { name: c.name, url: c.url, sub: c.sub, total: cards.length, tones: tally(cards), cards: (all ? cards : cards.slice(0, urgent + SHOWN)).map((k) => ({ ...k, when: `${k.note} ${ago(k.at)}`.trim() })) };
  });
  const empty = !counts.length && loaded && !data.error;
  const stamp = JSON.stringify([by, show, only, columns, counts, empty]);
  if (stamp === drawn) return;
  drawn = stamp;
  const box = $('columns');
  const left = box.scrollLeft;
  const tops = Object.fromEntries([...box.querySelectorAll('section')].map((c) => [c.dataset.name, c.lastChild.scrollTop]));
  const active = document.activeElement;
  const sectionOf = (name) => [...box.children].find((s) => s.dataset.name === name);
  const cardIn = (part, key) => [...(part?.querySelectorAll('.card') || [])].find((li) => li.dataset.id === key);
  // Which part of which card has the focus, so that it is there again after the cards are made anew.
  const held = box.contains(active) ? active.closest('.card') : null;
  const focus = held ? [active.closest('section').dataset.name, held.dataset.id, active.className, active.href] : null;
  const heldMore = box.contains(active) && !held && active.matches('a, button') ? [active.closest('section').dataset.name, active.className] : null;
  const again = $('tones').contains(active) || $('flow').contains(active) ? [active.closest('ul').id, active.dataset.key] : null;
  const button = (key, props, ...kids) => {
    const b = el('button', { type: 'button', ...props }, ...kids);
    b.dataset.key = key;
    return el('li', {}, b);
  };
  $('tones').replaceChildren(...counts.map(([tone, n]) => {
    const li = button(tone, { className: tone.toLowerCase(), title: only === tone ? 'Show everything' : `Show only ${tone.toLowerCase()}`, onclick: () => { only = only === tone ? null : tone; drawBoard(); } }, el('b', { textContent: n }), ` ${tone.toLowerCase()}`);
    li.firstChild.setAttribute('aria-pressed', only === tone);
    return li;
  }));
  const lastStep = by === 'Stage' ? columns.findIndex((c) => c.name === 'Gate') : 0;
  $('flow').replaceChildren(...columns.map((c, i) => {
    const tone = c.tones.find(([name]) => hot(name))?.[0];
    const li = button(c.name, { className: tone ? `hot ${tone.toLowerCase()}` : '', disabled: !c.total, title: `Go to ${c.name}`, onclick: (e) => (e.detail && near ? showCard(near) : sectionOf(c.name)?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', inline: 'start', block: 'nearest' })) },
      el('b', { textContent: c.total }), el('span', { textContent: c.name }));
    if (i && i <= lastStep) li.className = 'next';
    return li;
  }));
  const link = (part, className) => (part.url ? el('a', { className, href: part.url, target: '_blank', rel: 'noreferrer', textContent: part.text }) : el('span', { className, textContent: part.text }));
  // A runner: one line with its name and role, then its job. What is idle takes two lines in all.
  const runner = (k) => {
    const role = k.role ? [el('span', { className: 'role', textContent: k.role })] : [];
    const refs = k.refs.map((r) => link(r, 'ref')), run = link(k.run, 'run'), when = el('span', { className: 'when', textContent: k.when });
    const title = el('span', { className: 'clip' }, link({ text: k.title, url: k.url }, 'title'));
    const top = el('span', { className: 'top' }, stateMark(k.tone), link(k.id, 'id'), ...role);
    const li = el('li', { className: `card runner ${k.tone.toLowerCase()}` }, top, ...(k.group === 'Idle' ? [el('span', { className: 'job' }, title, ...refs, when)] : [el('span', { className: 'job' }, title, ...refs), el('span', { className: 'foot' }, run, when)]));
    for (const part of li.querySelectorAll('.id, .title, .run, .ref')) part.title = part.textContent; // they may be cut short
    if (k.group === 'Idle') title.firstChild.title = `${k.run.text} / ${k.title}`;
    li.dataset.id = k.key;
    return li;
  };
  const heading = (k, c) => el('li', { className: `group ${k.tone.toLowerCase()}` }, el('h3', {}, `${k.group} `, el('b', { textContent: c.tones.find(([tone]) => tone === k.tone)[1] })), ...(k.group === 'Idle' ? [el('span', { textContent: 'last job' })] : []));
  box.replaceChildren(...columns.filter((c) => c.total).map((c) => {
    const list = el('ul', {}, ...c.cards.flatMap((k, n) => {
      if (k.group) return [...(k.group !== c.cards[n - 1]?.group ? [heading(k, c)] : []), runner(k)];
      const at = model.pipeline && (by === 'State' || by === 'Status') && k.tone !== 'Done' ? wayAt(k.stage) : -1;
      const way = at < 0 ? [] : [el('span', { className: 'way', title: `At ${k.stage}` }, ...WAY.flatMap((_, i) => [...(i ? [el('s')] : []), i === at ? stateMark(k.tone) : el('i', { className: i < at ? 'past' : '' })]))];
      const li = el('li', { className: `card ${k.tone.toLowerCase()}${hot(k.tone) ? ' urgent' : ''}` },
        el('span', { className: 'top' }, stateMark(k.tone), link(k.id, 'id'), ...k.refs.map((r) => link(r, 'ref')), ...(!URGENT.includes(k.tone) ? [] : [link({ text: k.tone, url: k.state }, 'tone')])),
        el('span', { className: 'clip' }, link({ text: k.title, url: k.url }, 'title')), // so that only the words are the link
        el('span', { className: 'foot' }, ...(k.run ? [link(k.run, 'run')] : []), el('span', { className: 'when', textContent: k.when }), ...way));
      li.dataset.id = k.key;
      return [li];
    }));
    if (c.total > c.cards.length) {
      list.append(el('li', {}, el('button', { type: 'button', className: 'more', textContent: `Show ${c.total - c.cards.length} more`, onclick: () => { expanded.add(`${by}/${c.name}`); drawBoard(); sectionOf(c.name)?.querySelectorAll('.card')[c.cards.length]?.querySelector('a.title')?.focus({ preventScroll: true }); } })));
    }
    const section = el('section', { className: c.name === 'Needs you' ? 'you' : '' }, el('h2', {}, ...(TONES.includes(c.name) ? [stateMark(c.name)] : []), link({ text: c.name, url: c.url }, 'name'), el('span', { className: 'count', textContent: c.total })), ...(c.sub ? [el('p', { className: 'sub', textContent: c.sub })] : []), list);
    section.style.setProperty('--glow', glowOf(c));
    section.dataset.name = c.name;
    return section;
  }));
  if (empty) box.append(el('p', { textContent: fromRuns ? 'No runs in this time. Choose a longer one.' : show !== EVERYTHING ? `Nothing in "${show}" now.` : 'No open issues or pull requests, and none closed in the last 7 days.' }));
  box.scrollLeft = left;
  for (const c of box.querySelectorAll('section')) c.lastChild.scrollTop = tops[c.dataset.name] || 0;
  if (focus) {
    const same = [...((cardIn(sectionOf(focus[0]), focus[1]) || cardIn(box, focus[1]))?.querySelectorAll('a') || [])];
    const part = same.filter((a) => a.className === focus[2]);
    (part.find((a) => a.href === focus[3]) || part[0] || same.find((a) => a.className === 'title'))?.focus({ preventScroll: true });
  }
  if (heldMore) sectionOf(heldMore[0])?.querySelector(`.${heldMore[1]}`)?.focus({ preventScroll: true });
  if (again) [...$(again[0]).querySelectorAll('button')].find((b) => b.dataset.key === again[1])?.focus({ preventScroll: true });
  shape = columns.map((c, i) => ({ name: c.name, color: glowOf(c), tones: c.tones, next: i > 0 && i <= lastStep }));
  placeOrbit();
}
// The color a column glows in: what is urgent there, else what most of it is.
const glowOf = (c) => {
  const tone = c.tones.find(([name]) => ['Running', 'Queued'].includes(name))?.[0];
  if (tone) return GLOWS[tone];
  if (c.name === 'Needs you') return GLOWS.Blocked;
  return GLOWS[[...c.tones].sort((a, b) => b[1] - a[1])[0]?.[0]] || GLOWS.Waiting;
};
const GLOWS = { Running: '#7d8cff', Queued: '#58a6ff', Failed: '#ff5c6c', Blocked: '#ffb14e', Waiting: '#7680a6', Done: '#3ddba0', Cancelled: '#59617c', Skipped: '#59617c', Idle: '#59617c' };

// ---------- the picture above the columns ----------
let shape = [];
let near = null; // the item in orbit under the pointer
function placeOrbit() {
  const strip = $('flow');
  if (view !== 'board') return;
  if (!strip.children.length) return orbit.set([], performance.now());
  orbit.size(strip.offsetWidth, strip.offsetHeight);
  orbit.set(shape.map((c, i) => {
    const li = strip.children[i];
    const cards = groups[i].cards.filter((k) => !only || k.tone === only);
    return { ...c, x: li.offsetLeft + li.offsetWidth / 2, y: ORBIT_Y, room: Math.min(72, li.offsetWidth / 2 - 6), items: cards.map((k) => ({ key: k.key, tone: k.tone, id: k.id.text, title: k.title })) };
  }), performance.now());
}
const ORBIT_Y = 62;
new ResizeObserver(placeOrbit).observe($('flow'));
$('flow').onpointermove = $('flow').onpointerdown = (e) => {
  const r = $('sky').getBoundingClientRect();
  near = orbit.at(e.clientX - r.left, e.clientY - r.top);
  $('flow').classList.toggle('near', Boolean(near));
};
$('flow').onpointerleave = () => { near = orbit.at(-999, -999); };
// Brings the card of an item into view, also when it was behind "Show more".
function showCard(key) {
  const find = () => [...$('columns').querySelectorAll('.card')].find((li) => li.dataset.id === key);
  if (!find()) {
    const c = groups.find((x) => x.cards.some((k) => k.key === key));
    if (!c) return;
    expanded.add(`${$('by').value}/${c.name}`);
    drawBoard();
  }
  const card = find();
  card?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', inline: 'center', block: 'center' });
  card?.querySelector('.title').focus({ preventScroll: true });
}
// The card under the pointer is lit where the pointer is, and its item is pointed out in the picture.
$('columns').onpointermove = (e) => {
  const card = e.target.closest?.('.card');
  if (!card) return;
  const r = card.getBoundingClientRect();
  card.style.setProperty('--x', `${e.clientX - r.left}px`);
  card.style.setProperty('--y', `${e.clientY - r.top}px`);
};
const pointOut = (e) => orbit.pick(e.target.closest?.('.card')?.dataset.id || '');
$('columns').onpointerover = pointOut;
$('columns').onpointerleave = () => orbit.pick('');
$('columns').addEventListener('focusin', pointOut);
$('columns').addEventListener('focusout', () => orbit.pick(''));
const NOTES = {
  Stage: 'Worked out from labels, pull requests and runs. Closed items stay for 7 days.',
  State: 'Worked out from labels, pull requests and runs. Closed items stay for 7 days.',
  Status: 'In progress means a run is going, a pull request is open, or work has begun. Closed items stay for 7 days.',
  Workflow: 'Every workflow that ran in the chosen time, newest run first.',
  Machine: 'Every runner that took a job in the chosen time, by the machine its name tells: the busy ones, then the idle ones with their last job. An idle runner may also be switched off.',
};

// ---------- data and controls ----------
let timer;
function load() {
  clearTimeout(timer);
  if (!store) return;
  let wait = 5000;
  if (!document.hidden) {
    // Only a replay and the machines need the steps of the whole time.
    data = store.read(Number($('hours').value), view === 'runs' ? mode === 'replay' : $('by').value === 'Machine');
    if (data.denied) return signOut(data.error);
    model = buildModel(data);
    keepLights();
    loaded ||= !data.loading && !data.error;
    plan = assignColumns(model, ROWS);
    if (!started || mode === 'live') from = data.from;
    to = data.now;
    events = makeEvents();
    measure();
    shown = '';
    if (!started && model.runs.length && !data.loading) {
      started = true;
      t = from;
    }
    drawBoard();
    const quiet = !data.loading && !model.runs.length && view === 'runs' ? 'No runs in this time. Choose a longer one.' : '';
    set('note', data.stale && !data.error ? 'Showing your last visit while GitHub answers' : data.loading && !started ? `Loading from GitHub, ${data.loading} runs to go` : data.error || quiet || (data.cut && (view === 'runs' || !$('hours-label').hidden) ? 'GitHub lists only the newest 1000 runs' : mode === 'live' && view === 'runs' ? 'About a minute behind' : ''));
    if (data.loading) wait = model.runs.length && !data.stale ? 1000 : 250;
  }
  timer = setTimeout(load, wait);
}
function setPlaying(on) {
  playing = on;
  $('play').textContent = on ? 'Pause' : 'Play';
}
function setMode(m) {
  mode = m;
  clearLights();
  $('live').setAttribute('aria-pressed', m === 'live');
  $('replay').setAttribute('aria-pressed', m === 'replay');
  $('play').disabled = $('speed').disabled = m === 'live';
}
function setView(v) {
  view = v;
  document.body.dataset.view = v;
  $('v-runs').setAttribute('aria-pressed', v === 'runs');
  $('v-board').setAttribute('aria-pressed', v === 'board');
  $('hours-label').hidden = false;
  drawn = '';
  load();
}
$('v-runs').onclick = () => setView('runs');
$('v-board').onclick = () => setView('board');
$('by').onchange = () => { keep(KEYS.by, $('by').value); load(); };
$('show').onchange = () => { keep(KEYS.show, $('show').value); only = null; load(); };
$('live').onclick = () => { setMode('live'); load(); };
// A replay starts at the beginning once all its steps are here; load() sees to that.
$('replay').onclick = () => { setMode('replay'); started = false; setPlaying(true); load(); };
$('play').onclick = () => { if (!playing && t >= to) t = from; setPlaying(!playing); };
$('hours').onchange = () => { started = loaded = false; clearLights(); load(); };
$('scrub').oninput = (e) => {
  if (mode === 'live') setMode('replay');
  started = true;
  clearLights();
  t = from + (Number(e.target.value) / 1000) * (to - from);
};
const rowAt = (e) => {
  const y = e.clientY - canvas.getBoundingClientRect().top;
  return y >= ROW_Y && y < L.end ? Math.floor((y - ROW_Y + scroller.scrollTop) / L.row) : -1;
};
$('sheet').onclick = (e) => {
  if (e.target.closest('a')) return;
  const key = columnsAt(plan, ROWS, t)[rowAt(e)] || null;
  selected = key === selected ? null : key;
};
const underMouse = () => {
  hover = mouse ? rowAt(mouse) : -1;
  $('sheet').style.cursor = columnsAt(plan, ROWS, t)[hover] ? 'pointer' : '';
};
$('sheet').onpointermove = (e) => { mouse = e.pointerType === 'mouse' ? e : null; underMouse(); };
$('sheet').onpointerleave = () => { mouse = null; underMouse(); };
scroller.onscroll = underMouse; // another row comes under a mouse that stays where it is

// ---------- sign-in and repositories: both stay in this browser ----------
const KEYS = { repo: 'pipeline-view.repo', repos: 'pipeline-view.repos', token: 'pipeline-view.token', jobs: 'pipeline-view.jobs2', last: 'pipeline-view.last', by: 'pipeline-view.by', show: 'pipeline-view.show' };
const saved = (key) => {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
};
const saveAs = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* storage is full: it is asked for again next time */ }
};
const cache = {
  load: () => saved(KEYS.jobs) || {},
  save: (jobs) => saveAs(KEYS.jobs, jobs),
  recall: (repo) => {
    const last = saved(KEYS.last);
    return last?.repo === repo ? last : null;
  },
  // Only for the repository on screen, which is the one that opens next time.
  remember: (repo, picture) => { if (repo === shownRepo) saveAs(KEYS.last, { repo, ...picture }); },
};
// Choices matter more than the saved runs, so those make room when the storage is full.
function keep(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    for (const k of [KEYS.jobs, KEYS.last]) localStorage.removeItem(k);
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
  plan = { changes: [] };
  scroller.scrollTop = 0;
  events = [];
  clearLights();
  only = null;
  expanded.clear();
  selected = null;
  started = loaded = false;
  shown = drawn = '';
  for (const id of ['columns', 'flow', 'tones']) $(id).replaceChildren();
  $('board-alert').hidden = true;
  orbit.set([], performance.now());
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
  for (const k of [KEYS.token, KEYS.jobs, KEYS.last]) localStorage.removeItem(k);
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
  for (const k of [KEYS.repo, KEYS.repos, KEYS.by, KEYS.show]) localStorage.removeItem(k);
  $('show').value = EVERYTHING;
  signOut();
};
// Signing out in one tab ends the others too.
addEventListener('storage', (e) => {
  if (store && (e.key === null || (e.key === KEYS.token && !e.newValue))) signOut();
});
document.addEventListener('visibilitychange', load);

$('show').replaceChildren(...VIEWS.map((v) => el('option', { value: v, textContent: v })));
const wantedView = localStorage.getItem(KEYS.show);
$('show').value = VIEWS.includes(wantedView) ? wantedView : EVERYTHING;
for (const k of ['jobs', 'view']) localStorage.removeItem(`pipeline-view.${k}`); // left by earlier versions
setMode('live');
setPlaying(playing);
if (localStorage.getItem(KEYS.token) && localStorage.getItem(KEYS.repo)) open(localStorage.getItem(KEYS.repo));
else signOut();
setView('runs');
requestAnimationFrame(frame);
