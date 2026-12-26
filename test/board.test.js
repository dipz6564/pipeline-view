// Issues, pull requests, runs and runners to columns.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildModel } from '../model.js';
import { boardColumns, groupings, laneUrl, placeItems } from '../board.js';

const item = (number, labels = [], extra = {}) => ({ number, title: `t${number}`, url: '', labels, pull: false, draft: false, merged: false, closed: null, updated: number, ...extra });
const run = (id, workflow, title, extra = {}) => ({ id, attempt: 1, workflow, title, status: 'completed', conclusion: 'success', branch: 'main', sha: 'c', url: `run${id}`, start: id, end: id + 10, jobs: [], ...extra });
const place = (items, { prs = [], checks = new Map(), runs = [] } = {}) => placeItems({ items, prs, checks }, buildModel({ prs, runs: [run(1, 'claude-gate', 'claude-gate'), ...runs] })).map((i) => `${i.stage}/${i.state}`);

test('labels place an open issue', () => {
  const cases = [
    [[], 'Proposed/Waiting'], [['ready'], 'Ready/Waiting'], [['ready', 'retry-1'], 'Ready/Failed'], [['ready', 'design:ui'], 'Design/Waiting'],
    [['ready', 'design:ui', 'design:approved'], 'Ready/Waiting'], [['needs-human', 'ready'], 'Needs you/Waiting'], [['parked-go-live', 'needs-human'], 'Parked/Waiting'], [['in-progress'], 'Build/Running'],
  ];
  assert.deepEqual(place(cases.map(([l], n) => item(n + 1, l))), cases.map((c) => c[1]));
});

test('an issue shows where its pull request is, and a failed check shows', () => {
  const prs = [{ number: 12, title: '', branch: 'claude/issue-7', sha: 'a' }];
  const items = [item(7, ['ready']), item(12, ['review:pass'], { pull: true })];
  assert.deepEqual(place(items, { prs }), ['Gate/Waiting', 'Gate/Waiting']);
  assert.deepEqual(place(items, { prs, checks: new Map([['a', 'failed']]) }), ['Gate/Failed', 'Gate/Failed']);
  assert.deepEqual(place([item(13, ['needs-approval'], { pull: true }), item(14, ['needs-approval', 'approved-merge'], { pull: true }), item(15, [], { pull: true, draft: true }), item(16, ['review:block'], { pull: true })]), ['Needs you/Waiting', 'Review/Waiting', 'Build/Waiting', 'Review/Failed']);
});

test('a run that is going wins over the labels; a closed item is done', () => {
  const going = { status: 'in_progress', conclusion: null, end: null };
  assert.deepEqual(place([item(7, ['ready']), item(8, ['ready']), item(9, ['ready'], { closed: 5 })], { runs: [
    run(2, 'claude-worker', 'claude-worker lane 1 issue 7', going), run(3, 'claude-plan', 'claude-plan issue 8', { ...going, status: 'queued' }), run(4, 'claude-plan', 'claude-plan issue 9', going),
  ] }), ['Build/Running', 'Plan/Queued', 'Done/Done']);
});

test('every item is in exactly one column, whatever the grouping', () => {
  const data = { prs: [], checks: new Map(), items: [item(1), item(2, ['ready']), item(3, ['needs-human']), item(4, ['parked-go-live']), item(5, [], { pull: true }), item(6, [], { closed: 9 })] };
  for (const runs of [[run(1, 'claude-gate', 'g')], [run(1, 'tests', 'g')]]) {
    const model = buildModel({ prs: [], runs });
    for (const by of groupings(model.pipeline).filter((b) => !['Workflow', 'Machine'].includes(b))) {
      assert.deepEqual(boardColumns(by, data, model).flatMap((c) => c.cards.map((k) => k.id.text)).sort(), ['#1', '#2', '#3', '#4', '#6', 'PR 5'], by);
    }
  }
});

test('runs by workflow, and runners by what they do now', () => {
  const job = (runner, start, end) => ({ name: 'j', runner, conclusion: null, start, end, steps: [] });
  const model = buildModel({ prs: [], runs: [run(1, 'tests', 'one', { jobs: [job('m1', 1, 5), job('m2', 1, 5)] }), run(2, 'tests', 'two', { conclusion: 'failure', jobs: [job('m1', 6, null), job('', 6, null)] })] });
  assert.deepEqual(boardColumns('Workflow', {}, model).map((c) => [c.name, c.cards.map((k) => [k.title, k.tone])]), [['tests', [['two', 'Failed'], ['one', 'Done']]]]);
  assert.deepEqual(boardColumns('Machine', {}, model).map((c) => [c.name, c.cards.map((k) => [k.id.text, k.tone])]), [['Busy', [['m1', 'Running']]], ['Idle', [['m2', 'Idle']]]]);
});

test('a run that was cancelled or skipped is not counted as waiting', () => {
  const ended = ['cancelled', 'neutral', 'action_required'];
  const model = buildModel({ prs: [], runs: ended.map((conclusion, i) => run(i + 1, 'tests', conclusion, { conclusion })) });
  assert.deepEqual(boardColumns('Workflow', {}, model)[0].cards.map((k) => [k.title, k.tone]).sort(), [['action_required', 'Waiting'], ['cancelled', 'Cancelled'], ['neutral', 'Skipped']]);
});

test('a repository without the pipeline gets its own workflows as stations, and main is a thread', () => {
  const runs = [run(1, 'tests', 'a'), run(2, 'tests', 'b', { branch: 'x' }), run(3, 'pages', 'c')];
  const m = buildModel({ prs: [], runs });
  assert.deepEqual([m.pipeline, m.stations.map((s) => s.name), m.control.length, m.runs.map((r) => r.lane)], [false, ['tests', 'pages'], 0, ['main', 'x', 'main']]);
  const many = buildModel({ prs: [], runs: Array.from({ length: 9 }, (_, i) => run(i + 1, `w${i}`, 't')) });
  assert.deepEqual([many.stations.length, many.control.map((c) => c.key), many.runs.filter((r) => !r.lane).length], [8, ['other'], 1]);
});

test('a quiet hour keeps the pipeline layout, and a pull request from main does not take the runs of main', () => {
  assert.equal(buildModel({ prs: [{ number: 3, title: '', branch: 'claude/issue-2', sha: 'z' }], runs: [run(1, 'ci', 'a')] }).pipeline, true);
  assert.deepEqual(buildModel({ prs: [{ number: 5, title: '', branch: 'main', sha: 'z' }], runs: [run(1, 'tests', 'a')] }).runs.map((r) => r.lane), ['main']);
});

test('the runs of a pull request stay in its thread, whatever its branch is called', () => {
  const lanes = (prs, runs) => buildModel({ prs, runs: [run(1, 'claude-gate', 'claude-gate'), ...runs] }).runs.slice(1).map((r) => r.lane);
  const fork = [{ number: 5, title: '', branch: 'z:patch-1', sha: 'z' }];
  assert.deepEqual(lanes(fork, [run(2, 'ci', 'Fix', { branch: 'z:patch-1' }), run(3, 'ci', 'Merge pull request #5 from z/patch-1')]), ['PR 5', 'PR 5']);
  assert.deepEqual(lanes([{ number: 6, title: '', branch: 'z:main', sha: 'z' }], [run(2, 'ci', 'Merge pull request #6 from z/main')]), ['PR 6']);
  assert.deepEqual(lanes([{ number: 7, title: '', branch: 'claude/issue-3', sha: 'z' }], [run(2, 'ci', 'Merge pull request #7 from o/claude/issue-3')]), ['#3']);
  const main = { prs: [{ number: 5, title: '', branch: 'main', sha: 'z' }], runs: [run(2, 'claude-review', 'claude-review pr 5', { status: 'in_progress', conclusion: null, end: null })] };
  assert.deepEqual(lanes(main.prs, main.runs), ['PR 5']);
  assert.deepEqual(place([item(5, [], { pull: true })], main), ['Review/Running']);
});

test('a run named by a commit goes to the open, newest pull request on that commit', () => {
  const pr = (number, open) => ({ number, title: '', branch: `b${number}`, sha: 'd'.repeat(40), open });
  const lane = (...prs) => buildModel({ prs, runs: [run(1, 'claude-gate', `claude-gate ${'d'.repeat(40)}`)] }).runs[0].lane;
  assert.deepEqual([lane(pr(8, true), pr(5, false)), lane(pr(8, false), pr(5, true)), lane(pr(8, true), pr(5, true))], ['PR 8', 'PR 5', 'PR 8']);
});

test('every part of a card leads to its own page', () => {
  const prs = [{ number: 12, title: '', branch: 'claude/issue-7', sha: 'a', open: true, url: 'pull12' }];
  const items = [item(7, ['ready'], { url: 'issue7' }), item(12, [], { pull: true, url: 'pull12' })];
  const runs = [run(1, 'claude-gate', 'g'), run(2, 'claude-review', 'claude-review pr 12', { status: 'in_progress', conclusion: null, end: null, file: 'claude-review.yml', sha: 'f'.repeat(40), jobs: [{ name: 'look', runner: 'm1', url: 'job1', conclusion: null, start: 5, end: null, steps: [] }] })];
  const model = buildModel({ prs, runs });
  const data = { repo: 'o/r', prs, items, checks: new Map() };
  const cards = (by) => boardColumns(by, data, model).flatMap((c) => c.cards);
  const [issue, pull] = ['#7', 'PR 12'].map((id) => cards('Stage').find((k) => k.id.text === id));
  assert.deepEqual([issue.id.url, issue.url, issue.refs, issue.state, issue.run], ['issue7', 'issue7', [{ text: 'PR 12', url: 'pull12' }], 'run2', { text: 'Review', url: 'run2' }]);
  assert.deepEqual([pull.id.url, pull.url, pull.refs], ['pull12', 'pull12', [{ text: '#7', url: 'https://github.com/o/r/issues/7' }]]);
  const flow = cards('Workflow').find((k) => k.url === 'run2');
  assert.deepEqual([flow.id, flow.refs, flow.state], [{ text: '#7', url: 'https://github.com/o/r/issues/7' }, [{ text: 'PR 12', url: 'pull12' }, { text: 'fffffff', url: `https://github.com/o/r/commit/${'f'.repeat(40)}` }], 'run2']);
  assert.equal(boardColumns('Workflow', data, model).find((c) => c.name === 'claude-review').url, 'https://github.com/o/r/actions/workflows/claude-review.yml');
  const machine = cards('Machine')[0];
  assert.deepEqual([machine.id, machine.title, machine.url, machine.refs[0].text, machine.run], [{ text: 'm1', url: '' }, 'look', 'job1', '#7', { text: 'claude-review', url: 'run2' }]);
});

test('a failed item leads to what failed', () => {
  const prs = [{ number: 5, title: '', branch: 'x', sha: 'a', open: true, url: 'pull5' }];
  const data = { repo: 'o/r', prs, items: [item(5, [], { pull: true, url: 'pull5' })], checks: new Map([['a', 'failed']]) };
  const card = (runs) => boardColumns('State', data, buildModel({ prs, runs: [run(1, 'claude-gate', 'g'), ...runs] })).find((c) => c.name === 'Failed').cards[0];
  assert.equal(card([]).state, 'pull5/checks');
  assert.equal(card([run(2, 'ci', 'a', { branch: 'x', conclusion: 'failure' }), run(3, 'ci', 'b', { branch: 'x' })]).state, 'run2');
});

test('a lane has the page of its issue, pull request or branch', () => {
  assert.deepEqual(['#7', 'PR 12', 'fix/a b', 'someone:main'].map((lane) => laneUrl('o/r', lane)), [
    'https://github.com/o/r/issues/7', 'https://github.com/o/r/pull/12', 'https://github.com/o/r/tree/fix/a%20b', '',
  ]);
});
