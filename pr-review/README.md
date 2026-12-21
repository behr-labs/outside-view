# The pull-request reviewer

A second Worker, built from this repository and deployed apart from the main server. It is a GitHub App:
for each new commit on a pull request in an allowed account, two models from two different labs review the
diff and the App posts the verdict as the check `independent-review`. Make a ruleset require that check, from
this App, and the review becomes a gate that the author of a change cannot post, fake or skip.

## What it does and does not see

- Each model sees the diff between the default branch and the reviewed commit, pinned to that commit, and nothing else: not the title, the description, the author or
  the repository's instructions to agents. Those come from whoever wrote the change, and they are where a
  reviewer is most easily talked round.
- The check passes only when both models answered in the fixed shape and both said `pass`. A block from
  either, an unusable answer, a binary file, 300 files or more, or more than 150,000 characters of diff
  fails it; the owner then decides, and can press Re-run.
- Only pull requests into the default branch are reviewed, always against it: a pass earned against another base would follow the commit, so none is posted.
- Model text in the check is reduced to plain words: no links, images, markup or mentions.
- What is stored: for each pull request, the latest review request (repository, number, commit,
  installation ID) until its review starts. The diff, the answers and the tokens are in memory only.
- What it cannot do: catch a flaw built to look harmless. It is a backstop against accidents and obvious
  malice, not a proof of safety.

## Setting it up

1. **Create a GitHub App** (Settings, Developer settings, GitHub Apps, New). Webhook URL:
   `https://pr-review.<your-subdomain>.workers.dev/webhook`. Webhook secret: a long random value. Repository
   permissions: Checks read and write, Contents read, Pull requests read; nothing else. Events: Pull
   request, Check run. Install it on the accounts whose repositories it reviews. Note the App ID and
   generate a private key.
2. **An OpenRouter key for this Worker alone.** Anthropic models are routed to Anthropic only, on your own
   Anthropic key (OpenRouter BYOK); Google models to Vertex. Set the two models in `REVIEW_MODELS` in
   `pr-review/wrangler.jsonc`; they must come from two labs.
3. **Deploy and set the secrets:** `just pr-review-deploy`, then `just pr-review-secrets`. The five secrets are
   `OPENROUTER_API_KEY`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the whole `.pem`, as GitHub gives it),
   `GITHUB_WEBHOOK_SECRET` and `ALLOWED_ACCOUNT_IDS` (comma-separated numeric account IDs; empty refuses every
   event).
4. **Check it:** open a small pull request and watch the `independent-review` check appear and finish.
5. **Require it:** in each repository's ruleset for the default branch, add `independent-review` to the
   required status checks, with this App as its source.

Re-running: the Re-run button on the check reviews the same commit again.
