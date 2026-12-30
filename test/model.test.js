// Run records to lanes, stations and steps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assignColumns, buildModel, columnsAt, kindOf, stateAt } from '../model.js';

const sha = 'a'.repeat(40);
const prs = [{ number: 12, title: 'Fix it', branch: 'claude/issue-7', sha, state: 'OPEN' }, { number: 13, title: 'Other', branch: 'feature/x', sha: 'b'.repeat(40), state: 'OPEN' }];
const run = (id, workflow, title, extra = {}) => ({ id, attempt: 1, workflow, title, status: 'completed', conclusion: 'success', branch: 'main', sha: 'c'.repeat(40), url: '', start: id, end: id + 10, jobs: [], ...extra });

test('every run lands in the lane of its issue or PR, and the rest in the control room', () => {
  const m = buildModel({ prs, runs: [
    run(1, 'claude-worker', 'claude-worker lane 2 issue 7'),
    run(2, 'claude-review', 'claude-review PR 12'),
    run(3, 'claude-ui-review', `claude-ui-review ${sha}`),
    run(4, 'ci', 'Fix it', { branch: 'claude/issue-7' }),
    run(5, 'claude-sync', 'Merge pull request #12 from o/claude/issue-7'),
    run(6, 'claude-review', 'claude-review PR 13'),
    run(7, 'claude-review', 'claude-review PR 99'),
    run(8, 'claude-worker', 'claude-worker route'),
    run(9, 'brand-new', 'brand-new'),
    run(10, 'claude-review', 'claude-review PR 12', { conclusion: 'skipped' }),
    run(100200300, 'ci', 'Fix it', { branch: 'claude/issue-7' }),
    run(100200399, 'post-merge', 'post-merge ci 100200300 attempt 2'),
  ] });
  assert.deepEqual(m.runs.map((r) => [r.lane, r.station]), [
    ['#7', 'build'], ['#7', 'review'], ['#7', 'ui'], ['#7', 'ci'], ['#7', 'merge'], ['PR 13', 'review'], ['PR 99', 'review'], [null, 'route'], [null, 'other'], ['#7', 'ci'], ['#7', 'merge'],
  ]);
  assert.equal(m.lanes.get('#7').title, 'Fix it');
});

test('steps are sorted by what they use', () => {
  const names = new Set(['Review', 'Post Review', 'Build it', 'Post Build it', 'Check out the PR as data', 'Post Check out the PR as data']);
  const kind = (name, workflow = 'claude-review') => kindOf(name, names, workflow);
  assert.equal(kind('Review'), 'claude');
  assert.equal(kind('Build it', 'claude-worker'), 'claude');
  assert.equal(kind('Post Review'), 'runner');
  assert.equal(kind('Check out the PR as data'), 'git');
  assert.equal(kind('Check the PR (go or no-go, the branch)'), 'test');
  assert.equal(kind('Run docker compose --env-file .env.ci build'), 'build');
  assert.equal(kind('UI check (harness tests, then the routes)'), 'test');
  assert.equal(kind('Hand the answer to the post job'), 'files');
  assert.equal(kind('Post verdict'), 'github');
});

test('skipped steps make no ball, failed ones are marked, unfinished ones stay open', () => {
  const steps = [{ name: 'A', conclusion: 'skipped', start: 1, end: 1 }, { name: 'B', conclusion: 'failure', start: 2, end: 3 }, { name: 'C', conclusion: null, start: 4, end: null }, { name: 'D', conclusion: null, start: null, end: null }];
  const m = buildModel({ prs, runs: [run(1, 'ci', 'x', { end: null, status: 'in_progress', conclusion: null, jobs: [{ name: 'j', conclusion: null, start: 2, end: null, steps }] })] });
  assert.deepEqual(m.steps.map((s) => [s.name, s.failed, s.end]), [['B', true, 3], ['C', false, Infinity]]);
  assert.deepEqual([0, 1, 2].map((t) => stateAt(m.runs[0], t)), ['none', 'waiting', 'working']);
});

test('a full board gives a new lane the longest quiet column, and what does not fit a row below while it runs', () => {
  const m = buildModel({ prs: [], runs: [
    run(1, 'claude-plan', 'claude-plan issue 1', { end: 5 }), run(2, 'claude-plan', 'claude-plan issue 2', { end: 50 }),
    run(10, 'claude-plan', 'claude-plan issue 3', { end: 40 }), run(20, 'claude-plan', 'claude-plan issue 4', { end: 30 }),
  ] });
  const plan = assignColumns(m, 2);
  assert.deepEqual(columnsAt(plan, 2, 0), [null, null]);
  assert.deepEqual(columnsAt(plan, 2, 3), ['#2', '#1']);
  assert.deepEqual(columnsAt(plan, 2, 19), ['#3', '#2']);
  assert.deepEqual(columnsAt(plan, 2, 25), ['#4', '#3', '#2']);
  assert.deepEqual(columnsAt(plan, 2, 30), ['#3', '#2']);
});

test('rows below close up when one ends, are used again, and a lane goes back up when there is room', () => {
  const go = (start, n, end) => run(start, 'claude-plan', `claude-plan issue ${n}`, { end });
  const plan = assignColumns(buildModel({ prs: [], runs: [go(1, 1, 50), go(2, 2, 10), go(3, 3, 20), go(4, 3, 30), go(12, 4, 15), go(40, 3, 60), go(41, 5, null)] }), 1);
  const at = (t) => columnsAt(plan, 1, t);
  assert.deepEqual([5, 11, 13, 25, 35, 45].map(at), [['#3', '#2', '#1'], ['#3', '#1'], ['#4', '#3', '#1'], ['#3', '#1'], ['#1'], ['#5', '#3', '#1']]);
  const back = assignColumns(buildModel({ prs: [], runs: [go(1, 1, 10), go(2, 2, 12), go(20, 2, 30)] }), 1);
  assert.deepEqual([5, 11, 25].map((t) => columnsAt(back, 1, t)), [['#2', '#1'], ['#2', '#1'], ['#2']]);
});

test('rows go by issue or PR number, the highest first, then branches, then empty rows', () => {
  const lane = (start, title, branch = 'main') => run(start, 'claude-plan', title, { branch });
  const m = buildModel({ prs: [], runs: [lane(1, 'claude-plan issue 9'), lane(2, 'x', 'feature/y'), lane(3, 'claude-review PR 101'), lane(4, 'claude-plan issue 10')] });
  assert.deepEqual(columnsAt(assignColumns(m, 5), 5, 8), ['PR 101', '#10', '#9', 'feature/y', null]);
});

test('steps that never got an end stop with their run', () => {
  const m = buildModel({ prs: [], runs: [run(1, 'ci', 'x', { conclusion: 'cancelled', jobs: [{ name: 'j', conclusion: 'cancelled', start: 2, end: null, steps: [{ name: 'A', conclusion: null, start: 3, end: null }] }] })] });
  assert.equal(m.steps[0].end, 11);
});
