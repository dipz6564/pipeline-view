# Pipeline view

A web page that shows a repository's GitHub Actions runs as a moving board: one lane per issue or pull request, one ball
per step. It works live and as a replay.

The page is static and has no server. Your browser asks the GitHub API directly, with a token you paste once.

- **Token:** a fine-grained token for one repository with read access to Actions and Pull requests, and nothing else. The
  sign-in form links to GitHub's token page with those permissions filled in.
- **Where it stays:** in that browser's local storage, with a cache of finished runs. It is sent only to `api.github.com`.
  "Forget" removes all of it, in every open tab. If a device is lost, revoke the token in your GitHub settings.
- **Do not host other pages on the same `github.io` address** unless you trust them: they share this storage.
- **Live** runs about a minute behind. GitHub is asked every 45 seconds, and only while the page is visible.
- A run that was started again shows only its latest attempt, up to ten minutes later.

Stations and workflow names are listed at the top of `model.js`. A workflow that is not listed appears under "Everything
else".

Tests: `npm test` (Node 20 or later, no dependencies).
