// Sorts issues, pull requests, runs and runners into columns. Pure: used by the page and by the tests.
import { failed } from './model.js';

export const STAGES = ['Proposed', 'Assess', 'Plan', 'Design', 'Ready', 'Build', 'Review', 'UI review', 'Gate', 'Needs you', 'Parked', 'Done'];
export const STATES = ['Queued', 'Running', 'Waiting', 'Blocked', 'Failed', 'Done'];
const STATUSES = ['Todo', 'In progress', 'Done'];
const RUN_STAGE = {
  'claude-assess': 'Assess', 'claude-design': 'Design', 'claude-plan': 'Plan', 'claude-worker': 'Build', 'claude-resolve': 'Build',
  'claude-review': 'Review', 'claude-ui-review': 'UI review', 'claude-gate': 'Gate',
};
const MOVING = new Set(['Assess', 'Plan', 'Design', 'Build', 'Review', 'UI review', 'Gate']);

export const groupings = (pipeline) => [...(pipeline ? ['Stage', 'State'] : []), 'Status', 'Workflow', 'Machine'];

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
  return items.filter((i) => !i.labels.includes('claude-dashboard') && !i.labels.includes('claude-health')).map((i) => {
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

// Returns [{ name, cards: [{ id, title, url, tone, note, at }] }]. `tone` is one of STATES, or Cancelled, Skipped or Idle.
export function boardColumns(by, data, model) {
  if (by === 'Workflow') {
    const names = [...new Set(model.runs.map((r) => r.workflow))].sort();
    return names.map((name) => ({
      name,
      cards: model.runs.filter((r) => r.workflow === name).sort((a, b) => b.start - a.start)
        .map((r) => ({ id: r.lane || '', title: r.title, url: r.url, tone: runTone(r), note: `${runWord(r)},`, at: r.start })),
    }));
  }
  if (by === 'Machine') {
    const last = new Map();
    for (const r of model.runs) for (const j of r.jobs) {
      if (!j.runner || j.start == null) continue;
      const known = last.get(j.runner);
      const later = known && ((known.j.end ?? Infinity) - (j.end ?? Infinity) || known.j.start - j.start);
      if (!known || later < 0) last.set(j.runner, { j, r });
    }
    const cards = [...last].sort(([a], [b]) => a.localeCompare(b)).map(([name, { j, r }]) => ({
      id: name, title: `${r.lane ? `${r.lane} ` : ''}${j.name}`, url: r.url, tone: j.end == null ? 'Running' : 'Idle', note: j.end == null ? 'started' : 'last job ended', at: j.end ?? j.start,
    }));
    return [{ name: 'Busy', cards: cards.filter((c) => c.tone === 'Running') }, { name: 'Idle', cards: cards.filter((c) => c.tone !== 'Running') }];
  }
  const items = placeItems(data, model).sort((a, b) => b.updated - a.updated);
  const status = (i) => (i.closed ? 'Done' : i.run || i.hasPull || (model.pipeline && MOVING.has(i.stage)) ? 'In progress' : 'Todo');
  const column = { Stage: (i) => i.stage, State: (i) => i.state, Status: status }[by];
  return { Stage: STAGES, State: STATES, Status: STATUSES }[by].map((name) => ({
    name,
    cards: items.filter((i) => column(i) === name).map((i) => ({
      id: `${i.pull ? 'PR ' : '#'}${i.number}`, title: i.title, url: i.run?.url || i.url, stage: i.stage, tone: model.pipeline || i.run || i.closed ? i.state : 'Waiting',
      note: i.closed ? (i.merged ? 'merged' : 'closed') : i.run ? `${i.run.stationName} ${i.state.toLowerCase()} since` : by === 'Stage' || !model.pipeline ? 'updated' : `${i.stage}, updated`,
      at: i.closed || (i.run ? i.run.start : i.updated),
    })),
  }));
}
