// Sorts issues, pull requests, runs and runners into columns. Pure: used by the page and by the tests.
import { failed } from './model.js';

export const STAGES = ['Proposed', 'Assess', 'Plan', 'Design', 'Ready', 'Build', 'Review', 'UI review', 'Gate', 'Needs you', 'Parked', 'Done'];
export const STATES = ['Queued', 'Running', 'Waiting', 'Blocked', 'Failed', 'Done'];
const STATUSES = ['Todo', 'In progress', 'Done'];
const RUN_STAGE = {
  'claude-assess': 'Assess', 'claude-design': 'Design', 'claude-plan': 'Plan', 'claude-worker': 'Build', 'claude-resolve': 'Build',
  'claude-review': 'Review', 'claude-ui-review': 'UI review', 'claude-gate': 'Gate',
};
// What a run is called on a card: the step it does for the item, else its workflow.
const runName = (r) => RUN_STAGE[r.workflow] || (r.station === 'other' ? r.workflow : r.stationName);
const MOVING = new Set(['Assess', 'Plan', 'Design', 'Build', 'Review', 'UI review', 'Gate']);

export const groupings = (pipeline) => [...(pipeline ? ['Stage', 'State'] : []), 'Status', 'Workflow', 'Machine'];

// The pipeline's own status issues are not work, so the board leaves them out.
const isWork = (i) => !i.labels.includes('claude-dashboard') && !i.labels.includes('claude-health');

// The first open milestone, by name, that still has open issues. "M2" comes before "M10".
export const currentMilestone = (items) => items.filter((i) => isWork(i) && !i.closed && !i.pull && i.milestone?.open).map((i) => i.milestone.title)
  .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))[0] || '';

// What each view shows of the placed items. All but the first show only open ones.
export const EVERYTHING = 'Everything';
const any = (i, ...names) => names.some((n) => i.labels.includes(n));
const SHOWS = new Map([
  ['My approvals', (i) => i.pull && any(i, 'needs-approval') && !any(i, 'approved-merge')],
  ['Needs you', (i) => i.stage === 'Needs you'],
  ['Stuck', (i) => any(i, 'retry-1', 'retry-2', 'conflict', 'changes-needed', 'review:block')],
  ['Current milestone', (i, milestone) => !i.pull && Boolean(milestone) && i.milestone?.title === milestone],
  ['Running now', (i) => Boolean(i.run)],
  ['Backlog', (i) => !i.pull && !any(i, 'epic')],
  ['Epics', (i) => !i.pull && any(i, 'epic')],
  ['Urgent', (i) => !i.pull && any(i, 'p0', 'p1')],
  ['Bug triage', (i) => !i.pull && any(i, 'bug')],
  ['Open PRs', (i) => i.pull],
]);
export const VIEWS = [EVERYTHING, ...SHOWS.keys()];

// The labels' answer for an open pull request; `checks` is 'failed' when its newest commit failed a check.
function pullStage(p, checks) {
  const has = (...names) => names.some((n) => p.labels.includes(n));
  if (has('parked-go-live')) return ['Parked', 'Waiting'];
  if (has('do-not-merge')) return ['Needs you', 'Blocked'];
  if (has('needs-human') || (has('needs-approval') && !has('approved-merge'))) return ['Needs you', 'Waiting'];
  if (has('conflict')) return ['Build', 'Blocked'];
  if (has('review:block', 'changes-needed')) return ['Review', 'Failed'];
  if (p.draft) return ['Build', 'Waiting'];
  return [has('review:pass') ? 'Gate' : 'Review', checks === 'failed' ? 'Failed' : 'Waiting'];
}
function issueStage(i) {
  const has = (...names) => names.some((n) => i.labels.includes(n));
  if (has('parked-go-live')) return ['Parked', 'Waiting'];
  if (has('needs-human', 'work-done')) return ['Needs you', 'Waiting'];
  if (has('in-progress')) return ['Build', 'Running'];
  if (has('conflict', 'changes-needed')) return ['Build', 'Waiting'];
  if (!has('ready')) return ['Proposed', 'Waiting'];
  if (has('design:ui', 'design:arch') && !has('design:approved')) return ['Design', 'Waiting'];
  return ['Ready', has('retry-1', 'retry-2') ? 'Failed' : 'Waiting'];
}

// Every issue and pull request with its stage and state. A run that is going wins over the labels, and an issue with
// an open pull request on its branch shows where that pull request is.
export function placeItems({ items, prs, checks }, model) {
  const pulls = new Map(prs.map((p) => [p.number, p]));
  const open = items.filter((i) => !i.closed);
  const pullOfIssue = new Map();
  for (const i of open) {
    const issue = i.pull && pulls.get(i.number)?.branch.match(/^claude\/issue-(\d+)$/);
    if (issue) pullOfIssue.set(+issue[1], i);
  }
  const going = new Map();
  for (const r of model.runs) {
    if (r.status === 'completed' || !r.lane) continue;
    const rank = (x) => (x.status === 'in_progress' ? 2 : 0) + (RUN_STAGE[x.workflow] ? 1 : 0);
    if (!going.has(r.lane) || rank(r) > rank(going.get(r.lane))) going.set(r.lane, r);
  }
  return items.filter(isWork).map((i) => {
    if (i.closed) return { ...i, stage: 'Done', state: 'Done', run: null };
    const pull = i.pull ? i : pullOfIssue.get(i.number);
    let [stage, state] = pull ? pullStage(pull, checks.get(pulls.get(pull.number)?.sha)) : issueStage(i);
    const issue = i.pull ? pulls.get(i.number)?.branch.match(/^claude\/issue-(\d+)$/)?.[1] : i.number;
    const run = going.get(`#${issue}`) || (pull && going.get(`PR ${pull.number}`)) || null;
    if (run) {
      stage = RUN_STAGE[run.workflow] || stage;
      state = run.status === 'in_progress' ? 'Running' : 'Queued';
    }
    return { ...i, stage, state, run, hasPull: Boolean(pull) };
  });
}

const runTone = (r) => (r.status !== 'completed' ? (r.status === 'in_progress' ? 'Running' : 'Queued') : failed(r.conclusion) ? 'Failed' : ({ success: 'Done', cancelled: 'Cancelled', skipped: 'Skipped', neutral: 'Skipped' }[r.conclusion] || 'Waiting'));
const runWord = (r) => (r.status !== 'completed' ? runTone(r).toLowerCase() : { success: 'done', failure: 'failed' }[r.conclusion] || String(r.conclusion).replaceAll('_', ' '));

const branchUrl = (site, branch) => `${site}/tree/${encodeURIComponent(branch).replaceAll('%2F', '/')}`;
// The page of a lane: its issue, pull request or branch. "owner:branch" is in a fork, so it has none.
export function laneUrl(repo, lane) {
  const site = `https://github.com/${repo}`;
  if (/^#\d+$/.test(lane)) return `${site}/issues/${lane.slice(1)}`;
  if (/^PR \d+$/.test(lane)) return `${site}/pull/${lane.slice(3)}`;
  return lane.includes(':') ? '' : branchUrl(site, lane);
}

// The machine and the role of a runner, from its name: <project>-<role>-oci[-<machine>][-<number>]. Without a machine in
// the name it is on the first A1. A machine that is not listed here goes by what the name calls it.
const A1 = '4 OCPU, 24 GB, ARM';
const MICRO = '1 GB, x86';
const MACHINES = new Map([['', ['A1', A1]], ['a1b', ['A1 b', A1]], ['micro1', ['Micro 1', MICRO]], ['micro2', ['Micro 2', MICRO]]]);
const ROLES = new Map([['ci', 'CI'], ['wkr', 'Worker'], ['rvw', 'Review'], ['ops', 'Ops'], ['deploy', 'Deploy']]);
const HOSTED = 'GitHub-hosted';
const OTHERS = 'Other runners';
export function machineOf(runner) {
  const [, role, tag = ''] = runner.match(/-([a-z]+)-oci(?:-([a-z][a-z0-9]*))?(?:-\d+)?$/) || [];
  if (!role) return { vm: /^GitHub Actions \d+$/.test(runner) ? HOSTED : OTHERS, spec: '', role: '' };
  const [vm, spec] = MACHINES.get(tag) || [tag, ''];
  return { vm, spec, role: ROLES.get(role) || role };
}
const byName = (a, b) => a.localeCompare(b, 'en', { numeric: true });
// Known names in their order, then the others by name, then `last`.
const inOrder = (known, last = []) => {
  const rank = (x) => (last.includes(x) ? known.length + 1 + last.indexOf(x) : known.includes(x) ? known.indexOf(x) : known.length);
  return (a, b) => rank(a) - rank(b) || byName(a, b);
};
const vmOrder = inOrder([...MACHINES.values()].map(([vm]) => vm), [HOSTED, OTHERS]);
const roleOrder = inOrder([...ROLES.values()]);

// Returns [{ name, url, cards }]. A card is { key, id, refs, title, url, state, run, stage, tone, note, at }: `id`, `run` and
// each of `refs` are { text, url }, `url` is the title's page and `state` the page that explains the state. An empty
// address means there is no page for it. `tone` is one of STATES, or Cancelled, Skipped or Idle.
// A machine also has `sub`, the line under its name, and its cards have `group`, the heading they are under.
// `view` is one of VIEWS; it does not apply to workflows and machines.
export function boardColumns(by, data, model, view = EVERYTHING) {
  const site = `https://github.com/${data.repo}`;
  const pulls = new Map((data.prs || []).map((p) => [p.number, p]));
  const pullRef = (p) => ({ text: `PR ${p.number}`, url: p.url });
  const issueRef = (n) => ({ text: `#${n}`, url: `${site}/issues/${n}` });
  // What a run belongs to: its issue or pull request, else its branch.
  const laneRef = (r) => {
    if (!r.lane) return r.branch ? { text: r.branch, url: branchUrl(site, r.branch) } : { text: '', url: '' };
    return { text: r.lane, url: laneUrl(data.repo, r.lane) };
  };
  const commitRef = (r) => ({ text: r.sha.slice(0, 7), url: `${site}/commit/${r.sha}` });
  if (by === 'Workflow') {
    const names = [...new Set(model.runs.map((r) => r.workflow))].sort();
    return names.map((name) => {
      const runs = model.runs.filter((r) => r.workflow === name).sort((a, b) => b.start - a.start);
      return {
        name,
        url: runs[0].file ? `${site}/actions/workflows/${runs[0].file}` : '',
        cards: runs.map((r) => {
          const id = laneRef(r);
          const pull = r.lane?.startsWith('#') && model.lanes.get(r.lane)?.pr;
          return { key: String(r.id), id, refs: [...(pull ? [pullRef(pull)] : []), commitRef(r)], title: r.title, url: r.url, state: r.url, run: null, tone: runTone(r), note: `${runWord(r)},`, at: r.start };
        }),
      };
    });
  }
  if (by === 'Machine') {
    const last = new Map();
    for (const r of model.runs) for (const j of r.jobs) {
      if (!j.runner || j.start == null) continue;
      const known = last.get(j.runner);
      const later = known && ((known.j.end ?? Infinity) - (j.end ?? Infinity) || known.j.start - j.start);
      if (!known || later < 0) last.set(j.runner, { j, r });
    }
    const cards = [...last].sort(([a], [b]) => byName(a, b)).map(([name, { j, r }]) => ({
      key: name, group: machineOf(name).role, id: { text: name, url: '' }, refs: [laneRef(r)].filter((x) => x.text), title: j.name, url: j.url || r.url, state: j.url || r.url, run: { text: r.workflow, url: r.url },
      tone: j.end == null ? 'Running' : 'Idle', note: j.end == null ? 'started' : 'last job ended', at: j.end ?? j.start,
    }));
    return [...new Set(cards.map((c) => machineOf(c.key).vm))].sort(vmOrder).map((vm) => {
      const here = cards.filter((c) => machineOf(c.key).vm === vm);
      const busy = here.filter((c) => c.tone === 'Running');
      const isBusy = (role) => busy.some((c) => c.group === role);
      const { spec } = machineOf(here[0].key);
      return {
        name: vm, url: '', sub: `${busy.length} of ${here.length} busy${spec && ` · ${spec}`}`,
        cards: here.sort((a, b) => isBusy(b.group) - isBusy(a.group) || roleOrder(a.group, b.group) || busy.includes(b) - busy.includes(a)),
      };
    });
  }
  const shows = SHOWS.get(view);
  const milestone = shows && currentMilestone(data.items);
  const items = placeItems(data, model).filter((i) => !shows || (!i.closed && shows(i, milestone))).sort((a, b) => b.updated - a.updated);
  const status = (i) => (i.closed ? 'Done' : i.run || i.hasPull || (model.pipeline && MOVING.has(i.stage)) ? 'In progress' : 'Todo');
  const column = { Stage: (i) => i.stage, State: (i) => i.state, Status: status }[by];
  const card = (i) => {
    const issue = i.pull && pulls.get(i.number)?.branch.match(/^claude\/issue-(\d+)$/)?.[1];
    const lane = model.lanes.get(i.pull && !issue ? `PR ${i.number}` : `#${issue || i.number}`);
    const pull = i.pull ? pulls.get(i.number) || i : lane?.pr;
    const tone = model.pipeline || i.run || i.closed ? i.state : 'Waiting';
    const last = i.run || lane?.runs.at(-1);
    const broken = tone === 'Failed' && lane?.runs.findLast((r) => failed(r.conclusion));
    const id = `${i.pull ? 'PR ' : '#'}${i.number}`;
    return {
      key: id, id: { text: id, url: i.url }, refs: i.pull ? (issue ? [issueRef(issue)] : []) : pull ? [pullRef(pull)] : [], title: i.title, url: i.url,
      state: i.run?.url || broken?.url || (tone === 'Failed' && pull ? `${pull.url}/checks` : i.url), run: last ? { text: runName(last), url: last.url } : null, stage: i.stage, tone,
      note: i.closed ? (i.merged ? 'merged' : 'closed') : i.run ? (i.state === 'Running' ? 'started' : 'queued') : by === 'Stage' || !model.pipeline || (last && runName(last) === i.stage) ? 'updated' : `${i.stage}, updated`,
      at: i.closed || (i.run ? i.run.start : i.updated),
    };
  };
  return { Stage: STAGES, State: STATES, Status: STATUSES }[by].map((name) => ({ name, url: '', cards: items.filter((i) => column(i) === name).map(card) }));
}
