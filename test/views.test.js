// The views of the board: which issues and pull requests each one shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildModel } from '../model.js';
import { EVERYTHING, VIEWS, boardColumns, currentMilestone } from '../board.js';
import { createStore } from '../store.js';

const item = (number, labels = [], extra = {}) => ({ number, title: `t${number}`, url: '', labels, pull: false, draft: false, merged: false, closed: null, updated: number, milestone: null, ...extra });
const run = (id, workflow, title, extra = {}) => ({ id, attempt: 1, workflow, title, status: 'completed', conclusion: 'success', branch: 'main', sha: 'c', url: `run${id}`, start: id, end: id + 10, jobs: [], ...extra });
const phase = (title, open = true) => ({ title, open });

const items = [
  item(1, ['bug', 'p1'], { milestone: phase('M2 Later') }),
  item(2, ['epic', 'p0'], { milestone: phase('M10 Last') }),
  item(3, ['ready', 'retry-1']),
  item(4, ['needs-human']),
  item(5, ['ready'], { milestone: phase('M2 Later') }),
  item(6, ['bug', 'p0', 'epic', 'retry-2', 'needs-human'], { closed: 9, milestone: phase('M2 Later') }),
  item(11, ['needs-approval'], { pull: true }),
  item(12, ['needs-approval', 'approved-merge'], { pull: true }),
  item(13, ['review:block', 'bug', 'p0'], { pull: true }),
  item(14, ['conflict'], { pull: true }),
  item(15, ['changes-needed'], { pull: true }),
  item(16, ['needs-approval'], { pull: true, merged: true, closed: 9 }),
];
const going = { status: 'in_progress', conclusion: null, end: null };
const model = buildModel({ prs: [], runs: [run(1, 'claude-gate', 'claude-gate'), run(2, 'claude-worker', 'claude-worker lane 1 issue 5', going)] });
const data = { items, prs: [], checks: new Map() };
const shown = (view, by = 'Stage') => boardColumns(by, data, model, view).flatMap((c) => c.cards.map((k) => Number(k.id.text.replace(/\D/g, '')))).sort((a, b) => a - b);

test('each view shows its own items, and only open ones', () => {
  const expected = {
    [EVERYTHING]: items.map((i) => i.number),
    'My approvals': [11],
    'Needs you': [4, 11],
    Stuck: [3, 13, 14, 15],
    'Current milestone': [1, 5],
    'Running now': [5],
    Backlog: [1, 3, 4, 5],
    Epics: [2],
    Urgent: [1, 2],
    'Bug triage': [1],
    'Open PRs': [11, 12, 13, 14, 15],
  };
  assert.deepEqual(Object.keys(expected), VIEWS);
  for (const view of VIEWS) for (const by of ['Stage', 'State', 'Status']) assert.deepEqual(shown(view, by), expected[view], `${view} by ${by}`);
});

test('without a view, or with an unknown one, everything is shown', () => {
  assert.deepEqual(shown(undefined), shown(EVERYTHING));
  assert.deepEqual(shown('toString'), shown(EVERYTHING));
});

test('the current milestone is the first open one that has open issues, in the order people count', () => {
  const of = (...milestones) => currentMilestone(milestones.map((milestone, n) => item(n + 1, [], { milestone })));
  assert.equal(of(phase('M10'), phase('M2')), 'M2');
  assert.equal(of(phase('M1', false), phase('M2')), 'M2');
  assert.equal(currentMilestone([item(1, [], { closed: 5, milestone: phase('M1') }), item(2, [], { pull: true, milestone: phase('M2') }), item(3, [], { milestone: phase('M3') })]), 'M3');
  assert.equal(currentMilestone([item(1, ['claude-dashboard'], { milestone: phase('M1') }), item(2, [], { milestone: phase('M2') })]), 'M2');
  assert.equal(currentMilestone([item(1), { ...item(2), milestone: undefined }]), '');
});

test('without a milestone that view is empty, not everything', () => {
  const none = { ...data, items: [item(1), { ...item(2), milestone: undefined }] };
  assert.deepEqual(boardColumns('Stage', none, model, 'Current milestone').flatMap((c) => c.cards), []);
});

test('the milestone of an issue comes from GitHub', async () => {
  const raw = (number, milestone) => ({ number, title: 't', html_url: 'u', labels: [], updated_at: '2026-01-01T00:00:00Z', closed_at: null, milestone });
  const get = async (path) => {
    if (path.includes('/actions/runs')) return { total_count: 0, workflow_runs: [] };
    return path.includes('/issues?state=open') ? [raw(1, { title: 'M1', state: 'open' }), raw(2, { title: 'M0', state: 'closed' }), raw(3, null)] : [];
  };
  const store = createStore({ repo: 'o/r', get, now: () => Date.parse('2026-01-02T00:00:00Z') });
  store.read(24);
  await store.settled();
  assert.deepEqual(store.read(24).items.map((i) => i.milestone), [phase('M1'), phase('M0', false), null]);
});
