// Turns GitHub run records into lanes, stations and steps. Pure: used by the page and by the tests.

export const STATIONS = [
  { key: 'plan', name: 'Plan', workflows: ['claude-assess', 'claude-design', 'claude-plan'] },
  { key: 'build', name: 'Build', workflows: ['claude-worker'] },
  { key: 'ci', name: 'CI', workflows: ['ci'] },
  { key: 'review', name: 'Review', workflows: ['claude-review'] },
  { key: 'ui', name: 'UI review', workflows: ['claude-ui-review'] },
  { key: 'resolve', name: 'Resolve', workflows: ['claude-resolve'] },
  { key: 'gate', name: 'Gate', workflows: ['claude-gate'] },
  { key: 'merge', name: 'After merge', workflows: ['post-merge', 'claude-sync'] },
];
// Runs that belong to no single issue or PR.
export const CONTROL = [
  { key: 'route', name: 'Worker queue', workflows: ['claude-worker'] },
  { key: 'human', name: 'Decisions', workflows: ['claude-human'] },
  { key: 'curate', name: 'Curate', workflows: ['claude-curate'] },
  { key: 'progress', name: 'Dashboard', workflows: ['claude-progress'] },
  { key: 'release', name: 'Release', workflows: ['promote-release', 'deploy-trial'] },
  { key: 'other', name: 'Everything else', workflows: [] },
];
export const KINDS = [
  { key: 'claude', name: 'Claude', color: '#b08cff' },
  { key: 'build', name: 'Build', color: '#ffb14e' },
  { key: 'test', name: 'Checks', color: '#3ddba0' },
  { key: 'git', name: 'Git', color: '#58a6ff' },
  { key: 'files', name: 'Files', color: '#45d0e6' },
  { key: 'github', name: 'GitHub', color: '#f58ab8' },
  { key: 'runner', name: 'Runner', color: '#7f8bb5' },
];

const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
export const failed = (conclusion) => FAILED.has(conclusion);

// What a step works with, judged by its name. `names` is the set of step names in the same job.
export function kindOf(name, names, workflow) {
  const n = name.toLowerCase();
  // "Post X" is GitHub's own cleanup only when the job also has a step X; "Post verdict" is real work.
  if (name.startsWith('Post ') && names.has(name.slice(5))) return 'runner';
  if (/^(set up job|complete job|start fresh|clear |stop$|install the shared|initialize containers|stop containers)/.test(n)) return 'runner';
  if (/^(check out |run actions\/checkout|merge main|push )/.test(n)) return 'git';
  if (/setup-|cache|^read .*config/.test(n)) return 'runner';
  // An agent step is an action too, so GitHub adds a "Post <name>" step for its cleanup.
  if (workflow.startsWith('claude-') && names.has(`Post ${name}`) && !/^run |hand |handoff|artifact/.test(n)) return 'claude';
  if (/hand |handoff|artifact|screenshots|zip|bundle|copy |save |get the|upload|download|folder/.test(n)) return 'files';
  if (/test|lint|typecheck|check|scan|verify|audit|analy|wait until/.test(n)) return 'test';
  if (/build|compile|docker|restore|npm (ci|run)|dotnet|install|publish/.test(n)) return 'build';
  return 'github';
}

// A repository without the pipeline above gets its own workflows as stations, the busiest first.
// Branches count as well as runs, so a quiet hour does not change the layout.
function layoutOf(runs, prs) {
  if (runs.some((r) => /^claude-(worker|review|gate|plan)$/.test(r.workflow)) || prs.some((p) => /^claude\/issue-\d+$/.test(p.branch))) return { pipeline: true, stations: STATIONS, control: CONTROL };
  const count = new Map();
  for (const r of runs) count.set(r.workflow, (count.get(r.workflow) || 0) + 1);
  const names = [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
  return {
    pipeline: false,
    stations: names.slice(0, STATIONS.length).map((name) => ({ key: name, name, workflows: [name] })),
    control: names.length > STATIONS.length ? [CONTROL.at(-1)] : [],
  };
}

export function buildModel({ runs, prs }) {
  const { pipeline, stations, control } = layoutOf(runs, prs);
  const byNumber = new Map(prs.map((p) => [p.number, p]));
  const byId = new Map(runs.map((r) => [String(r.id), r]));

  const branchLane = (branch) => {
    const issue = branch.match(/^claude\/issue-(\d+)/);
    if (issue) return `#${issue[1]}`;
    const pr = branch !== 'main' && prs.find((p) => p.branch === branch);
    return pr ? `PR ${pr.number}` : branch;
  };
  const pullLane = (p) => (/^claude\/issue-\d+/.test(p.branch) ? branchLane(p.branch) : `PR ${p.number}`);
  const shaLane = new Map();
  for (const r of runs) if (r.branch && r.branch !== 'main') shaLane.set(r.sha, branchLane(r.branch));
  // The last one set wins: an open pull request before a closed one, then the newest.
  for (const p of [...prs].sort((x, y) => !!x.open - !!y.open || x.number - y.number)) shaLane.set(p.sha, pullLane(p));
  const laneOf = (r, depth = 0) => {
    const merged = r.title.match(/^Merge pull request #(\d+) from [^/\s]+\/(\S+)/);
    if (merged) return byNumber.has(+merged[1]) ? pullLane(byNumber.get(+merged[1])) : branchLane(merged[2]);
    const issue = r.title.match(/^claude-\S+ .*\bissue (\d+)/);
    if (issue) return `#${issue[1]}`;
    const pr = r.title.match(/^claude-\S+ .*\bpr (\d+)/i);
    if (pr) return byNumber.has(+pr[1]) ? pullLane(byNumber.get(+pr[1])) : `PR ${pr[1]}`;
    const sha = r.title.match(/\b[0-9a-f]{40}\b/);
    if (sha && shaLane.has(sha[0])) return shaLane.get(sha[0]);
    const ci = r.title.match(/\bci (\d{6,})/);
    if (ci && byId.has(ci[1]) && depth === 0) return laneOf(byId.get(ci[1]), 1);
    if (!r.branch || (pipeline && ['main', 'release'].includes(r.branch))) return null;
    return branchLane(r.branch);
  };

  const lanes = new Map();
  const steps = [];
  const list = runs.filter((r) => r.conclusion !== 'skipped').map((r) => {
    let lane = laneOf(r);
    let station = lane && stations.find((s) => s.workflows.includes(r.workflow));
    if (!station) {
      lane = null;
      station = control.find((s) => s.workflows.includes(r.workflow)) || CONTROL.at(-1);
    }
    const run = { ...r, lane, station: station.key, stationName: station.name, end: r.end ?? Infinity, jobs: r.jobs || [] };
    if (lane) {
      if (!lanes.has(lane)) {
        const pr = prs.find((p) => pullLane(p) === lane);
        lanes.set(lane, { key: lane, pr, title: pr ? pr.title : '', runs: [] });
      }
      lanes.get(lane).runs.push(run);
    }
    for (const j of run.jobs) {
      const names = new Set(j.steps.map((s) => s.name));
      for (const s of j.steps) {
        if (s.start == null || s.conclusion === 'skipped') continue;
        steps.push({ run, job: j.name, name: s.name, kind: kindOf(s.name, names, r.workflow), start: s.start, end: s.end ?? j.end ?? run.end, failed: failed(s.conclusion) });
      }
    }
    return run;
  }).sort((a, b) => a.start - b.start);
  steps.sort((a, b) => a.start - b.start);
  return { runs: list, lanes, steps, pipeline, stations, control: control.length || list.every((r) => r.lane) ? control : [CONTROL.at(-1)] };
}

// Which lane sits in which column over time. A new lane takes a free column, else the one that has been quiet longest.
// Lanes that find every column busy get an extra one after them, for as long as they are busy.
export function assignColumns(model, count) {
  const columns = Array.from({ length: count }, () => ({ lane: null, busyUntil: -Infinity }));
  const changes = [];
  for (const r of model.runs) {
    if (!r.lane) continue;
    let i = columns.findIndex((c, n) => c.lane === r.lane && (n < count || c.busyUntil > r.start));
    if (i < 0) {
      const free = columns.map((c, n) => [c, n]).filter(([c]) => c.busyUntil <= r.start).sort((a, b) => (a[1] >= count) - (b[1] >= count) || a[0].busyUntil - b[0].busyUntil)[0];
      i = free ? free[1] : columns.length;
      columns[i] = { at: r.start, column: i, lane: r.lane, busyUntil: -Infinity };
      changes.push(columns[i]);
    }
    columns[i].busyUntil = Math.max(columns[i].busyUntil, r.end);
  }
  return { changes };
}

// The issue or PR number of a lane. A lane named after a branch has none.
const numberOf = (lane) => Number(lane?.match(/^(?:#|PR )(\d+)$/)?.[1] ?? (lane ? 0 : -1));

// The lanes in the `count` columns at time t and in the extra ones that are busy, by number, the highest first.
// Branches come after the numbers, empty columns last.
export function columnsAt({ changes }, count, t) {
  const now = Array(count).fill(null);
  for (const c of changes) {
    if (c.at > t) break;
    now[c.column] = c.column < count || c.busyUntil > t ? c.lane : null;
  }
  return now.filter((lane, i) => i < count || lane).sort((a, b) => numberOf(b) - numberOf(a));
}

// What a run is doing at time t. "waiting" means GitHub has the run but no runner is working on it.
export function stateAt(run, t) {
  if (t < run.start) return 'none';
  if (t >= run.end) return failed(run.conclusion) ? 'failed' : run.conclusion === 'cancelled' ? 'cancelled' : 'done';
  return run.jobs.some((j) => j.conclusion !== 'skipped' && j.start != null && j.start <= t && t < (j.end ?? Infinity)) ? 'working' : 'waiting';
}
