# Pipeline view

**Open it: https://dipz6564.github.io/pipeline-view/**

A web page that shows what a repository's GitHub Actions runs are doing, in two views:

- **Pipeline:** one row per issue or pull request, one column per stage. A stage that is working lights up with its
  current step, and lights travel from it to what the step uses, such as Claude, Git or the checks. "What is happening"
  says the same in words. It works live and as a replay. The page always opens here, live. Each part is its own link:
  a row's number and title to the issue or pull request, a stage to its run (a working one to the job's log), a lit tool
  to the log of the job using it, and the same in the lists beside the picture. Click a row anywhere else to see its runs.
  Rows are sorted by issue or PR number, the highest first. Eight are in view; when there are more, scroll the rows.
  A running one with a low number can be among those below.
- **Board:** issues, pull requests, runs or runners in columns. "Column by" chooses between Stage, State, Status,
  Workflow and Machine. In the picture on top every column is a core with its count, and its items orbit it: running
  ones as comets, failed ones red. Click one to go to its card. Each part of a card is its own link: the issue, the pull
  request, the run, the state (to the run that explains it) and the title. The counts at the top right show only the
  items in one state. What runs or failed comes first in each column, except in Workflow, where the newest run does, and in
  Machine, where the busy runners do.
  "Show" narrows Stage, State and Status to one view: My approvals, Needs you, Stuck, Current milestone, Running now,
  Backlog, Epics, Urgent, Bug triage or Open PRs. The page remembers the choice. The current milestone is the first open
  one, by name, that still has open issues. A repository without the pipeline's workflows has no "Show".

The name at the top left switches between repositories.

The page is static and has no server. Your browser asks the GitHub API directly, with a token you paste once.

- **Token:** a fine-grained token with read access to Actions, Issues and Pull requests, and nothing else, for the
  repositories you want to see. The sign-in form links to GitHub's token page with those permissions filled in. You can
  add repositories or permissions to the token later without making a new one.
- **Where it stays:** in that browser's local storage, with a cache of finished runs and the last picture, which is
  shown at the next visit until GitHub has answered. The token is sent only to `api.github.com`.
  "Sign out" removes all of it, in every open tab. If a device is lost, revoke the token in your GitHub settings.
- **Do not host other pages on the same `github.io` address** unless you trust them: they share this storage.
- **Live** runs about a minute behind. GitHub is asked every 45 seconds. A new look starts only while the page
  is visible; one that is under way is finished.
- Live needs only the steps of recent runs, so it is ready first. The rest of the chosen time loads behind it, and
  a replay starts once that is here.
- Without read access to Issues, the board shows only pull requests, and says so.
- A run that was started again shows only its latest attempt, up to ten minutes later.

The board does not read a GitHub Project. It works out where each item is from labels, pull requests and runs, so it can
differ from a Project that is edited by hand. Closed items stay for 7 days. Machine lists the runners that took a job in
the chosen time; an idle one may also be switched off. Each machine is a column: its busy runners, then its idle ones
with their last job. GitHub does not say which machine a runner is on, so the page reads it from the runner's name:
`<project>-<role>-oci[-<machine>][-<number>]`, where no machine means the first A1. A new machine gets a column by itself;
its full name and size can be added in `board.js`. Names outside this scheme are under "Other runners".

Stations and workflow names are listed at the top of `model.js`, the board's rules and views at the top of `board.js`.
A repository without those workflows gets its own workflows as stations, and no Stage or State.

Tests: `npm test` (Node 20 or later, no dependencies).
