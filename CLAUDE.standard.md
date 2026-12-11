# Rules shared by every repo on the Personal Tool Standard

This file is template-owned: each template release replaces it, and the repo's `CLAUDE.md` imports it. Change
a rule in the template, never here.

- Auto-fix on a pull request stays off unless chosen for that pull request.
- `main` on a repo with CI takes changes only through a pull request, merged by squash once CI is green (the
  GitHub ruleset `main-via-pr`; `protect-main` stops a force-push or deletion everywhere). Where this repo's
  `CLAUDE.md` says a small change goes straight to `main`, it goes by a pull request instead. A repo with no CI
  keeps direct commits to `main`.
- GitHub settings are the owner's: never create, change or delete a webhook, repository, deploy key,
  collaborator, Actions secret or app installation, and never post a check result or commit status by hand,
  unless the owner asks for that in the session.
- An issue that only the owner can act on (a key to rotate, an account or console step, hardware) carries
  `needs-db`; one that waits for the owner's decision carries `needs-decision`; one with neither is work a
  session may just do. Set or clear the label whenever an issue is opened, triaged or closed, and when a pull
  request changes what it waits on.
- Merging a pull request (a trial from 7 Dec 2026, reviewed after two weeks). Claude may squash-merge a pull
  request itself when all of these hold: CI is green; `just check` passes; a second-opinion review of the diff
  by a model from another lab raised nothing blocking; where the diff is security-relevant, `/security-review`
  is clean; it adds no dependency and no major version jump; and it is not on the owner-only list. The checks
  hold for the diff that is merged: a commit after them means running them again. Owner-only, merged on the
  owner's explicit "merge": what installs or schedules code to run outside the sandbox on the owner's Macs
  (install scripts, the justfile's `install` and `schedule` recipes, launchd jobs, `~/.local/bin`, the repos
  that set up the Macs and their shell hooks); sign-in, network, secrets or encryption code; a migration of
  real data; the template, the standard and any release pull request; a public-facing Worker. Where it is
  unclear whether a pull request is owner-only, it is. Every self-merge is reported in the next update with
  its merge commit, the reviews' findings in a line, and the command that reverts it. Tags and releases are
  always the owner's.
- Agent sessions act on GitHub as a machine account with Write access, never as the owner. A pull request that
  touches a path in `.github/CODEOWNERS` waits for the owner's Approve in GitHub: until he taps it, the agent's
  merge is refused (HTTP 405) even after his "merge" in chat, so ask for the Approve, then merge.
- A command that can run longer than a few seconds shows live progress: the step, `n of N` where there is a
  count, and the time elapsed.
- Cloud sessions hold no secrets: no token or key goes into a cloud environment, its settings or a repo; work
  that needs a secret runs on a Mac.
- On a Mac, run `gh` as a command of its own: not after `cd … &&`, not in a pipe, not behind a variable
  assignment. Only a command that starts with `gh` runs outside the sandbox, where its certificate check works;
  inside it, `gh` fails and has to be retried. Use `gh -R owner/repo …` or `git -C` instead of `cd`, and
  `--jq` instead of a pipe.
