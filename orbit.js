// The picture on top of the board: every column is a core with its items in orbit, and an item that changes column flies
// from one core to the other. Numbers, names and links are ordinary HTML on top of and below this canvas.

const TAU = Math.PI * 2;
const GOLDEN = 2.39996;
const TILT = 0.4; // how flat an orbit looks
const LEAN = -0.22; // and how far it leans over
const INNER = 40; // px: the innermost orbit
const CORE = 27;
const FLIGHT = 1300; // ms from one core to another
const MOST = 110; // items drawn around one core; the number in it counts all of them
const RUNNING = 'Running';
// Color, size and speed of an item in each state.
const LOOK = {
  Running: ['#9aa6ff', 3.4, 1.5], Queued: ['#58a6ff', 3, 0.5], Failed: ['#ff5c6c', 2.8, 0.12], Blocked: ['#ffb14e', 2.8, 0.12], Waiting: ['#a7b0d0', 1.9, 0.12],
  Done: ['#3ddba0', 1.9, 0.12], Cancelled: ['#6d7694', 1.6, 0.12], Skipped: ['#6d7694', 1.6, 0.12], Idle: ['#8c95b3', 2.4, 0.12],
};
const ease = (x) => (x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2);

export function createOrbit(canvas, calm) {
  const g = canvas.getContext('2d');
  const glows = new Map();
  let cores = [];
  let bodies = new Map(); // key -> item in orbit
  let ratio = 1, w = 0, h = 0, last = 0, near = null, picked = '', pickedAt = 0;

  // One soft light per color, drawn once and stamped many times.
  function glow(color) {
    if (!glows.has(color)) {
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const k = c.getContext('2d');
      const light = k.createRadialGradient(32, 32, 0, 32, 32, 32);
      light.addColorStop(0, '#fff');
      light.addColorStop(0.16, color);
      light.addColorStop(0.34, `${color}55`);
      light.addColorStop(1, `${color}00`);
      k.fillStyle = light;
      k.fillRect(0, 0, 64, 64);
      glows.set(color, c);
    }
    return glows.get(color);
  }
  const stamp = (color, x, y, r, alpha = 1) => {
    g.globalAlpha = alpha;
    g.drawImage(glow(color), x - r * 4, y - r * 4, r * 8, r * 8);
  };
  // Where an item is on its orbit; `z` is 1 in front of the core and -1 behind it.
  function onOrbit(b, angle) {
    const x = Math.cos(angle) * b.r, y = Math.sin(angle) * b.r * TILT;
    return { x: b.core.x + x * Math.cos(LEAN) - y * Math.sin(LEAN), y: b.core.y + x * Math.sin(LEAN) + y * Math.cos(LEAN), z: Math.sin(angle) };
  }
  function flying(b, f) {
    const to = onOrbit(b, b.angle);
    const e = ease(f);
    return { x: b.from.x + (to.x - b.from.x) * e, y: b.from.y + (to.y - b.from.y) * e - Math.sin(Math.PI * f) * b.lift, z: 1 };
  }

  // `list`: [{ x, y, room, color, tones: [[tone, share]], next, items: [{ key, tone, id, title }] }], in CSS pixels.
  function set(list, clock) {
    const before = bodies;
    bodies = new Map();
    cores = list;
    let fresh = 0;
    for (const core of list) {
      const items = core.items.slice(0, MOST);
      items.forEach((item, i) => {
        const old = before.get(item.key);
        const share = (i + 0.5) / items.length;
        const r = Math.sqrt(INNER ** 2 + (Math.max(INNER + 6, core.room) ** 2 - INNER ** 2) * share);
        const b = { ...item, core, r, angle: old?.angle ?? i * GOLDEN, from: null, since: 0, lift: 0, x: 0, y: 0, z: 1 };
        // The same place in a strip of another size is not a move.
        const moved = !old || old.core.name !== core.name;
        if (!calm && moved) {
          b.from = old ? { x: old.x, y: old.y } : { x: -30, y: core.y };
          b.since = clock + (old ? (i % 12) * 25 : Math.min(900, fresh * 6));
          b.lift = old ? 26 + (i % 5) * 7 : (i % 9) * 8 - 32;
          if (!old) fresh += 1;
        } else if (old?.from) Object.assign(b, { from: old.from, since: old.since, lift: old.lift });
        bodies.set(item.key, b);
      });
    }
    if (near && !bodies.has(near)) near = null;
    if (calm) draw(clock);
  }
  function size(width, height) {
    ratio = Math.min(2, devicePixelRatio || 1);
    w = width;
    h = height;
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
  }

  function drawCore(core, clock) {
    const lively = core.items.some((i) => i.tone === RUNNING);
    g.globalAlpha = 1;
    if (core.items.length) {
      const halo = g.createRadialGradient(core.x, core.y, CORE * 0.6, core.x, core.y, core.room + 14);
      halo.addColorStop(0, `${core.color}${lively ? '70' : '34'}`);
      halo.addColorStop(1, `${core.color}00`);
      g.fillStyle = halo;
      g.fillRect(core.x - core.room - 14, core.y - core.room - 14, (core.room + 14) * 2, (core.room + 14) * 2);
    }
    g.beginPath();
    g.arc(core.x, core.y, CORE, 0, TAU);
    const ball = g.createRadialGradient(core.x - 9, core.y - 13, 2, core.x, core.y, CORE);
    ball.addColorStop(0, core.items.length ? '#2b3358' : '#141826');
    ball.addColorStop(1, '#0a0d18');
    g.fillStyle = ball;
    g.fill();
    // The ring around the number: one arc per state, as long as its share.
    g.lineWidth = 2.5;
    g.lineCap = 'butt';
    if (!core.tones.length) {
      g.strokeStyle = '#2a3148';
      g.setLineDash([2, 5]);
      g.stroke();
      g.setLineDash([]);
      return;
    }
    const sum = core.tones.reduce((n, [, x]) => n + x, 0);
    const gap = core.tones.length > 1 ? 0.09 : 0;
    let at = -TAU / 4;
    for (const [tone, n] of core.tones) {
      const long = Math.max(0.12, (n / sum) * TAU);
      g.beginPath();
      g.arc(core.x, core.y, CORE, at + gap / 2, Math.max(at + gap / 2 + 0.04, Math.min(at + long, TAU * 0.75) - gap / 2));
      g.strokeStyle = LOOK[tone][0];
      g.stroke();
      at += long;
    }
    if (lively && !calm) {
      const wave = (clock / 1800) % 1;
      g.globalAlpha = (1 - wave) * 0.6;
      g.strokeStyle = core.color;
      g.lineWidth = 1.5;
      g.beginPath();
      g.arc(core.x, core.y, CORE + wave * 30, 0, TAU);
      g.stroke();
      g.globalAlpha = 1;
    }
  }
  function drawBody(b, clock) {
    const [color, r] = LOOK[b.tone];
    const deep = 0.75 + 0.25 * b.z;
    if (b.from) {
      const f = (clock - b.since) / FLIGHT;
      for (let i = 9; i > 0; i -= 1) {
        const p = f - i * 0.013;
        if (p > 0) {
          const at = flying(b, p);
          stamp(color, at.x, at.y, r * (1 - i * 0.07), 0.5 - i * 0.05);
        }
      }
    } else if (b.tone === RUNNING) {
      for (let i = 16; i > 0; i -= 1) {
        const at = onOrbit(b, b.angle - i * 0.075);
        stamp(color, at.x, at.y, r * (1 - i * 0.045), 0.55 - i * 0.032);
      }
    }
    const beat = b.tone === 'Queued' && !calm ? 0.75 + 0.25 * Math.sin(clock / 260) : 1;
    stamp(color, b.x, b.y, r * deep * (b.key === near ? 1.7 : 1), (0.55 + 0.45 * deep) * beat);
  }
  function beam(a, b, clock) {
    const x1 = a.x + CORE + 5, x2 = b.x - CORE - 5;
    const line = g.createLinearGradient(x1, 0, x2, 0);
    line.addColorStop(0, `${a.color}66`);
    line.addColorStop(1, `${b.color}66`);
    g.globalAlpha = 1;
    g.fillStyle = line;
    g.fillRect(x1, a.y - 0.75, x2 - x1, 1.5);
    // Light runs into a column in which something is running.
    if (calm || !b.items.some((i) => i.tone === RUNNING)) return;
    for (let i = 0; i < 3; i += 1) {
      const f = (clock / 1100 + i / 3) % 1;
      stamp(b.color, x1 + (x2 - x1) * f, a.y, 2.2, Math.sin(f * Math.PI));
    }
  }
  function label(b) {
    g.globalCompositeOperation = 'source-over';
    g.globalAlpha = 1;
    g.font = '600 12.5px "Segoe UI Variable Text", system-ui, sans-serif';
    let said = `${b.id}  ${b.title}`;
    if (said.length > 58) said = `${said.slice(0, 57).trimEnd()}…`;
    const wide = g.measureText(said).width + 22;
    const x = Math.max(4, Math.min(w - wide - 4, b.x - wide / 2));
    // Clear of the numbers in the cores, which lie above this picture.
    const mid = cores[0].y;
    const y = Math.max(1, b.y < mid ? Math.min(b.y - 40, mid - CORE - 30) : Math.max(b.y + 14, mid + CORE + 5));
    g.beginPath();
    g.roundRect(x, y, wide, 26, 13);
    g.fillStyle = '#1b2138f2';
    g.fill();
    g.strokeStyle = LOOK[b.tone][0];
    g.lineWidth = 1;
    g.stroke();
    g.fillStyle = '#eef0f7';
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillText(said, x + 11, y + 13.5);
  }
  function draw(clock) {
    const passed = Math.min(60, clock - last) / 1000;
    last = clock;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.globalCompositeOperation = 'source-over';
    g.clearRect(0, 0, w, h);
    for (const b of bodies.values()) {
      // Inner orbits are faster, as they are around a planet.
      if (!calm && b.key !== near) b.angle += passed * LOOK[b.tone][2] * (INNER / b.r) ** 1.5 * 1.6;
      if (b.from && clock >= b.since + FLIGHT) b.from = null;
      Object.assign(b, b.from ? flying(b, Math.max(0, (clock - b.since) / FLIGHT)) : onOrbit(b, b.angle));
    }
    g.globalCompositeOperation = 'lighter';
    cores.forEach((core, i) => { if (core.next && i) beam(cores[i - 1], core, clock); });
    for (const b of bodies.values()) if (b.z < 0) drawBody(b, clock);
    g.globalCompositeOperation = 'source-over';
    for (const core of cores) drawCore(core, clock);
    g.globalCompositeOperation = 'lighter';
    for (const b of bodies.values()) if (b.z >= 0) drawBody(b, clock);
    const b = bodies.get(near || picked);
    if (!b) return;
    const wave = calm ? 0.4 : ((clock - pickedAt) / 1000) % 1;
    g.globalAlpha = 1 - wave;
    g.strokeStyle = LOOK[b.tone][0];
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(b.x, b.y, 5 + wave * 14, 0, TAU);
    g.stroke();
    label(b);
  }

  return {
    set, size, draw,
    // The item under the pointer, or null.
    at(x, y) {
      let best = 13 ** 2;
      const was = near;
      near = null;
      for (const b of bodies.values()) {
        const d = (b.x - x) ** 2 + (b.y - y) ** 2;
        if (d < best) [best, near] = [d, b.key];
      }
      if (calm && was !== near) draw(performance.now());
      return near;
    },
    // Points out one item, such as the one whose card the pointer is on.
    pick(key) {
      if (key === picked) return;
      picked = key;
      pickedAt = performance.now();
      if (calm) draw(pickedAt);
    },
  };
}
