// Reads a repository's workflow runs, jobs and pull requests from the GitHub API, straight from the browser.
// Read-only: every request is a GET.

const REFRESH = 45_000;
const PARALLEL = 6;
const HOUR = 3_600_000;
const KEEP = 73 * HOUR; // finished runs are forgotten after this; the longest window is 72 hours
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
    else if (res.status === 403) message = 'The token lacks a permission. It needs read access to Actions and Pull requests.';
    else if (res.status === 404) message = 'Not found. Check the repository name, and that the token may read it.';
    throw Object.assign(new Error(message), { status: res.status, until });
  };
}

export function createStore({ repo, get: fetchJson, cache = { load: () => ({}), save() {} }, now = Date.now }) {
  const runs = new Map();
  const jobs = new Map(Object.entries(cache.load())); // "id-attempt" -> { end, jobs } of a finished run
  let prs = [];
  let prsAt = -Infinity;
  let since = Infinity;
  let listedAt = 0;
  let wholeAt = -Infinity;
  let holdUntil = 0;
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
  const toRun = (r) => ({
    id: r.id, attempt: r.run_attempt, workflow: r.path.split('@')[0].split('/').at(-1).replace(/\.ya?ml$/, ''), title: r.display_title, status: r.status, conclusion: r.conclusion,
    branch: r.head_branch, sha: r.head_sha, url: r.html_url, start: ms(r.run_attempt > 1 ? r.run_started_at : r.created_at), end: r.status === 'completed' ? ms(r.updated_at) : null,
  });

  async function pages(path, key, max) {
    const out = [];
    for (let page = 1; page <= max; page += 1) {
      const data = await get(`${path}&per_page=100&page=${page}`);
      const items = key ? data[key] : data;
      out.push(...items);
      if (items.length < 100) return { items: out, more: false };
    }
    return { items: out, more: true };
  }

  async function loadJobs(r) {
    const { items } = await pages(`repos/${repo}/actions/runs/${r.id}/jobs?filter=latest`, 'jobs', 5);
    r.jobs = items.map((j) => ({
      name: j.name, conclusion: j.conclusion, start: ['in_progress', 'completed'].includes(j.status) ? ms(j.started_at) : null, end: j.status === 'completed' ? ms(j.completed_at) : null,
      steps: (j.steps || []).map((s) => ({ name: s.name, conclusion: s.conclusion, start: ms(s.started_at), end: ms(s.completed_at) })),
    }));
    if (r.status === 'completed') jobs.set(keyOf(r), { end: r.end, jobs: r.jobs });
  }

  async function refresh(from) {
    if (now() - prsAt > 300_000) {
      prs = (await pages(`repos/${repo}/pulls?state=all`, null, 2)).items.map((p) => ({ number: p.number, title: p.title, branch: p.head.ref, sha: p.head.sha }));
      prsAt = now();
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
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      while (todo.length && !failure) {
        const r = todo.shift();
        try {
          await loadJobs(r);
        } catch (e) {
          if (e.status === 404) runs.delete(r.id); // deleted on GitHub meanwhile
          else failure = e;
        }
        missing -= 1;
      }
    }));
    if (stopped) return;
    for (const [key, known] of jobs) if (!(known.end >= now() - KEEP)) jobs.delete(key);
    cache.save(Object.fromEntries(jobs));
    if (failure) throw failure;
  }

  return {
    // Answers at once with what is known, and refreshes behind it when that is old.
    read(hours) {
      const from = now() - hours * 3_600_000;
      if (!working && !stopped && now() >= holdUntil && (now() - refreshedAt >= REFRESH || (from < since - 60_000 && !error))) {
        working = refresh(from).then(() => { error = ''; }, (e) => { error = e.message; denied = e.status === 401; holdUntil = e.until || 0; }).finally(() => {
          refreshedAt = now();
          working = null;
        });
      }
      return {
        repo, now: now(), from, error, denied, cut, loading: working ? Math.max(missing, 1) : 0, prs,
        runs: [...runs.values()].filter((r) => (r.end ?? Infinity) >= from),
      };
    },
    // After this no request is made and nothing is saved.
    stop() {
      stopped = true;
    },
    settled: () => working,
  };
}
