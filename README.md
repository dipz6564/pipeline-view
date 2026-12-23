# Pipeline view

A web page that shows what a repository's GitHub Actions runs are doing, in two views:

- **Pipeline:** one row per issue or pull request, one column per stage. A stage that is working lights up with its
  current step, and lights travel from it to what the step uses, such as Claude, Git or the checks. "What is happening"
  says the same in words. It works live and as a replay.
- **Board:** issues, pull requests, runs or runners in columns. "Column by" chooses between Stage, State, Status,
  Workflow and Machine. The strip on top counts every column, and the counts at the top right show only the items in
  one state. Cards that are working or queued glow, like the working boxes in the pipeline. What runs or failed comes
  first in each column, except in Workflow, where the newest run does.

The name at the top left switches between repositories.

The page is static and has no server. Your browser asks the GitHub API directly, with a token you paste once.

- **Token:** a fine-grained token with read access to Actions, Issues and Pull requests, and nothing else, for the
  repositories you want to see. The sign-in form links to GitHub's token page with those permissions filled in. You can
  add repositories or permissions to the token later without making a new one.
- **Where it stays:** in that browser's local storage, with a cache of finished runs. It is sent only to `api.github.com`.
  "Sign out" removes all of it, in every open tab. If a device is lost, revoke the token in your GitHub settings.
- **Do not host other pages on the same `github.io` address** unless you trust them: they share this storage.
- **Live** runs about a minute behind. GitHub is asked every 45 seconds, and only while the page is visible.
- A run that was started again shows only its latest attempt, up to ten minutes later.

The board does not read a GitHub Project. It works out where each item is from labels, pull requests and runs, so it can
differ from a Project that is edited by hand. Closed items stay for 7 days. Machine lists the runners that took a job in
the chosen time; an idle one may also be switched off.

Stations and workflow names are listed at the top of `model.js`, the board's rules at the top of `board.js`. A repository
without those workflows gets its own workflows as stations, and no Stage or State.

Tests: `npm test` (Node 20 or later, no dependencies).
