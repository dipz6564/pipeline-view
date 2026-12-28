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
const LATELY = HOUR; // the live picture needs the steps of runs that ended this recently
const NO_ISSUES = 'Only pull requests are shown, because this token may not read issues. Give it "Issues: read" on GitHub and they appear here within a minute.';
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

// `limit` is shared by the stores of one token: when GitHub refuses one, the others wait as well. `cache` is shared too:
// load and save keep the jobs of finished runs, recall and remember the last picture of a repository.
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
  let itemsRefused = false; // the token may not read issues, or the repository has none
  let pulls = []; // the pull requests as board items, for when the issues are refused
  let since = Infinity;
  let listedAt = 0;
  let wholeAt = -Infinity;
  let stopped = false;
  let error = '';
  let denied = false;
  let cut = false;
  let listing = false; // the lists of this refresh are not all here yet
  let stale = false; // what is shown is from the last visit
  let working = null;
  let behind = null; // loads the steps of older runs, while refreshes go on
  let behindFrom = Infinity;
  let behindFailed = false; // since the last refresh began
  let refreshedAt = -Infinity;

  const get = (path) => {
    if (stopped) throw new Error('Stopped');
    return fetchJson(path).catch((e) => {
      if (e.until) Object.assign(limit, { until: e.until, message: e.message }); // at once, so that nothing else is asked
      throw e;
    });
  };
  const keyOf = (r) => `${r.id}-${r.attempt}`;
  // The branch of a fork is written "owner:branch", so that it is not taken for the branch of the same name here.
  const runBranch = (r) => (r.head_repository && r.repository && r.head_repository.full_name !== r.repository.full_name ? `${r.head_repository.owner.login}:${r.head_branch}` : r.head_branch);
  const pullBranch = (p) => (p.base?.repo && p.head.repo?.full_name !== p.base.repo.full_name ? p.head.label || `fork:${p.head.ref}` : p.head.ref);
  const toRun = (r) => ({
    id: r.id, attempt: r.run_attempt, workflow: r.path.split('@')[0].split('/').at(-1).replace(/\.ya?ml$/, ''), title: r.display_title, status: r.status, conclusion: r.conclusion,
    file: r.path.split('@')[0].replace(/^(\.github\/workflows|dynamic)\//, ''), branch: runBranch(r), sha: r.head_sha, url: r.html_url, start: ms(r.run_attempt > 1 ? r.run_started_at : r.created_at), end: r.status === 'completed' ? ms(r.updated_at) : null,
  });

  const toItem = (i) => ({
    number: i.number, title: i.title, url: i.html_url, labels: i.labels.map((l) => l.name), pull: Boolean(i.pull_request), draft: Boolean(i.draft),
    merged: Boolean(i.pull_request?.merged_at), closed: ms(i.closed_at), updated: ms(i.updated_at),
    milestone: i.milestone ? { title: i.milestone.title, open: i.milestone.state === 'open' } : null,
  });

  // The first page tells whether there are more; those are then asked for together, all when GitHub says how many there
  // are, else a few at a time. `first` gets the first page as soon as it is here.
  async function pages(path, key, max, first = () => {}) {
    const ask = async (page) => {
      const data = await get(`${path}&per_page=100&page=${page}`);
      return key ? { list: data[key], total: data.total_count } : { list: data };
    };
    const { list: out, total } = await ask(1);
    first(out);
    const last = total == null ? max : Math.min(max, Math.ceil(total / 100));
    let full = out.length === 100;
    for (let page = 2; full && page <= last;) {
      const size = total == null ? Math.min(3, last - page + 1) : last - page + 1;
      for (const { list } of await Promise.all(Array.from({ length: size }, (_, i) => ask(page + i)))) {
        out.push(...list);
        full = list.length === 100;
      }
      page += size;
    }
    return { items: out, more: full && last === max };
  }

  async function loadJobs(r) {
    const list = await pages(`repos/${repo}/actions/runs/${r.id}/jobs?filter=latest`, 'jobs', 5);
    r.jobs = list.items.map((j) => ({
      name: j.name, url: j.html_url || '', runner: j.runner_name || '', conclusion: j.conclusion, start: ['in_progress', 'completed'].includes(j.status) ? ms(j.started_at) : null, end: j.status === 'completed' ? ms(j.completed_at) : null,
      steps: (j.steps || []).map((s) => ({ name: s.name, conclusion: s.conclusion, start: ms(s.started_at), end: ms(s.completed_at) })),
    }));
    if (r.status === 'completed') jobs.set(keyOf(r), { end: r.end, jobs: r.jobs });
    // The runs may have been listed again meanwhile.
    const listed = runs.get(r.id);
    if (listed?.attempt === r.attempt && listed.status === r.status) listed.jobs = r.jobs;
  }

  function save() {
    if (stopped) return;
    const all = { ...cache.load(), ...Object.fromEntries(jobs) };
    cache.save(Object.fromEntries(Object.entries(all).filter(([, known]) => known.end >= now() - KEEP)));
  }

  const has = (r) => (r.status === 'completed' ? jobs.has(keyOf(r)) : Boolean(r.jobs));
  const lacking = (from) => [...runs.values()].filter((r) => r.conclusion !== 'skipped' && (r.end ?? Infinity) >= from && !has(r));

  // The picture of the last visit, shown until GitHub has answered.
  function recall() {
    try {
      const last = cache.recall?.(repo);
      if (!last || ![last.runs, last.items, last.prs, last.pulls, last.checks].every(Array.isArray)) return;
      const known = last.runs.map((r) => [r.id, { ...r, jobs: jobs.get(keyOf(r))?.jobs || null }]);
      const cards = last.items.map((i) => [i.number, i]);
      const commits = new Map(last.checks);
      for (const [id, r] of known) runs.set(id, r);
      for (const [n, i] of cards) items.set(n, i);
      for (const [sha, state] of commits) checks.set(sha, state);
      ({ prs, pulls, itemsRefused, itemsError } = last);
      stale = true;
    } catch { /* unreadable: start empty */ }
  }
  function remember() {
    if (stopped) return;
    const open = new Set(prs.filter((p) => p.open).map((p) => p.sha));
    cache.remember?.(repo, { runs: [...runs.values()].map(({ jobs: _, ...r }) => r), prs, pulls, items: [...items.values()], checks: [...checks].filter(([sha]) => open.has(sha)), itemsRefused, itemsError });
  }

  async function refreshPulls() {
    if (now() - prsAt <= 300_000) return;
    const [open, all] = await Promise.all([pages(`repos/${repo}/pulls?state=open`, null, 3), pages(`repos/${repo}/pulls?state=all`, null, 2)]);
    const byNumber = new Map([...all.items, ...open.items].map((p) => [p.number, p]));
    prs = [...byNumber.values()].map((p) => ({ number: p.number, title: p.title, branch: pullBranch(p), sha: p.head.sha, open: p.state === 'open', url: p.html_url }));
    pulls = [...byNumber.values()].map((p) => toItem({ ...p, labels: p.labels || [], pull_request: p }));
    prsAt = now();
  }

  // Everything open and what closed lately; between whole lists only what changed since the last look.
  async function refreshItems(pullsDone) {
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
    await pullsDone.catch(() => {}); // that refusal is reported by itself
    // Without the permission GitHub may also answer with a list that leaves things out.
    itemsRefused = !itemsCut && prs.some((p) => p.open) && ![...items.values()].some((i) => i.pull);
    itemsError = itemsRefused ? NO_ISSUES : itemsCut;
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

  function take(list) {
    for (const raw of list) {
      const r = toRun(raw);
      const known = runs.get(r.id);
      r.jobs = jobs.get(keyOf(r))?.jobs || (known?.attempt === r.attempt && known.jobs) || null;
      runs.set(r.id, r);
    }
  }
  async function refreshRuns(from) {
    const whole = from < since || now() - wholeAt >= RELIST;
    const asked = now();
    const created = new Date(whole ? from - EARLIER : listedAt - HOUR).toISOString().slice(0, 19);
    const list = await pages(`repos/${repo}/actions/runs?created=${encodeURIComponent(`>=${created}Z`)}`, 'workflow_runs', 10, take);
    take(list.items);
    if (whole) cut = list.more;
    const seen = new Set(list.items.map((r) => r.id));
    // Runs that are still going but older than this list.
    const older = [...runs.values()].filter((r) => r.status !== 'completed' && !seen.has(r.id));
    await inParallel(older, async (r) => take([await get(`repos/${repo}/actions/runs/${r.id}`)]));
    if (whole) {
      since = from;
      wholeAt = asked;
    }
    for (const r of [...runs.values()]) if (r.end !== null && r.end < now() - KEEP) runs.delete(r.id);
    listedAt = asked;
  }
  // Works through the runs, a few at a time. One that was deleted on GitHub meanwhile is forgotten.
  async function inParallel(todo, work) {
    let failure = null;
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      while (todo.length && !failure) {
        const r = todo.shift();
        try {
          if (now() < limit.until) throw Object.assign(new Error(limit.message), { until: limit.until });
          await work(r);
        } catch (e) {
          if (e.status === 404) runs.delete(r.id);
          else failure = e;
        }
      }
    }));
    if (failure) throw failure;
  }
  // Runs that are going first, then newest first, so the live end of the board fills before the past.
  async function loadAll(list) {
    const todo = list.sort((a, b) => (b.end ?? Infinity) - (a.end ?? Infinity) || b.start - a.start);
    let asks = 0;
    try {
      await inParallel(todo, async (r) => {
        await loadJobs(r);
        asks += 1;
        if (asks % 100 === 0) save(); // a long first load survives a closed tab
      });
    } finally {
      if (!stopped) {
        for (const [key, known] of jobs) if (!(known.end >= now() - KEEP)) jobs.delete(key);
        save();
      }
    }
  }
  // The steps of what runs now or ended lately belong to the refresh. Those of older runs load behind it, so that they
  // never hold up the next refresh.
  async function refreshJobs(from) {
    const recent = Math.max(from, now() - LATELY);
    await loadAll([...runs.values()].filter((r) => r.conclusion !== 'skipped' && (r.end ?? Infinity) >= recent && !jobs.has(keyOf(r))));
    behindFrom = behind ? Math.min(behindFrom, from) : from;
    behind ||= loadOlder().catch((e) => { behindFailed = true; failedWith(e); }).finally(() => { behind = null; });
  }
  async function loadOlder() {
    const older = () => lacking(Math.max(behindFrom, now() - KEEP)).filter((r) => r.end < now() - LATELY && r.status === 'completed');
    for (let todo = older(); todo.length && !stopped; todo = older()) await loadAll(todo);
  }
  function failedWith(e) {
    error = e.message;
    denied = e.status === 401;
  }

  // Nothing waits for an answer it does not need: the runs do not wait for the issues, and one refusal does not stop the rest.
  async function refresh(from) {
    listing = true;
    const pullsDone = refreshPulls();
    // The runs stay visible when the token may not read issues.
    const itemsDone = refreshItems(pullsDone).catch((e) => {
      if (![403, 404, 410].includes(e.status) || e.until) throw e;
      itemsRefused = true;
      itemsError = e.status === 410 ? 'Issues are switched off in this repository, so only pull requests are shown.' : NO_ISSUES;
    });
    const runsDone = refreshRuns(from);
    const lists = Promise.allSettled([pullsDone, itemsDone, runsDone]).then((all) => {
      listing = false;
      if (all.some((x) => x.status === 'rejected')) return;
      stale = false;
      remember();
    });
    const all = await Promise.allSettled([pullsDone, itemsDone, runsDone.then(() => refreshJobs(from)), Promise.all([pullsDone, runsDone]).then(refreshChecks), lists]);
    // Of several refusals the request limit matters most, then a token that is not accepted.
    const refusals = all.filter((x) => x.status === 'rejected').map((x) => x.reason);
    if (refusals.length) throw refusals.find((e) => e.until) || refusals.find((e) => e.status === 401) || refusals[0];
    remember();
  }
  recall();

  return {
    // Answers at once with what is known, and refreshes behind it when that is old.
    // `loading` counts what the picture still needs: all steps of the window, or without `all` only those of what runs
    // now or ended lately.
    read(hours, all = true) {
      const from = now() - hours * 3_600_000;
      if (!working && !stopped && now() >= limit.until && (now() - refreshedAt >= REFRESH || (from < since - 60_000 && !error))) {
        behindFailed = false;
        working = refresh(from).then(() => { if (!behindFailed) { error = ''; denied = false; } }, failedWith).finally(() => {
          refreshedAt = now();
          working = null;
        });
      }
      const needed = lacking(all ? from : Math.max(from, now() - LATELY)).length;
      return {
        repo, now: now(), from, error: now() < limit.until ? limit.message : error, denied, cut, loading: !working && !behind ? 0 : (working && listing) || from < since - 60_000 ? Math.max(needed, 1) : needed, stale, prs, checks, itemsError, itemsRefused,
        items: itemsRefused ? pulls.filter((i) => !i.closed || i.closed >= now() - CLOSED) : [...items.values()],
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
    settled: () => (working || behind ? (async () => { while (working || behind) await (working || behind); })() : null),
  };
}
