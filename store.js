// Reads a repository's workflow runs, jobs and pull requests from the GitHub API, straight from the browser.
// Read-only: every request is a GET.

import { failed } from './model.js';

const REFRESH = 45_000;
const PARALLEL = 6;
const HOUR = 3_600_000;
const KEEP = 73 * HOUR; // finished runs are forgotten after this; the longest window is 72 hours
const CLOSED = 168 * HOUR; // closed issues and pull requests stay on the board this long
const RELIST = 600_000; // the whole window is listed again this often, to catch older runs that were started again
const EARLIER = 6 * HOUR; // a run can be created this long before the window and still be active in it
const ms = (iso) => (iso && !iso.startsWith('0001') ? Date.parse(iso) : null);

export function github(token, fetcher = fetch) {
  return async (path) => {
    const res = await fetcher(`https://api.github.com/${path}`, { headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (res.ok) return res.json();
    const said = (await res.json().catch(() => null))?.message || '';
    let message = `GitHub answered ${res.status}`;
    let until = 0;
    if (res.status === 401) message = 'GitHub does not accept this token. It may have expired.';
    else if (res.status === 429 || (res.status === 403 && (/rate limit/i.test(said) || res.headers.get('x-ratelimit-remaining') === '0'))) {
      const spent = res.headers.get('x-ratelimit-remaining') === '0';
      until = spent ? Number(res.headers.get('x-ratelimit-reset')) * 1000 : Date.now() + 90_000;
      message = `GitHub's request limit is reached. Trying again at ${new Date(until).toLocaleTimeString()}.`;
    }
    else if (res.status === 403) message = 'The token lacks a permission. It needs read access to Actions, Pull requests and Issues.';
    else if (res.status === 404) message = 'Not found. Check the repository name, and that the token may read it.';
    throw Object.assign(new Error(message), { status: res.status, until });
  };
}

// `limit` is shared by the stores of one token: when GitHub refuses one, the others wait as well. `cache` is shared too.
export function createStore({ repo, get: fetchJson, cache = { load: () => ({}), save() {} }, limit = { until: 0, message: '' }, now = Date.now }) {
  const runs = new Map();
  const jobs = new Map(Object.entries(cache.load())); // "id-attempt" -> { end, jobs } of a finished run
  let prs = [];
  let prsAt = -Infinity;
  const items = new Map(); // issues and pull requests, with their labels
  const checks = new Map(); // commit -> 'failed' or 'ok'
  const checkRuns = new Map(); // commit -> its newest finished run of each workflow
  let itemsWholeAt = -Infinity;
  let itemsCut = '';
  let itemsError = '';
  let since = Infinity;
  let listedAt = 0;
  let wholeAt = -Infinity;
  let stopped = false;
  let error = '';
  let denied = false;
  let cut = false;
  let missing = 0;
  let working = null;
  let refreshedAt = -Infinity;

  const get = (path) => {
    if (stopped) throw new Error('Stopped');
    return fetchJson(path);
  };
  const keyOf = (r) => `${r.id}-${r.attempt}`;
  // The branch of a fork is written "owner:branch", so that it is not taken for the branch of the same name here.
  const runBranch = (r) => (r.head_repository && r.repository && r.head_repository.full_name !== r.repository.full_name ? `${r.head_repository.owner.login}:${r.head_branch}` : r.head_branch);
  const pullBranch = (p) => (p.base?.repo && p.head.repo?.full_name !== p.base.repo.full_name ? p.head.label || `fork:${p.head.ref}` : p.head.ref);
  const toRun = (r) => ({
    id: r.id, attempt: r.run_attempt, workflow: r.path.split('@')[0].split('/').at(-1).replace(/\.ya?ml$/, ''), title: r.display_title, status: r.status, conclusion: r.conclusion,
    branch: runBranch(r), sha: r.head_sha, url: r.html_url, start: ms(r.run_attempt > 1 ? r.run_started_at : r.created_at), end: r.status === 'completed' ? ms(r.updated_at) : null,
  });

  const toItem = (i) => ({
    number: i.number, title: i.title, url: i.html_url, labels: i.labels.map((l) => l.name), pull: Boolean(i.pull_request), draft: Boolean(i.draft),
    merged: Boolean(i.pull_request?.merged_at), closed: ms(i.closed_at), updated: ms(i.updated_at),
  });

  async function pages(path, key, max) {
    const out = [];
    for (let page = 1; page <= max; page += 1) {
      const data = await get(`${path}&per_page=100&page=${page}`);
      const batch = key ? data[key] : data;
      out.push(...batch);
      if (batch.length < 100) return { items: out, more: false };
    }
    return { items: out, more: true };
  }

  async function loadJobs(r) {
    const list = await pages(`repos/${repo}/actions/runs/${r.id}/jobs?filter=latest`, 'jobs', 5);
    r.jobs = list.items.map((j) => ({
      name: j.name, runner: j.runner_name || '', conclusion: j.conclusion, start: ['in_progress', 'completed'].includes(j.status) ? ms(j.started_at) : null, end: j.status === 'completed' ? ms(j.completed_at) : null,
      steps: (j.steps || []).map((s) => ({ name: s.name, conclusion: s.conclusion, start: ms(s.started_at), end: ms(s.completed_at) })),
    }));
    if (r.status === 'completed') jobs.set(keyOf(r), { end: r.end, jobs: r.jobs });
  }

  function save() {
    if (stopped) return;
    const all = { ...cache.load(), ...Object.fromEntries(jobs) };
    cache.save(Object.fromEntries(Object.entries(all).filter(([, known]) => known.end >= now() - KEEP)));
  }

  // Everything open and what closed lately; between whole lists only what changed since the last look.
  async function refreshItems() {
    const asked = now();
    const whole = asked - itemsWholeAt >= RELIST;
    const iso = (t) => new Date(t).toISOString().slice(0, 19) + 'Z';
    // GitHub's own times, not this computer's clock, say where to go on.
    const newest = Math.max(...[...items.values()].map((i) => i.updated), asked - CLOSED);
    const lists = whole
      ? await Promise.all([pages(`repos/${repo}/issues?state=open`, null, 10), pages(`repos/${repo}/issues?state=closed&since=${iso(asked - CLOSED)}`, null, 10)])
      : [await pages(`repos/${repo}/issues?state=all&since=${iso(newest - 60_000)}`, null, 10)];
    if (whole) items.clear();
    for (const i of lists.flatMap((l) => l.items)) items.set(i.number, toItem(i));
    for (const [n, i] of items) if (i.closed && i.closed < asked - CLOSED) items.delete(n);
    if (whole) {
      itemsWholeAt = asked;
      itemsCut = lists.some((l) => l.more) ? 'Only the newest 1000 open and 1000 closed items are shown.' : '';
    }
    itemsError = itemsCut;
  }
  // Whether the newest finished run of any check failed on the commit of each open pull request.
  async function refreshChecks() {
    const open = prs.filter((p) => p.open);
    const note = (sha, list) => {
      const newest = checkRuns.get(sha) || new Map();
      for (const r of list) {
        if (r.status !== 'completed' || ['skipped', 'cancelled'].includes(r.conclusion) || r.workflow.startsWith('claude-')) continue;
        if (!(newest.get(r.workflow)?.start > r.start)) newest.set(r.workflow, r);
      }
      checkRuns.set(sha, newest);
      checks.set(sha, [...newest.values()].some((r) => failed(r.conclusion)) ? 'failed' : 'ok');
    };
    const todo = open.filter((p) => !checkRuns.has(p.sha));
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      while (todo.length) {
        const { sha } = todo.shift();
        note(sha, (await get(`repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`)).workflow_runs.map(toRun));
      }
    }));
    for (const { sha } of open) note(sha, [...runs.values()].filter((r) => r.sha === sha));
  }

  async function refresh(from) {
    if (now() - prsAt > 300_000) {
      const [open, all] = await Promise.all([pages(`repos/${repo}/pulls?state=open`, null, 3), pages(`repos/${repo}/pulls?state=all`, null, 2)]);
      const byNumber = new Map([...all.items, ...open.items].map((p) => [p.number, p]));
      prs = [...byNumber.values()].map((p) => ({ number: p.number, title: p.title, branch: pullBranch(p), sha: p.head.sha, open: p.state === 'open' }));
      prsAt = now();
    }
    // The runs stay visible when the token may not read issues.
    try {
      await refreshItems();
    } catch (e) {
      if (e.status !== 403 && e.status !== 404 && e.status !== 410) throw e;
      if (e.until) throw e;
      itemsError = e.status === 410 ? 'Issues are switched off in this repository.' : 'The token may not read issues. Give it "Issues: read" on GitHub, under Settings, Developer settings, Fine-grained tokens.';
    }
    const whole = from < since || now() - wholeAt >= RELIST;
    const asked = now();
    const created = new Date(whole ? from - EARLIER : listedAt - HOUR).toISOString().slice(0, 19);
    const list = await pages(`repos/${repo}/actions/runs?created=${encodeURIComponent(`>=${created}Z`)}`, 'workflow_runs', 10);
    if (whole) cut = list.more;
    const found = list.items;
    const seen = new Set(found.map((r) => r.id));
    // Runs that are still going but older than this list.
    for (const r of [...runs.values()]) {
      if (r.status === 'completed' || seen.has(r.id)) continue;
      try {
        found.push(await get(`repos/${repo}/actions/runs/${r.id}`));
      } catch (e) {
        if (e.status !== 404) throw e;
        runs.delete(r.id);
      }
    }
    for (const raw of found) {
      const r = toRun(raw);
      const known = runs.get(r.id);
      r.jobs = jobs.get(keyOf(r))?.jobs || (known?.attempt === r.attempt && known.jobs) || null;
      runs.set(r.id, r);
    }
    if (whole) {
      since = from;
      wholeAt = asked;
    }
    for (const r of [...runs.values()]) if (r.end !== null && r.end < now() - KEEP) runs.delete(r.id);
    listedAt = asked;

    // Newest first, so the live end of the board fills before the past.
    const todo = [...runs.values()].filter((r) => r.conclusion !== 'skipped' && (r.end ?? Infinity) >= from && !jobs.has(keyOf(r))).sort((a, b) => b.start - a.start);
    missing = todo.length;
    let failure = null;
    let asks = 0;
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      while (todo.length && !failure) {
        const r = todo.shift();
        try {
          await loadJobs(r);
          asks += 1;
          if (asks % 100 === 0) save(); // a long first load survives a closed tab
        } catch (e) {
          if (e.status === 404) runs.delete(r.id); // deleted on GitHub meanwhile
          else failure = e;
        }
        missing -= 1;
      }
    }));
    if (stopped) return;
    for (const [key, known] of jobs) if (!(known.end >= now() - KEEP)) jobs.delete(key);
    save();
    if (failure) throw failure;
    await refreshChecks();
  }

  return {
    // Answers at once with what is known, and refreshes behind it when that is old.
    read(hours) {
      const from = now() - hours * 3_600_000;
      if (!working && !stopped && now() >= limit.until && (now() - refreshedAt >= REFRESH || (from < since - 60_000 && !error))) {
        working = refresh(from).then(() => { error = ''; denied = false; }, (e) => { error = e.message; denied = e.status === 401; if (e.until) Object.assign(limit, { until: e.until, message: e.message }); }).finally(() => {
          refreshedAt = now();
          working = null;
        });
      }
      return {
        repo, now: now(), from, error: now() < limit.until ? limit.message : error, denied, cut, loading: working ? Math.max(missing, 1) : 0, prs, items: [...items.values()], checks, itemsError,
        runs: [...runs.values()].filter((r) => (r.end ?? Infinity) >= from),
      };
    },
    // Shown again after a while in the background: a refusal from back then is checked again, not repeated.
    reopen() {
      if (!denied) return;
      denied = false;
      refreshedAt = -Infinity;
    },
    // After this no request is made and nothing is saved.
    stop() {
      stopped = true;
    },
    settled: () => working,
  };
}
