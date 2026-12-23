// The GitHub reader, with a fake API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, github } from '../store.js';

const HOUR = 3_600_000;
function setup(extra = {}) {
  const clock = { now: 1e12 };
  const iso = (t) => new Date(t).toISOString();
  const raw = (id, status) => ({ id, path: '.github/workflows/ci.yml', display_title: 't', status, conclusion: status === 'completed' ? 'success' : null, head_branch: 'x', head_sha: 'a', created_at: iso(clock.now - 1000), run_started_at: iso(clock.now - 1000), updated_at: iso(clock.now), html_url: '', run_attempt: 1 });
  const state = { runs: [raw(1, 'completed'), raw(2, 'in_progress')], error: null, jobs: null, checks: [], issues: () => [], pulls: [{ number: 12, title: 'Fix', state: 'open', head: { ref: 'x', sha: 'a' } }] };
  const calls = [];
  const get = async (path) => {
    calls.push(path);
    if (state.error) throw state.error;
    if (state.hold) await state.hold(path);
    if (path.includes('/pulls?')) return state.pulls;
    if (path.includes('/issues?')) return state.issues(path);
    if (path.includes('head_sha=')) return { workflow_runs: state.checks };
    if (path.includes('/jobs?') && state.jobs) return state.jobs(path);
    if (path.includes('/jobs?')) return { jobs: [{ name: 'j', status: 'completed', conclusion: 'success', started_at: iso(clock.now - 900), completed_at: iso(clock.now), steps: [{ name: 's', conclusion: 'success', started_at: iso(clock.now - 900), completed_at: iso(clock.now) }] }] };
    if (path.includes('/runs?')) {
      const page = Number(path.match(/&page=(\d+)/)[1]);
      return { total_count: state.runs.length, workflow_runs: state.runs.slice((page - 1) * 100, page * 100) };
    }
    throw Object.assign(new Error('gone'), { status: 404 });
  };
  const store = createStore({ repo: 'o/r', get, now: () => clock.now, ...extra });
  const settle = async (hours = 24) => {
    store.read(hours);
    await store.settled();
    return store.read(hours);
  };
  const jobCalls = () => calls.filter((c) => c.includes('/jobs')).map((c) => c.match(/runs\/(\d+)/)[1]).sort();
  return { clock, state, calls, store, settle, jobCalls, raw };
}

test('finished runs are asked for once, running ones again, and nothing before the refresh time', async () => {
  const { clock, store, settle, jobCalls } = setup();
  assert.ok(store.read(24).loading);
  const data = await settle();
  assert.equal(data.runs.length, 2);
  assert.equal(data.runs[0].jobs[0].steps[0].end, 1e12);
  assert.deepEqual(data.prs, [{ number: 12, title: 'Fix', branch: 'x', sha: 'a', open: true, url: undefined }]);
  assert.deepEqual(jobCalls(), ['1', '2']);
  clock.now += 20_000;
  store.read(24);
  assert.equal(store.settled(), null);
  clock.now += 30_000;
  await settle();
  assert.deepEqual(jobCalls(), ['1', '2', '2']);
});

test('an error keeps the board, waits for the next refresh, and clears afterwards', async () => {
  const { clock, state, store, settle, calls } = setup();
  await settle();
  clock.now += 50_000;
  state.error = Object.assign(new Error('bad token'), { status: 401 });
  const data = await settle();
  assert.deepEqual([data.error, data.denied, data.runs.length], ['bad token', true, 2]);
  const before = calls.length;
  store.read(72);
  assert.equal(store.settled(), null);
  assert.equal(calls.length, before);
  state.error = null;
  clock.now += 50_000;
  assert.equal((await settle()).error, '');
});

test('a longer window is loaded at once, and a list cut off by GitHub is reported', async () => {
  const { state, settle, calls, raw } = setup();
  await settle(3);
  const lists = () => calls.filter((c) => c.includes('/runs?')).length;
  const before = lists();
  state.runs = Array.from({ length: 1000 }, (_, i) => raw(i + 1, 'completed'));
  const data = await settle(24);
  assert.equal(lists() - before, 10);
  assert.equal(data.runs.length, 1000);
  assert.equal(data.cut, true);
});

test('after hours in the background nothing in between is missed', async () => {
  const { clock, state, settle, raw } = setup();
  await settle();
  clock.now += 10 * HOUR;
  state.runs = Array.from({ length: 250 }, (_, i) => raw(i + 1, 'completed'));
  assert.equal((await settle()).runs.length, 250);
});

test('a running run that was deleted on GitHub leaves the board', async () => {
  const { clock, state, settle } = setup();
  await settle();
  state.runs = state.runs.slice(0, 1);
  clock.now += 50_000;
  assert.deepEqual((await settle()).runs.map((r) => r.id), [1]);
});

test('the cache spares finished runs and drops old ones', async () => {
  let saved = { '1-1': { end: 1e12 - HOUR, jobs: [] }, '9-1': { end: 1e12 - 100 * HOUR, jobs: [] } };
  const { settle, jobCalls } = setup({ cache: { load: () => saved, save: (x) => { saved = x; } } });
  await settle();
  assert.deepEqual(jobCalls(), ['2']);
  assert.deepEqual(Object.keys(saved), ['1-1']);
});

test('the token goes only to api.github.com, in a GET, and never into an error', async () => {
  const seen = [];
  const answer = (status, headers = {}) => async (url, options) => {
    seen.push([url, options.method ?? 'GET', options.headers.Authorization]);
    return { ok: status === 200, status, headers: new Headers(headers), json: async () => ({ a: 1 }) };
  };
  assert.deepEqual(await github('SECRET', answer(200))('repos/o/r'), { a: 1 });
  assert.deepEqual(seen, [['https://api.github.com/repos/o/r', 'GET', 'Bearer SECRET']]);
  for (const [status, headers, text] of [[401, {}, /expired/], [403, {}, /permission/], [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1000' }, /limit/], [404, {}, /Not found/], [429, {}, /limit/], [502, {}, /502/]]) {
    await assert.rejects(github('SECRET', answer(status, headers))('x'), (e) => text.test(e.message) && e.status === status && !e.message.includes('SECRET'));
  }
});

test('a page left open for days does not ask for old runs again, nor for runs without jobs', async () => {
  const { clock, state, settle, jobCalls, raw } = setup();
  state.runs = [raw(1, 'completed'), raw(2, 'completed')];
  state.jobs = () => ({ jobs: [] });
  await settle(72);
  for (let i = 0; i < 5; i += 1) {
    clock.now += 20 * HOUR;
    await settle(72);
  }
  assert.deepEqual(jobCalls(), ['1', '2']);
});

test('an older run that was started again is found, with the steps of its new attempt', async () => {
  const { clock, state, settle, jobCalls } = setup();
  await settle();
  state.runs = [{ ...state.runs[0], run_attempt: 2, run_started_at: new Date(clock.now + 3 * HOUR).toISOString(), status: 'in_progress', conclusion: null }];
  clock.now += 3 * HOUR + 1000;
  const data = await settle();
  assert.equal(data.runs.find((r) => r.id === 1).attempt, 2);
  assert.equal(jobCalls().filter((id) => id === '1').length, 2);
});

test('the list starts before the window, for runs that were created earlier and still go on', async () => {
  const { clock, settle, calls } = setup();
  await settle(3);
  const asked = decodeURIComponent(calls.find((c) => c.includes('/runs?'))).match(/created=>=([^&]+)/)[1];
  assert.equal(Date.parse(asked), clock.now - 9 * HOUR);
});

test('a run deleted before its jobs load does not block the others', async () => {
  const { state, settle, raw } = setup();
  state.runs = Array.from({ length: 20 }, (_, i) => raw(i + 1, 'completed'));
  state.jobs = (path) => {
    if (path.includes('/runs/1/')) throw Object.assign(new Error('gone'), { status: 404 });
    return { jobs: [] };
  };
  const data = await settle();
  assert.deepEqual([data.error, data.runs.length, data.runs.every((r) => r.jobs)], ['', 19, true]);
});

test('a job that waits is not shown as working', async () => {
  const { state, settle } = setup();
  state.jobs = () => ({ jobs: [{ name: 'j', status: 'waiting', conclusion: null, started_at: new Date(1e12).toISOString(), completed_at: null }] });
  assert.equal((await settle()).runs[0].jobs[0].start, null);
});

test('stop ends a refresh that is under way: no more requests, nothing saved', async () => {
  let saves = 0;
  const { state, store, calls, raw } = setup({ cache: { load: () => ({}), save: () => { saves += 1; } } });
  state.runs = Array.from({ length: 50 }, (_, i) => raw(i + 1, 'completed'));
  state.jobs = () => {
    store.stop();
    return { jobs: [] };
  };
  store.read(24);
  await store.settled();
  const before = calls.length;
  assert.ok(before < 15, String(before)); // five lists, one check and the first jobs, not all fifty
  store.read(24);
  assert.equal(store.settled(), null);
  assert.deepEqual([calls.length, saves], [before, 0]);
});

test('after a rate limit nothing is asked until the time GitHub gave', async () => {
  const { clock, state, store, settle, calls } = setup();
  state.error = Object.assign(new Error('limit'), { status: 403, until: clock.now + HOUR });
  await settle();
  const before = calls.length;
  clock.now += HOUR / 2;
  store.read(24);
  assert.equal(calls.length, before);
  state.error = null;
  clock.now += HOUR;
  assert.equal((await settle()).runs.length, 2);
});

const issue = (number, extra = {}) => ({ number, title: 't', html_url: '', labels: [{ name: 'ready' }], closed_at: null, updated_at: new Date(1e12).toISOString(), ...extra });

test('issues: the open ones and those closed lately, then only what changed', async () => {
  const { clock, state, settle, calls } = setup();
  state.issues = (path) => (path.includes('state=open') ? [issue(1), issue(2, { pull_request: { merged_at: null }, draft: true })] : path.includes('state=closed') ? [issue(3, { closed_at: new Date(1e12 - HOUR).toISOString() }), issue(4, { closed_at: new Date(1e12 - 200 * HOUR).toISOString() })] : [issue(1, { labels: [] })]);
  let data = await settle();
  assert.deepEqual(data.items.map((i) => [i.number, i.pull, i.draft, i.labels.length]), [[1, false, false, 1], [2, true, true, 1], [3, false, false, 1]]);
  const before = calls.length;
  clock.now += 50_000;
  data = await settle();
  assert.deepEqual(calls.slice(before).filter((c) => c.includes('/issues?')).length, 1);
  assert.deepEqual(data.items.map((i) => i.labels.length), [0, 1, 1]);
});

test('a token without issues still shows the runs, and says what is missing', async () => {
  const { state, settle } = setup();
  state.issues = () => { throw Object.assign(new Error('no'), { status: 403, until: 0 }); };
  const data = await settle();
  assert.equal(data.runs.length, 2);
  assert.equal(data.error, '');
  assert.match(data.itemsError, /Issues: read/);
  assert.equal(data.itemsRefused, true);
});

test('the newest run of each check decides whether a pull request failed', async () => {
  const { clock, state, settle, raw } = setup();
  const old = (id, conclusion, workflow, before) => ({ ...raw(id, 'completed'), conclusion, path: `x/${workflow}.yml`, created_at: new Date(1e12 - before).toISOString() });
  state.runs = [];
  state.checks = [old(50, 'failure', 'ci', 9 * HOUR), old(51, 'success', 'ci', 8 * HOUR), old(52, 'failure', 'claude-review', HOUR)];
  assert.equal((await settle()).checks.get('a'), 'ok');
  state.runs = [old(53, 'failure', 'ci', HOUR)];
  clock.now += 50_000;
  assert.equal((await settle()).checks.get('a'), 'failed');
});

test('a clock that runs fast does not hide changes', async () => {
  const { clock, state, settle, calls } = setup();
  state.issues = () => [issue(1, { updated_at: new Date(1e12 - 120_000).toISOString() })];
  await settle();
  clock.now += 50_000;
  await settle();
  const last = calls.filter((c) => c.includes('/issues?state=all')).at(-1);
  assert.equal(Date.parse(last.match(/since=([^&]+)/)[1]), 1e12 - 180_000);
});

test('more items than are read is said, also after the next look', async () => {
  const { clock, state, settle } = setup();
  state.issues = (path) => (path.includes('state=open') ? Array.from({ length: 100 }, (_, i) => issue(i + 1)) : []);
  assert.match((await settle()).itemsError, /newest 1000/);
  clock.now += 50_000;
  assert.match((await settle()).itemsError, /newest 1000/);
});

test('two stores share the request limit and the saved runs', async () => {
  let saved = {};
  const shared = { cache: { load: () => structuredClone(saved), save: (j) => { saved = j; } }, limit: { until: 0, message: '' } };
  const a = setup(shared);
  const b = setup(shared);
  b.state.runs = [b.raw(7, 'completed')];
  await a.settle();
  await b.settle();
  a.clock.now += 50_000;
  await a.settle();
  assert.deepEqual(Object.keys(saved).sort(), ['1-1', '7-1']);
  a.clock.now += 50_000;
  a.state.error = Object.assign(new Error('limit'), { status: 403, until: 1e12 + 500_000 });
  await a.settle();
  const before = b.calls.length;
  b.clock.now += 100_000;
  assert.equal((await b.settle()).error, 'limit');
  assert.equal(b.calls.length, before);
  b.clock.now += 500_000;
  assert.equal((await b.settle()).error, '');
});

test('a branch in a fork is not the branch of the same name here', async () => {
  const { state, settle, raw } = setup();
  const own = { full_name: 'o/r', owner: { login: 'o' } }, fork = { full_name: 'z/r', owner: { login: 'z' } };
  state.runs = [{ ...raw(1, 'completed'), repository: own, head_repository: fork }, { ...raw(2, 'completed'), repository: own, head_repository: own }];
  assert.deepEqual((await settle()).runs.map((r) => r.branch), ['z:x', 'x']);
});

test('a refusal that is over is not reported when the repository is opened again', async () => {
  const { clock, state, store, settle } = setup();
  state.error = Object.assign(new Error('bad token'), { status: 401 });
  assert.equal((await settle()).denied, true);
  state.error = null;
  store.reopen();
  assert.equal(store.read(24).denied, false);
  await store.settled();
  assert.deepEqual([store.read(24).denied, store.read(24).error], [false, '']);
  clock.now += 50_000;
  state.error = Object.assign(new Error('bad token'), { status: 401 });
  assert.equal((await settle()).denied, true);
});

test('without issues the board falls back to the pull requests, and drops them when issues can be read', async () => {
  const { clock, state, settle } = setup();
  const iso = (t) => new Date(t).toISOString();
  const pull = (number, extra) => ({ number, title: 't', state: 'open', html_url: `p${number}`, labels: [{ name: 'conflict' }], draft: false, updated_at: iso(1e12), closed_at: null, merged_at: null, head: { ref: 'x', sha: 'a' }, ...extra });
  const closed = (t) => ({ state: 'closed', closed_at: iso(t), merged_at: iso(t) });
  state.pulls = [pull(1, { draft: true }), pull(2, closed(1e12 - HOUR)), pull(3, closed(1e12 - 200 * HOUR))];
  state.issues = () => { throw Object.assign(new Error('no'), { status: 403, until: 0 }); };
  let data = await settle();
  assert.deepEqual(data.items.map((i) => [i.number, i.url, i.pull, i.draft, i.merged, i.labels]), [[1, 'p1', true, true, false, ['conflict']], [2, 'p2', true, false, true, ['conflict']]]);
  state.issues = () => []; // an answer without the open pull request is a refusal too
  clock.now += 50_000;
  data = await settle();
  assert.deepEqual([data.items.length, data.itemsRefused], [2, true]);
  state.issues = () => [issue(1, { pull_request: { merged_at: null } }), issue(9)];
  clock.now += 50_000;
  data = await settle();
  assert.deepEqual([data.items.map((i) => i.number), data.itemsRefused, data.itemsError], [[1, 9], false, '']);
});

const tick = () => new Promise((done) => setTimeout(done, 5));

test('the lists are asked for together, and slow issues do not hold up the runs', async () => {
  const { state, store, calls, jobCalls } = setup();
  let release;
  const slow = new Promise((done) => { release = done; });
  state.hold = (path) => (path.includes('/issues?') ? slow : null);
  store.read(24);
  assert.deepEqual(['/pulls?', '/issues?', '/runs?'].map((x) => calls.some((c) => c.includes(x))), [true, true, true]);
  await tick();
  assert.deepEqual(jobCalls(), ['1', '2']);
  assert.ok(store.read(24).runs.every((r) => r.jobs));
  release();
  await store.settled();
});

test('the other pages of the runs are asked for at once', async () => {
  const { state, store, calls, raw } = setup();
  state.runs = Array.from({ length: 450 }, (_, i) => raw(i + 1, 'completed'));
  state.hold = (path) => (/runs\?created.*&page=[2-9]/.test(path) ? new Promise(() => {}) : null);
  store.read(24);
  await tick();
  assert.equal(calls.filter((c) => c.includes('/runs?created')).length, 5);
  assert.equal(store.read(24).runs.length, 100); // the newest are there already
});

test('live waits only for what runs now or ended lately, the rest follows behind it', async () => {
  const { state, store, raw } = setup();
  const old = (id) => ({ ...raw(id, 'completed'), created_at: new Date(1e12 - 5 * HOUR).toISOString(), updated_at: new Date(1e12 - 4 * HOUR).toISOString() });
  state.runs = [old(5), old(6), raw(1, 'completed'), raw(2, 'in_progress')];
  let release;
  const slow = new Promise((done) => { release = done; });
  state.hold = (path) => (/runs\/[56]\/jobs/.test(path) ? slow : null);
  store.read(24, false);
  await tick();
  assert.equal(store.read(24, false).loading, 0);
  assert.equal(store.read(24).loading, 2);
  release();
  await store.settled();
  assert.equal(store.read(24).loading, 0);
});

test('the last visit is shown at once and then brought up to date', async () => {
  const kept = {};
  const cache = { load: () => kept.jobs || {}, save: (j) => { kept.jobs = j; }, recall: (repo) => kept[repo], remember: (repo, x) => { kept[repo] = JSON.parse(JSON.stringify(x)); } };
  const first = setup({ cache });
  first.state.issues = () => [issue(1), issue(12, { pull_request: { merged_at: null } })];
  await first.settle();
  const again = setup({ cache });
  again.state.runs = [again.raw(1, 'completed'), again.raw(2, 'completed'), again.raw(3, 'in_progress')];
  again.state.issues = () => [issue(12, { pull_request: { merged_at: null } })];
  let data = again.store.read(24);
  assert.deepEqual([data.stale, data.runs.map((r) => r.id), data.items.map((i) => i.number), data.prs.length], [true, [1, 2], [1, 12], 1]);
  assert.equal(data.runs[0].jobs.length, 1);
  data = await again.settle();
  assert.deepEqual([data.stale, data.runs.map((r) => [r.id, r.status]), data.items.map((i) => i.number)], [false, [[1, 'completed'], [2, 'completed'], [3, 'in_progress']], [12]]);
  assert.equal(setup({ cache, repo: 'o/other' }).store.read(24).runs.length, 0);
});

test('stop leaves no last visit behind, and an unreadable one is ignored', async () => {
  let kept = 0;
  const { store } = setup({ cache: { load: () => ({}), save() {}, recall: () => ({ runs: 'x' }), remember: () => { kept += 1; } } });
  store.read(24);
  store.stop();
  await store.settled();
  assert.equal(kept, 0);
});

test('refused pull requests are not blamed on the issues', async () => {
  const { state, settle } = setup();
  state.issues = () => [issue(1)];
  state.hold = (path) => { if (path.includes('/pulls?')) throw Object.assign(new Error('no pulls'), { status: 403, until: 0 }); };
  const data = await settle();
  assert.deepEqual([data.error, data.itemsRefused, data.itemsError, data.items.length], ['no pulls', false, '', 1]);
});

test('a rate limit counts, also when something else failed before it', async () => {
  const { clock, state, store, settle, calls } = setup();
  state.hold = (path) => {
    if (path.includes('/pulls?')) throw Object.assign(new Error('GitHub answered 500'), { status: 500, until: 0 });
    if (path.includes('/jobs?')) throw Object.assign(new Error('limit'), { status: 403, until: clock.now + HOUR });
  };
  assert.equal((await settle()).error, 'limit');
  const before = calls.length;
  clock.now += 50_000;
  store.read(24);
  assert.equal(calls.length, before);
});

test('a longer window chosen during a refresh is not called complete', async () => {
  const { state, store } = setup();
  let release;
  const slow = new Promise((done) => { release = done; });
  state.hold = (path) => (path.includes('head_sha=') ? slow : null);
  store.read(3);
  await tick();
  assert.equal(store.read(3).loading, 0);
  assert.ok(store.read(72).loading >= 1);
  release();
  await store.settled();
});

test('live goes on while the steps of old runs still load', async () => {
  const { clock, state, store, calls, raw } = setup();
  const old = { ...raw(5, 'completed'), created_at: new Date(1e12 - 5 * HOUR).toISOString(), updated_at: new Date(1e12 - 4 * HOUR).toISOString() };
  state.runs = [old, raw(2, 'in_progress')];
  let release;
  const slow = new Promise((done) => { release = done; });
  state.hold = (path) => (path.includes('/runs/5/jobs') ? slow : null);
  store.read(24, false);
  await tick();
  state.runs = [old, raw(2, 'in_progress'), raw(3, 'in_progress')];
  clock.now += 50_000;
  store.read(24, false);
  await tick();
  assert.ok(store.read(24, false).runs.some((r) => r.id === 3));
  assert.equal(store.read(24).loading, 1);
  assert.equal(calls.filter((c) => c.includes('/runs/5/jobs')).length, 1);
  release();
  await store.settled();
  assert.equal(store.read(24).loading, 0);
});

test('an incomplete picture of the last visit is ignored', () => {
  const { store } = setup({ cache: { load: () => ({}), save() {}, recall: () => ({ runs: [], items: [], checks: [] }), remember() {} } });
  const data = store.read(24);
  assert.deepEqual([data.prs, data.stale], [[], false]);
});

test('a workflow made by GitHub itself keeps its folder, which its page needs', async () => {
  const { state, settle, raw } = setup();
  state.runs = [{ ...raw(1, 'completed'), path: 'dynamic/pages/pages-build-deployment' }, raw(2, 'completed')];
  assert.deepEqual((await settle()).runs.map((r) => [r.workflow, r.file]), [['pages-build-deployment', 'pages/pages-build-deployment'], ['ci', 'ci.yml']]);
});

const oldRun = (raw, id) => ({ ...raw(id, 'completed'), created_at: new Date(1e12 - 5 * HOUR).toISOString(), updated_at: new Date(1e12 - 4 * HOUR).toISOString() });

test('steps that arrive after the runs were listed again are not lost', async () => {
  const { state, store, raw } = setup();
  state.runs = [oldRun(raw, 5), raw(2, 'in_progress')];
  let release;
  const slow = new Promise((done) => { release = done; });
  state.hold = (path) => (path.includes('/runs/5/jobs') ? slow : null);
  store.read(24);
  await tick();
  store.read(72); // lists the whole longer time
  await tick();
  release();
  await store.settled();
  const data = store.read(72);
  assert.deepEqual([data.loading, data.runs.map((r) => Boolean(r.jobs))], [0, [true, true]]);
});

test('steps of old runs that could not be loaded stay reported when the rest went well', async () => {
  const { clock, state, store, settle, raw } = setup();
  state.runs = [oldRun(raw, 5), raw(2, 'in_progress')];
  let release;
  const slow = new Promise((done) => { release = done; });
  state.hold = (path) => {
    if (path.includes('/runs/5/jobs')) throw Object.assign(new Error('GitHub answered 502'), { status: 502, until: 0 });
    return path.includes('head_sha=') ? slow : null;
  };
  store.read(24);
  await tick();
  release();
  await store.settled();
  assert.equal(store.read(24).error, 'GitHub answered 502');
  state.hold = null;
  clock.now += 50_000;
  const data = await settle();
  assert.deepEqual([data.error, data.runs.every((r) => r.jobs)], ['', true]);
});

test('a request limit also stops the steps of old runs that still wait', async () => {
  const { clock, state, store, raw, jobCalls } = setup();
  state.runs = [...Array.from({ length: 60 }, (_, i) => oldRun(raw, i + 10)), raw(2, 'in_progress')];
  let release;
  const slow = new Promise((done) => { release = done; });
  state.hold = (path) => (/runs\/\d\d\/jobs/.test(path) ? slow : null);
  store.read(24);
  await tick();
  const before = jobCalls().length;
  const old = state.hold;
  state.hold = (path) => { if (path.includes('/runs?created')) throw Object.assign(new Error('limit'), { status: 403, until: clock.now + HOUR }); return old(path); };
  clock.now += 50_000;
  store.read(24);
  await tick();
  release();
  await store.settled();
  assert.deepEqual([jobCalls().length, store.read(24).error], [before, 'limit']);
});
