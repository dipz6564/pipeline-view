// The GitHub reader, with a fake API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, github } from '../store.js';

const HOUR = 3_600_000;
function setup(extra = {}) {
  const clock = { now: 1e12 };
  const iso = (t) => new Date(t).toISOString();
  const raw = (id, status) => ({ id, path: '.github/workflows/ci.yml', display_title: 't', status, conclusion: status === 'completed' ? 'success' : null, head_branch: 'x', head_sha: 'a', created_at: iso(clock.now - 1000), run_started_at: iso(clock.now - 1000), updated_at: iso(clock.now), html_url: '', run_attempt: 1 });
  const state = { runs: [raw(1, 'completed'), raw(2, 'in_progress')], error: null, jobs: null };
  const calls = [];
  const get = async (path) => {
    calls.push(path);
    if (state.error) throw state.error;
    if (path.includes('/pulls?')) return [{ number: 12, title: 'Fix', head: { ref: 'x', sha: 'a' } }];
    if (path.includes('/jobs?') && state.jobs) return state.jobs(path);
    if (path.includes('/jobs?')) return { jobs: [{ name: 'j', status: 'completed', conclusion: 'success', started_at: iso(clock.now - 900), completed_at: iso(clock.now), steps: [{ name: 's', conclusion: 'success', started_at: iso(clock.now - 900), completed_at: iso(clock.now) }] }] };
    if (path.includes('/runs?')) {
      const page = Number(path.match(/&page=(\d+)/)[1]);
      return { workflow_runs: state.runs.slice((page - 1) * 100, page * 100) };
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
  assert.deepEqual(data.prs, [{ number: 12, title: 'Fix', branch: 'x', sha: 'a' }]);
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
  assert.ok(before < 12, String(before));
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
