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
  { key: 'claude', name: 'Claude', color: '#ffffff' },
  { key: 'build', name: 'Build', color: '#ff9f43' },
  { key: 'test', name: 'Tests and checks', color: '#2ee6a6' },
  { key: 'git', name: 'Git', color: '#ffd34d' },
  { key: 'files', name: 'Files and handoff', color: '#5cc8ff' },
  { key: 'github', name: 'GitHub', color: '#ff7ad9' },
  { key: 'runner', name: 'Runner', color: '#9a8cff' },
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

export function buildModel({ runs, prs }) {
  const byNumber = new Map(prs.map((p) => [p.number, p]));
  const shaBranch = new Map();
  for (const r of runs) if (r.branch && r.branch !== 'main') shaBranch.set(r.sha, r.branch);
  for (const p of prs) shaBranch.set(p.sha, p.branch);
  const byId = new Map(runs.map((r) => [String(r.id), r]));

  const branchLane = (branch) => {
    const issue = branch.match(/^claude\/issue-(\d+)/);
    if (issue) return `#${issue[1]}`;
    const pr = prs.find((p) => p.branch === branch);
    return pr ? `PR ${pr.number}` : branch;
  };
  const laneOf = (r, depth = 0) => {
    const merged = r.title.match(/^Merge pull request #\d+ from [^/\s]+\/(\S+)/);
    if (merged) return branchLane(merged[1]);
    const issue = r.title.match(/^claude-\S+ .*\bissue (\d+)/);
    if (issue) return `#${issue[1]}`;
    const pr = r.title.match(/^claude-\S+ .*\bpr (\d+)/i);
    if (pr) return byNumber.has(+pr[1]) ? branchLane(byNumber.get(+pr[1]).branch) : `PR ${pr[1]}`;
    const sha = r.title.match(/\b[0-9a-f]{40}\b/);
    if (sha && shaBranch.has(sha[0])) return branchLane(shaBranch.get(sha[0]));
    const ci = r.title.match(/\bci (\d{6,})/);
    if (ci && byId.has(ci[1]) && depth === 0) return laneOf(byId.get(ci[1]), 1);
    return r.branch && !['main', 'release'].includes(r.branch) ? branchLane(r.branch) : null;
  };

  const lanes = new Map();
  const steps = [];
  const list = runs.filter((r) => r.conclusion !== 'skipped').map((r) => {
    let lane = laneOf(r);
    let station = lane && STATIONS.find((s) => s.workflows.includes(r.workflow));
    if (!station) {
      lane = null;
      station = CONTROL.find((s) => s.workflows.includes(r.workflow)) || CONTROL.at(-1);
    }
    const run = { ...r, lane, station: station.key, stationName: station.name, end: r.end ?? Infinity, jobs: r.jobs || [] };
    if (lane) {
      if (!lanes.has(lane)) {
        const pr = prs.find((p) => branchLane(p.branch) === lane);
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
  return { runs: list, lanes, steps };
}

// Which lane sits in which column over time. A new lane takes a free column, else the one that has been quiet longest.
// Lanes that find every column busy are listed in `hidden`, never dropped silently.
export function assignColumns(model, count) {
  const columns = Array.from({ length: count }, () => ({ lane: null, busyUntil: -Infinity }));
  const changes = [];
  const hidden = [];
  for (const r of model.runs) {
    if (!r.lane) continue;
    let i = columns.findIndex((c) => c.lane === r.lane);
    if (i < 0) {
      const free = columns.map((c, n) => [c, n]).filter(([c]) => c.busyUntil <= r.start).sort((a, b) => a[0].busyUntil - b[0].busyUntil)[0];
      if (!free) {
        hidden.push(r);
        continue;
      }
      i = free[1];
      columns[i] = { lane: r.lane, busyUntil: -Infinity };
      changes.push({ at: r.start, column: i, lane: r.lane });
    }
    columns[i].busyUntil = Math.max(columns[i].busyUntil, r.end);
  }
  return { changes, hidden };
}

export function columnsAt({ changes }, count, t) {
  const now = Array(count).fill(null);
  for (const c of changes) {
    if (c.at > t) break;
    now[c.column] = c.lane;
  }
  return now;
}

// What a run is doing at time t. "waiting" means GitHub has the run but no runner is working on it.
export function stateAt(run, t) {
  if (t < run.start) return 'none';
  if (t >= run.end) return failed(run.conclusion) ? 'failed' : run.conclusion === 'cancelled' ? 'cancelled' : 'done';
  return run.jobs.some((j) => j.conclusion !== 'skipped' && j.start != null && j.start <= t && t < (j.end ?? Infinity)) ? 'working' : 'waiting';
}
