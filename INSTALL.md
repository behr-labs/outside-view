# Installing your own deployment

This walks through a first deployment. Every step that uses
[just](https://just.systems) also shows the plain command it runs, so `just`
is optional.

## Quick start

For someone deploying their own copy. You need no password manager and no
`just`. Have the three accounts under "What you need" first. The whole thing
takes about fifteen minutes.

```
npm ci
git switch main
node scripts/setup.ts
```

`node scripts/setup.ts` (`just setup`) walks through every step below in
order, one question at a time: it signs in to Cloudflare, deploys, tells you
exactly what to type into GitHub to create the sign-in app, asks for the three
secret values with a hidden prompt, looks up your numeric GitHub user ID from
your login, uploads your settings, and prints what to enter in claude.ai. It
runs the same scripts as the numbered sections, so nothing it does is hidden.

It is safe to run again. A step that is already done is skipped, so a run
that stopped halfway continues where it stopped. To start again from scratch
(for example after deleting the Worker in Cloudflare), first move
`~/.cache/outside-view/deploy.json` and `~/.config/outside-view/clients.json`
to the Trash: the run takes them as the record of what is already done.

It runs on macOS and Linux. On Windows, use WSL; that is untested.

Nothing you type is written into the repository. The secret values go
straight to Cloudflare and are stored nowhere on your computer. Your settings
live in `~/.config/outside-view/`.

The one request the script makes itself is to GitHub's public API, to look up
the ID of the login you type. Type the numeric ID instead and it makes none.

### The same steps by hand

Each line is explained in the numbered section named beside it. Find your
numeric GitHub user ID first: open `https://api.github.com/users/<your-login>`
in a browser and read the `id` field.

```
npm ci                                        # 1. install
npx --no-install wrangler login               # 2. sign in to Cloudflare
node scripts/deploy.ts                        # 3. deploy; prints your addresses
```

Create the GitHub OAuth app with the three values the deploy printed (section
4), then:

```
node scripts/secrets.ts                       # 5. asks for three values, typed hidden
mkdir -p -m 700 ~/.config/outside-view
cp config.example.json ~/.config/outside-view/config.json
chmod 600 ~/.config/outside-view/config.json
```

Edit that file: replace the placeholder `0` in `allowed_github_ids` with your
numeric GitHub ID (the Worker refuses the file until you do), and
delete any setting you do not want to change. Then:

```
node scripts/config.ts                        # 6. upload your settings
node scripts/client.ts                        # 7. prints a client ID for claude.ai
```

Add the connector in claude.ai with that client ID (section 7). Optionally
run `node scripts/smoke.ts` (section 8, about a dollar of model calls) and
`node scripts/skill.ts` (section 9).

## What you need

- A Cloudflare account. The free plan is enough: Workers, KV, D1 and Durable Objects are all used within it, and nothing needs a paid plan. The Worker is served from your account's `workers.dev` address.
- An [OpenRouter](https://openrouter.ai) API key used only for this project, with a monthly credit limit. In the OpenRouter account, switch off prompt logging and training use. This is the only key for model calls and the only running cost. No Anthropic, Google or OpenAI key is used: Claude is already in your chat, and the other labs' models are reached through OpenRouter, whose routing rules are what keep each call on a provider that meets the retention policy.
- A GitHub account, to create an OAuth app and to sign in.
- Node 24 and npm 11.10 or later. An older Node, before 22.6, stops `just setup` with a syntax error before it can say which version it needs.
- Optional: `just`; the 1Password CLI (`op`), if you keep secrets there; `prek` and `gitleaks`, if you plan to commit changes. Use prek, not `pre-commit`: the private-terms hooks are in `scripts/.pre-commit-config.yaml`, which only prek runs.

## 1. Install dependencies

```
npm ci
```

Wrangler, Cloudflare's command-line tool, is installed locally by this step
and pinned by the lockfile. Always call it as `npx --no-install wrangler`, so
that you run the pinned copy and never a fresh download.

## 2. Sign in to Cloudflare

```
just login
```

Plain command: `npx --no-install wrangler login`

## 3. Deploy

```
just deploy
```

Plain command: `node scripts/deploy.ts`

The script refuses to run unless you are on `main` with no uncommitted
changes, so what is deployed is exactly committed code. It prints the Worker
URL, what the connector dialog in claude.ai asks for (step 7) and the three
values for the next step, and writes the addresses to `deploy.json` in the
output directory (`~/.cache/outside-view` by default; set
`OUTSIDE_VIEW_OUT_DIR` to change it).

Every deploy prints all of this, a later one too, so the instructions are
always in one place. That does not mean they need doing again: a connector
that is already added needs nothing after a deploy. The connector lines carry
the client ID once `just client` has saved one on this computer (step 7);
until then they say how to get one. A deploy never makes a client.

The default output directory is created for your account alone, and a script
stops instead of writing to it if it is a link, belongs to another account or
can be written to by others. A folder you name in `OUTSIDE_VIEW_OUT_DIR` is used
as it is, without that check: name one that no other account can write to, in
a place where no other account can write to the folders above it either.

Check the deployment:

```
curl https://<your-worker-address>/health
```

It returns the name, version and commit, and nothing else.

## 4. Create a GitHub OAuth app

In GitHub, go to Settings, then Developer settings, then OAuth Apps, and
create a new app with the application name, homepage URL and authorization
callback URL that the deploy step printed. Leave wildcard matching and device
flow off. Generate a client secret. Keep the client ID and the client secret
for the next step.

## 5. Set the secrets

```
just secrets
```

Plain command: `node scripts/secrets.ts`

This sets `OPENROUTER_API_KEY`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.
For each one it asks with Wrangler's hidden prompt.

If you use 1Password, you can skip the prompts. Create
`~/.config/outside-view/secrets.json` (outside the repo, so it is never tracked;
`$XDG_CONFIG_HOME/outside-view` if you set that variable) mapping each name to a secret
reference:

```json
{
  "OPENROUTER_API_KEY": "op://<vault>/<item>/<field>",
  "GITHUB_CLIENT_ID": "op://<vault>/<item>/<field>",
  "GITHUB_CLIENT_SECRET": "op://<vault>/<item>/<field>"
}
```

The script reads each value with `op read` and pipes it straight to Wrangler.
It never prints or stores a value.

To have `op` run as a 1Password service account instead of through the desktop
app, store the service account's token in a macOS Keychain item named
`1pass-service-account`:

```
security add-generic-password -s 1pass-service-account -a 1pass-service-account -w
```

Leave `-w` last so that it prompts for the token. The scripts pass the token to
`op` for each read and turn the desktop app off for it. Without that item, `op`
runs as it is set up on your machine. To use another item name, set
`OP_TOKEN_KEYCHAIN_SERVICE`; if the item it names is missing or empty, the read
fails rather than falling back to the app.

To set a secret entirely by hand: `npx --no-install wrangler secret put <NAME>`

## 6. Set your configuration

Copy `config.example.json` to `~/.config/outside-view/config.json` and edit it. At minimum,
put your numeric GitHub user ID in `allowed_github_ids`; until you do, the
Worker refuses every sign-in. The README has a table of every setting.

`denylist` is a tripwire: list terms (codenames, client names) that should
stop a call unless it confirms the material is not confidential. It ships
empty, and an empty list turns the tripwire off. JSON has no comments, so the
sample lives here; to turn it on, replace the empty list with your own terms:

```json
"denylist": ["Project Kestrel", "Northwind Holdings"],
```

Use whole names, not ordinary words: matching is whole-word and ignores case,
so a term such as "Confidential" stops every question that uses the word.

```
just config
```

Plain command: `node scripts/config.ts ~/.config/outside-view/config.json`

The script validates the file against the schema and uploads it as the
`USER_CONFIG` secret. It prints success or the validation error, and never the
file's contents. To use another file: `just config path/to/file.json`.

## 7. Connect it

First create the client that claude.ai will sign in as:

```
just client
```

Plain command: `node scripts/client.ts`

It prints a client ID. The server has no registration endpoint, so an app can
sign in only as a client created this way. The client ID is not a secret, and
the client has no secret. Running the command again makes another client; the
earlier ones keep working.

It also saves the ID in `clients.json` in the private folder
(`~/.config/outside-view`), and from then on `just deploy` prints it beside
the connector URL. The file is a convenience, not the record: the sign-in
store is. A deploy prints the saved ID as it is and does not look it up, so
if you delete a client in the dashboard, save another one. To save the ID of a client you already have, made before IDs were
saved or on another computer, give it after the app's name:

```
just client claude <client ID>
```

Plain command: `node scripts/client.ts claude <client ID>`

That makes no client. It checks that the sign-in store has that client and
that it was made for that app, and saves the ID.

Then add the connector URL from step 3 as a custom connector in claude.ai
(Settings → Connectors → Add custom connector). Enter it exactly as printed,
ending in `/mcp`. In the dialog:

- Authentication: **Sign in now**.
- OAuth client: **your own OAuth client** (the dialog may word this differently). Enter the client ID and leave the client secret empty. Automatic registration and Claude's own client do not work with this server.
- Request headers: none. Leave Advanced as it is.

To use the server from Claude Code as well, create a second client with
`just client claude-code` (plain: `node scripts/client.ts claude-code`) and
follow what it prints.

You will then see this server's consent page, then GitHub's sign-in. Turn the
connector on in the chats where you want it. The README recommends which tools
to leave on approval.

The connector is what gives Claude the tools. The skill in step 9 is a
separate upload, and neither one installs, removes or repairs the other.

The first deploy creates two resources in your Cloudflare account: a KV
namespace for sign-in state, named after the Worker and the binding
(`outside-view-oauth-kv`), and a D1 database for the call log
(`outside-view-log`). The deploy step then applies the database migrations in
`migrations/`. Neither resource's ID is ever written to `wrangler.jsonc`.

A deploy also creates the Durable Object class that runs background jobs
(`ReviewJob`, bound as `JOBS`). It is declared in `wrangler.jsonc` and needs
no step of its own and no paid plan: it is the SQLite-backed kind, which
Cloudflare's free plan includes.

To apply migrations by hand:
`npx --no-install wrangler d1 migrations apply outside-view-log --remote`

## 8. Check the model provider

```
just smoke
```

Plain command: `node scripts/smoke.ts`

This makes a handful of real, billed calls with fixed, harmless test material,
one or two per tool, and writes metadata only to `smoke.json` in the output
directory. Expect it to take a few minutes and cost about a dollar. It fails if a
model was served by a provider other than the one it is pinned to, or if any
reply held nothing usable. It reads
the key from the `OPENROUTER_API_KEY` environment variable, or from the
reference in `~/.config/outside-view/secrets.json`.

In the OpenRouter account, leave "safety retention" allowed, for Google models
and for all other models (the default for self-serve accounts), or no model can be
served, and make sure no data-region guardrail blocks the region you use.

This checks the provider from this computer. It never touches the deployed
server: for that, see "Checking a deployment" below.

## 9. Upload the skill (optional)

`skill/SKILL.md` teaches Claude when to use each tool, how to present a
review, and how to take a lens itself without a tool. It gives Claude no
tools: those come only from the connector in step 7.

```
just skill
```

Plain command: `node scripts/skill.ts`

This builds `outside-view-skill.zip` in the output directory and prints its
path and the steps: in claude.ai's Skills settings, delete the old
outside-view skill if it is listed, then upload the zip. If you reworded any
lens in your configuration, edit `skill/SKILL.md` to match before you build.

## What to redo after a change

claude.ai holds two separate things: the **connector** (the server's address,
which gives the tools) and the **skill** (instructions only). Redo only what
the change touched.

| What changed                                                 | What to do                                              |
| ------------------------------------------------------------ | ------------------------------------------------------- |
| Server code under `src/`                                     | `just deploy`. Nothing in claude.ai.                    |
| `skill/SKILL.md`                                             | `just skill`, then upload the zip. Leave the connector. |
| Configuration or secrets                                     | `just config` or `just secrets`. Nothing in claude.ai.  |
| Scripts, tests or docs only                                  | Nothing.                                                |
| The Worker's URL, or the connector is missing from claude.ai | Add the connector again (step 7). Leave the skill.      |
| Sign-in fails, or the GitHub OAuth app or allowlist changed  | Disconnect and reconnect the connector in claude.ai.    |
| The connector was added with automatic registration          | `just client`, then add the connector again (step 7).   |

If a chat says the skill loaded but the tools are missing, the connector is
missing or off for that chat. Re-uploading the skill does not fix that.
`CHANGELOG.md` says under each change whether the skill needs uploading again.

## Other recipes

| Recipe               | Plain command                                                                                    | Purpose                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `just setup`         | `node scripts/setup.ts`                                                                          | A first deployment, step by step (see Quick start)          |
| `just check`         | `npx --no-install biome check . && npx --no-install tsc --noEmit && npx --no-install vitest run` | Lint, type-check, unit tests                                |
| `just dev`           | `npx --no-install wrangler dev`                                                                  | Run the Worker locally                                      |
| `just types`         | `npx --no-install wrangler types --include-runtime=false --strict-vars=false`                    | Regenerate binding types after changing `wrangler.jsonc`    |
| `just smoke`         | `node scripts/smoke.ts`                                                                          | Live check against the model provider; writes metadata only |
| `just live`          | `node scripts/live.ts`                                                                           | Live check of the deployed server; writes metadata only     |
| `just upgrade`       | `npm update && npm audit --audit-level=high`                                                     | Refresh the lockfile within the release-age cooldown        |
| `just check-neutral` | `node scripts/check-neutral.ts --all`                                                            | Scan for private terms (see below)                          |

For local development, put local secret values in `.dev.vars`, which is
gitignored.

## If you plan to commit changes

Install the commit hooks once per clone:

```
prek install
prek install --hook-type pre-push
```

They run gitleaks on staged changes, a private-terms scan, file hygiene checks
and Biome. The private-terms scan reads `~/.config/outside-view/terms.txt`, one term per
line, and blocks a commit whose files, paths or message contain one. Terms of
three characters or fewer match as whole words; longer terms match anywhere.
Without that file the scan passes, so it is entirely optional.

The second command adds the scan that runs before a push. It reads the commits
no remote has yet, as git stored them, and is the one that counts. The scan of
the message at commit time is an early warning with one gap: when a message
is written in the editor and `--cleanup` is given on the command line, git
keeps lines that start with `#` and the hook cannot tell, so a term on such a
line is caught only before the push. Nothing on your computer sees text
written on GitHub itself: an issue, a pull request, or the message of a merge
made there. Read those before you post them.

## Troubleshooting

### Errors a tool can return

A failed call returns `{"error": "<code>", "message": "..."}`. The message is fixed text written by the
server, never a provider's own words.

| Code                    | What it means                                                                                                                                                                                   | What to do                                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `input_too_large`       | The inputs together are over the configured character limit. Nothing was sent.                                                                                                                  | Shorten the material, or raise the limit in your configuration.                                                   |
| `denylist_match`        | An input holds a term on the confidentiality denylist. Nothing was sent. The message names the input, the entry's number in your denylist, and where the match is and how long, never the term. | Ask whether the material may go to outside providers. If it may, remove the term from the denylist, or reword it. |
| `invalid_input`         | The arguments did not match the tool's input shape.                                                                                                                                             | Correct the call.                                                                                                 |
| `model_not_allowed`     | The model is not on the server's allowlist.                                                                                                                                                     | Use an allowed model, or add it to the configuration (`just config`).                                             |
| `no_policy`             | The model's vendor has no retention policy in `src/openrouter/policy.ts`.                                                                                                                       | Use an OpenAI or Google model, or add a policy (see "Adding a vendor" below).                                     |
| `no_compliant_endpoint` | No endpoint serves the model under its pinned provider and retention class. Nothing was sent on.                                                                                                | Check the two OpenRouter account settings below; with `region: "eu"`, check that the model is served in the EU.   |
| `web_unavailable`       | `web: true` was asked for on a deployment with `region: "eu"`, where OpenRouter runs no search engine. Nothing was sent.                                                                        | Make the call without `web`, or use the global region.                                                            |
| `wrong_provider`        | A provider other than the pinned one answered. The reply was discarded.                                                                                                                         | Try again. If it repeats, report it: the pin is not holding.                                                      |
| `wrong_model`           | A different model answered than the one requested. The reply was discarded.                                                                                                                     | Try again; check the model ID.                                                                                    |
| `upstream_auth`         | OpenRouter rejected the server's API key.                                                                                                                                                       | Set a valid key: `just secrets`.                                                                                  |
| `upstream_credits`      | The OpenRouter account is out of credit.                                                                                                                                                        | Add credit.                                                                                                       |
| `upstream_refused`      | OpenRouter refused the request: a spending limit, a guardrail or a content policy.                                                                                                              | Check the key's spending limit and the account's guardrails.                                                      |
| `upstream_rate_limited` | OpenRouter is rate limiting.                                                                                                                                                                    | Try again later.                                                                                                  |
| `upstream_error`        | OpenRouter returned another HTTP error.                                                                                                                                                         | Try again; the message carries the status.                                                                        |
| `timeout`               | The call did not finish within its time budget. Nothing keeps running and nothing was kept.                                                                                                     | Call again, with a lower `effort` if one was set.                                                                 |
| `network`               | The Worker could not reach OpenRouter.                                                                                                                                                          | Try again.                                                                                                        |
| `bad_response`          | The reply was not JSON, was in an unexpected shape, or stopped for an unexpected reason.                                                                                                        | Try again.                                                                                                        |
| `content_filtered`      | The model declined to answer.                                                                                                                                                                   | Rephrase, or use another model.                                                                                   |
| `truncated`             | The model ran out of output budget before finishing.                                                                                                                                            | Call again with a lower `effort`.                                                                                 |
| `forbidden`             | The signed-in account is not on the allowlist (HTTP 403).                                                                                                                                       | Add its numeric GitHub ID to `allowed_github_ids`, then `just config`.                                            |
| `server_misconfigured`  | The `USER_CONFIG` secret does not validate, or `OPENROUTER_API_KEY` is not set (HTTP 500).                                                                                                      | Run `just config`, which validates the file before uploading it, or `just secrets`.                               |
| `internal_error`        | Anything else.                                                                                                                                                                                  | Try again; if it repeats, look at the call log with `stats`.                                                      |

A `full_review` can also return a result rather than an error with `degraded: true` and a
`degraded_reason` (for example `chairman_deferred`, `chairman_failed` or `second_opinion_empty`). That
result holds no ruling. `chairman_deferred` comes with a `next_step`: one `chairman` call finishes it.

### Every call fails with `no_compliant_endpoint`

Two OpenRouter account settings can block every call, whatever the code does:

- **Safety retention.** Vertex (Google models) and Azure (OpenAI models) may keep prompts for abuse monitoring.
  OpenRouter admits that only if the account allows "safety retention" (the default for self-serve
  accounts). On an account set to strict zero retention only, every call fails closed. The setting is separate for Google and other models.
- **Data-region guardrail.** A guardrail that excludes the region in use (`region` in your
  configuration) blocks every call to it. Remove the restriction, or set `region` to one it allows.

### `logged: false` on a result

The result is good, but its row was not written to the call log, so `record_outcome` will not find the
call and `stats` will not count it. The usual cause is a database whose migrations have not been applied.
`just deploy` applies them; to do it by hand:

```
npx --no-install wrangler d1 migrations apply outside-view-log --remote
```

### New tools do not show in an open chat

A chat reads the connector's tool list when it starts. Open a new chat. If the tools are still missing,
turn the connector off and on again for that chat, or disconnect and reconnect it in claude.ai's
connector settings. Re-uploading the skill does not help: it carries no tools.

## Running a deployment

### Updating

There is no install step for a Worker: `just install` does not exist here (just answers that the
justfile has no such recipe). `npm ci` installs the dependencies, and `just deploy` is what puts a new
version into use. An update has three parts, each done only if the update touched it.

**1. Find out what is deployed.**

```
curl https://<your-worker-address>/health
```

The `commit` field is the commit that is running. Keep it for step 3.

**2. Deploy the server.**

```
git switch main
git pull --ff-only
npm ci
just check
just deploy
```

Plain commands: the same, with `node scripts/deploy.ts` for `just deploy`. If wrangler says you are not
signed in, run `just login` (plain: `npx --no-install wrangler login`) and deploy again. `just deploy`
applies any new migrations and needs no secret on the command line; secrets and configuration stay in
Cloudflare and carry over. Run `curl .../health` again: `commit` should now be the tip of `main`.
Then run `just live` (next section) to check the server that is now running.

**3. Redo in claude.ai only what changed.** With the commit from step 1:

```
git log --oneline <commit>..main -- skill/SKILL.md
```

If that prints anything, the skill changed: `just skill`, then in claude.ai's Skills settings delete the
old outside-view skill and upload the new zip. The Claude desktop and mobile apps use the same account,
so one upload covers them. If it prints nothing, leave the skill.

The connector needs adding again only in the cases in "What to redo after a change": the Worker's
address changed, or the connector was added with automatic registration. A connector added before
automatic registration was removed (see `CHANGELOG.md`, under Security) still works, but only until its
old registration runs out, at most 90 days after it was added. If you are not sure how yours was added,
add it again: `just client`, then remove the connector in claude.ai and add it with the new client ID
(step 7). Open a new chat afterwards, since a chat reads the tool list when it starts.

`CHANGELOG.md` says under each change whether the skill must be uploaded again and whether the
connector is affected.

### Checking a deployment

```
just live
```

Plain command: `node scripts/live.ts`

This talks only to the deployed server, the way an app does, and takes about two minutes. It checks
that the server answers, that a call with no sign-in is refused, and that the tool list has
`get_review` and `background`. Then it runs one background call from start to finish: a ticket at
once, the result through `get_review`, the result once more within the minute, nothing for a ticket
with the wrong key, nothing for anyone a minute after the result was collected, and the job in the
call log. That one call goes to the second model at `low` effort with fixed, harmless test material,
and costs a few US cents (about three on the first real run). It prints one line per check, writes metadata only to `live.json` in
the output directory, and exits non-zero if any check failed.

It has no way in of its own. It opens the server's consent page in your browser, and you choose
Allow and sign in with GitHub as an account on the allowlist, as you would for an app. What the server
gives it stays in the script's memory and is revoked before it exits.

- The server's address comes from the `deploy.json` that `just deploy` wrote on this computer. On a
  computer that has not deployed, set `OUTSIDE_VIEW_URL` to the Worker URL.
- The first run makes an OAuth client for itself, as `just client` does (so it needs `just login`
  once), and remembers its ID in `~/.config/outside-view/live-client.json`. A client ID is not a
  secret. If you delete that client in Cloudflare, delete the file too.
- The call is logged like any other, so it shows in `stats`.

### Rotating a secret

Make the new value at its source, set it with `just secrets` (or
`npx --no-install wrangler secret put <NAME>`), check that a call works, then revoke the old value.

| Secret                 | Where it comes from                                  | Effect on signed-in sessions                                                                    |
| ---------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `OPENROUTER_API_KEY`   | OpenRouter, Keys                                     | None. Calls fail with `upstream_auth` between revoking the old key and setting the new one.     |
| `GITHUB_CLIENT_SECRET` | The GitHub OAuth app, "Generate a new client secret" | None. It is used only during a sign-in, so existing sessions keep working.                      |
| `GITHUB_CLIENT_ID`     | A new GitHub OAuth app                               | None for existing sessions; new sign-ins go through the new app. Delete the old app afterwards. |
| `USER_CONFIG`          | Your configuration file (`just config`)              | Not a credential. A change to `allowed_github_ids` applies from the next request.               |

Sessions are tokens the Worker issues itself and keeps in its KV namespace; none of the secrets above
signs them.

### Removing someone's access

Take their numeric GitHub ID out of `allowed_github_ids` and run `just config`. The allowlist is
checked on every request and on every token refresh, so their next call is refused with `forbidden`
and their session cannot be renewed. Nothing else is needed.

### Tearing a deployment down

1. Remove the connector in claude.ai, and the skill if you uploaded it.
2. Delete the Worker: `npx --no-install wrangler delete`.
3. Delete the KV namespace: find its ID with `npx --no-install wrangler kv namespace list`, then
   `npx --no-install wrangler kv namespace delete --namespace-id <id>`.
4. Delete the call log: `npx --no-install wrangler d1 delete outside-view-log`.
5. Delete the GitHub OAuth app (GitHub, Settings, Developer settings, OAuth Apps).
6. Revoke the OpenRouter key.
7. Move `~/.config/outside-view/` to the Bin if you no longer need your configuration.

### Cost

Each result reports its cost (`total_cost_usd`), and `stats` totals the call log. `just smoke`, which makes one or two
calls per tool, costs about a dollar.

A rough cost per call at the default models and `medium` effort, from OpenRouter's list prices in December 2026
(Gemini 4 Neon on Vertex: $3 in and $15 out per million tokens; GPT-6.3 Astra on Azure: $8 in and $40 out). These are
estimates, not measurements: a short question with little context sits at the low end, and a long context or a long
reasoning trace moves a call towards the high end.

| Tool                      | Model calls           | Typical        | Ceiling     |
| ------------------------- | --------------------- | -------------- | ----------- |
| `independent_view`        | one second-model call | $0.05 to $0.15 | about $0.55 |
| `challenge`               | one second-model call | $0.05 to $0.15 | about $0.55 |
| `chairman`                | one chairman call     | $0.15 to $0.40 | about $1.50 |
| `full_review`             | one of each           | $0.20 to $0.55 | about $2.10 |
| `stats`, `record_outcome` | none                  | free           | free        |

A call with `web: true` adds one search step: an Exa search (about $0.007 at up to 10 results, list price read on 8 December 2026 on
Exa's own pricing page, which OpenRouter passes on) and one short call to the second model at `low` effort, whose input
grows by the search results. Not yet measured; `just smoke` records it in its `independent_view web` check.

The ceiling is one call that uses the whole input cap (100,000 characters, about 25,000 tokens) and the whole output
budget (32,000 tokens, reasoning included), with no retry. A retry is charged again; the call log records the attempts of
each model call. Prices change: check the model pages on OpenRouter before relying on these
figures, and treat `stats` as the real record.

## Extending it

### Adding a vendor

A model can be called only if its vendor has an entry in `VENDOR_POLICIES` in
`src/openrouter/policy.ts`. Before adding one, the vendor must have at least one OpenRouter endpoint
that:

- is a single, named provider you can pin to (`tags`, one per region; a region it is not served in
  means calls there fail closed);
- offers zero data retention, or at most retention for abuse monitoring with no training use, stated by
  the provider (`retention`: `"zdr"` or `"safety"`); nothing weaker meets the security invariants;
- reports its provider name in the response, so the answer can be checked (`providerName`);
- accepts a known output-budget parameter (`maxTokensParam`) and at least one of the two output modes
  (`outputModes`, the first tried first).

Then add tests beside the existing ones for `policyFor`, add the vendor to the README's trust-model
section, and `just check`. A call to the new vendor is still refused unless the model is also on the
allowlist in your configuration.

## Local development

Copy `.dev.vars.example` to `.dev.vars` (gitignored) and put local values in it. `just dev` runs the
Worker with `wrangler dev`, which uses local KV and D1 stores, not the deployed ones; apply the
migrations to the local database first with
`npx --no-install wrangler d1 migrations apply outside-view-log --local`.

With the placeholder values from `.dev.vars.example` (no real key, no OAuth app), `just dev` starts and
these answer as they do when deployed: `GET /health` returns the name, version and `"commit":"dev"`;
`/.well-known/oauth-authorization-server` advertises `iss` and no registration endpoint; `POST /mcp`
without a token returns 401; `/authorize` with an unknown client returns 400. Wrangler prints a warning
that CIMD is disabled. That is expected: this server does not use CIMD.

A sign-in needs a GitHub OAuth app whose callback URL is the local address, and a model call needs a
real OpenRouter key and is billed; neither has been tried locally. `just check` covers the rest without
any of that: its tests run in the Workers runtime with no network.

To keep the local stores out of the repo folder, add `--persist-to <folder>` to both the migrations
command and `wrangler dev`.

The optional tools: [just](https://just.systems) (`brew install just`), and for commit hooks
[prek](https://prek.j178.dev) and [gitleaks](https://github.com/gitleaks/gitleaks) (`brew install prek
gitleaks`). Every recipe also shows the plain command it runs.

## Telemetry and logging

The recipes and scripts set `WRANGLER_SEND_METRICS=false`, which turns off
Wrangler's usage telemetry. `wrangler.jsonc` keeps Workers observability and
log push off; leave them off, because the Worker handles chat content.
