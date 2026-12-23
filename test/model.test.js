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

test('a full board gives a new lane the longest quiet column and reports what does not fit', () => {
  const m = buildModel({ prs: [], runs: [
    run(1, 'claude-plan', 'claude-plan issue 1', { end: 5 }), run(2, 'claude-plan', 'claude-plan issue 2', { end: 50 }),
    run(10, 'claude-plan', 'claude-plan issue 3', { end: 40 }), run(20, 'claude-plan', 'claude-plan issue 4', { end: 30 }),
  ] });
  const plan = assignColumns(m, 2);
  assert.deepEqual(columnsAt(plan, 2, 0), [null, null]);
  assert.deepEqual(columnsAt(plan, 2, 3), ['#1', '#2']);
  assert.deepEqual(columnsAt(plan, 2, 20), ['#3', '#2']);
  assert.deepEqual(plan.hidden.map((r) => r.lane), ['#4']);
});

test('steps that never got an end stop with their run', () => {
  const m = buildModel({ prs: [], runs: [run(1, 'ci', 'x', { conclusion: 'cancelled', jobs: [{ name: 'j', conclusion: 'cancelled', start: 2, end: null, steps: [{ name: 'A', conclusion: null, start: 3, end: null }] }] })] });
  assert.equal(m.steps[0].end, 11);
});
