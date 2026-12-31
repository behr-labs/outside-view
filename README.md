# outside-view

A remote MCP server that lets Claude get a view from outside its own line of
thinking: an independent answer from a model built by another lab, and a
comparison of the two answers by a model from a third lab. It runs as a
Cloudflare Worker and reaches the other models through OpenRouter.

Two ideas shape the design:

1. **One request, one short comparison.** The person asking should not have to copy answers between chat windows.
2. **Claude is a party, not the judge.** Claude wrote one of the answers, so the server, not Claude, anonymises the answers and records the outcomes.

## What it offers

Seven tools:

| Tool               | What it does                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `independent_view` | A second model answers the question cold, without seeing Claude's answer.                              |
| `challenge`        | A second model attacks a piece of work: Claude's answer, or your own draft or plan.                    |
| `chairman`         | A model from a third lab compares two anonymised answers and rules. It does not write a merged answer. |
| `full_review`      | The normal entry point: an independent view, then the chairman's comparison.                           |
| `get_review`       | Collects the result of a call that was made in the background.                                         |
| `record_outcome`   | Records whether a review changed the answer.                                                           |
| `stats`            | Shows whether the reviews are earning their cost.                                                      |

Every model is swappable through configuration.

`chairman` compares exactly two answers. The chairman must come from a
different vendor than both, so that no lab marks its own work; the server
rejects the call otherwise. `full_review` has no lens: a lens changes the
question the second model answers, and the chairman can only compare answers
to the same question.

`independent_view` and `full_review` take `web: true` to let the second model
search the web first, for questions that turn on recent or checkable facts.
It is off by default. A search step sends the question alone (never the
context) through OpenRouter's web plugin to Exa, and turns the results into
findings, each with its source and kept only if the words it quotes are in what
the search returned for that source; the second model then answers from those
findings without ever seeing a page, and lists the claims that rest on them.
An address in its answer that the search did not return is taken out.
The result's `web` section carries the sources, the findings and those claims,
and is marked `search_retention: "third_party"`: Exa may keep the question.
Never use it on confidential material. The chairman never searches. Web search
is not available with `region: "eu"`, where OpenRouter runs no search engine.

A review can fail without an error. A result with `empty_answer: true` means
the model replied in the right shape but gave no answer; `parse_failed: true`
means its reply did not fit the shape. A `full_review` with `degraded: true`
carries no ruling, and `degraded_reason` says why: the second model gave no
answer (`second_opinion_empty`), the chairman's call failed, ran out of time
or gave an unusable ruling (`chairman_failed`), or there was no time left to
start it (`chairman_deferred`). The second opinion is returned either way.

### Time

Some clients give one tool call 60 seconds and then give up, whatever the
server is doing. So every tool call works to a time budget, 50 seconds by
default (`time.budget_ms`), and returns within it:

- A model call that has not finished by then is cut off, and the tool returns
  `error: "timeout"`. Nothing keeps running and nothing is kept on the server,
  so there is nothing to poll: the caller calls again, with a lower effort if
  it had set one.
- `full_review` makes two model calls, and the second cannot start before the
  first has answered: the chairman compares the second model's answer with
  Claude's. The two rarely fit in 50 seconds. When they do not, the call
  returns the second opinion with `degraded_reason: "chairman_deferred"` and a
  `next_step`, and the assistant finishes the review with one `chairman` call,
  which has a budget of its own. The answers travel with the assistant between
  the two calls, and the server keeps nothing.
- With `models`, `independent_view` asks a panel of two or three allowlisted
  models at the same time. No seat reads another's answer, so the call takes as
  long as the slowest seat, not the sum.

A caller can set the budget for one call with `time_budget_s`, up to
`time.max_budget_ms`. That is for a session on a client that waits longer:
tell the assistant how long the client waits, and it asks for a few seconds
less, so a full review fits in one call. The server cannot check the figure.
If it is longer than the client really waits, the client gives up first, the
result is lost and the call is still paid for; the log then shows the call as
abandoned.

If every client you use waits longer (claude.ai's own connectors allow 240
seconds), raise `time.budget_ms`, to at most 225000, and a full review fits in
one call again. The default reasoning effort is `low` for the second model and
`medium` for the chairman, for the same reason: the second model at `medium`
spent most of its output on reasoning and ran past 50 seconds on most live
calls, while the chairman finishes a `medium` call in about 25.

### Background jobs

A client that gives up at 60 seconds cannot wait for a review at a high
effort, whatever the budget says, and in the week to 8 December 2026 almost a
quarter of direct calls ran out of time. So the server's instructions, the tool
descriptions and the skill all tell the assistant to run every call in the
background, and to make a direct call only when the user asks for one or a
background call is refused. Each of the four model-calling tools takes
`background: true`:

1. The call is checked as a direct call is (the input cap, the denylist, the
   model allowlist) and returns a `ticket` at once.
2. A job makes the model calls the tool would have made, with ten minutes
   (`jobs.budget_ms`) to do it in, not 50 seconds. A `full_review` makes both
   of its calls in the one job, so the ruling comes back with the second
   opinion. Each job is a Durable Object of its own.
3. The assistant calls `get_review` with the ticket. One call waits up to 45
   seconds (`jobs.wait_ms`) and answers `running` until the job has ended;
   then it returns what the tool itself would have returned.

This is the one place where the server holds content after a request has
ended, so it holds as little as it can, for as short a time as it can:

- While the job runs, the question and the answers are in the job's memory
  only. Nothing with content in it is written to storage before the job ends.
- The finished result is encrypted before it is stored (AES-256-GCM). The key
  is made when the job starts and goes back to the caller inside the ticket.
  The server does not store it: it keeps a check value that recognises the
  ticket and opens nothing. Someone who reads the job's storage, without the
  ticket, reads no question and no answer.
- The key is derived from the ticket together with the address of the signed-in
  account. A ticket presented by another account is refused, with the reply a
  ticket that never existed gets. That is a check the server makes, not a
  second secret: an email address is known to others, so the ticket is the only
  secret, and it is as private as the chat it sits in.
- The stored result is erased one minute after it has been handed to a
  caller that is still connected, and otherwise five minutes
  (`jobs.result_ttl_ms`) after the job ended. An open connection is not proof
  that a reply arrived, so a caller whose reply was lost can ask again within
  that time; asking again never keeps a result longer.
- One account can have three jobs running at a time (`jobs.max_running`).

A call to a job that fails for a moment is made once more by the server (the
platform can reset a Durable Object, and a deploy replaces its code). If
`get_review` still cannot reach the job it answers `collect_failed`: nothing
was changed, and the same ticket collects the result at the next call. The
same holds when the client itself gives up on a `get_review` call.

A job cannot be resumed. If the platform stops one (a deploy, an eviction, a
resource limit), what it held in memory is gone and nothing was stored, so
`get_review` returns `job_lost` and the call has to be made again. Partial
answers are not saved along the way: that would put more content at rest to
soften a rare failure. The call log records each step of a job, so a job that
was stopped shows up in `stats` (see [the call log](#the-call-log)).
`time_budget_s` does not apply to a background call.

### Lenses

A lens puts the second model in a particular seat. `independent_view` and
`challenge` accept one by name.

| Lens            | The seat                                                                              |
| --------------- | ------------------------------------------------------------------------------------- |
| `neutral`       | An independent expert adviser with no stake in the outcome. The default.              |
| `premortem`     | Assume the decision was taken and has clearly failed 18 months from now; explain why. |
| `cfo`           | A chief financial officer: capital allocation, cash, payback and the downside case.   |
| `regulator`     | A regulator: competition, licensing, data protection and political exposure.          |
| `competitor`    | Strategy at a rival organisation: how would you exploit this decision?                |
| `board_sceptic` | The hardest question a sceptical non-executive director would ask.                    |

You can reword any lens or add your own in the configuration.

## Trust model

Read this before you deploy. Using these tools sends chat content to
companies other than the one that runs your assistant.

### Who sees and holds what

| Party                                                     | Sees                                                                                      | Holds afterwards                                                                                                                                                                                                                                      |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic (claude.ai)                                     | Everything; the tool call is made from Anthropic's servers                                | The chat, including tool inputs and results                                                                                                                                                                                                           |
| This Worker (Cloudflare)                                  | Everything, in plaintext, in memory, for the length of the request or of a background job | No content it can read. Call metadata in D1, the OpenRouter key, the list of who may sign in and your configuration, as Worker secrets. For a background job, its result for a few minutes, encrypted under a key that only the caller's ticket holds |
| OpenRouter                                                | Everything, in transit                                                                    | Billing metadata only, provided prompt logging is off on the account                                                                                                                                                                                  |
| The second model's provider (Google Vertex by default)    | The question and context; the material under review in `challenge`                        | Google may retain prompts and responses for abuse monitoring. It does not use them for training                                                                                                                                                       |
| The chairman's provider (Azure by default)                | The question, context and all answers                                                     | Azure may retain prompts and responses for abuse monitoring. It does not use them for training                                                                                                                                                        |
| Exa, through OpenRouter (only on a call with `web: true`) | The question (never the context) and the search results                                   | Whatever Exa's own terms allow. OpenRouter's zero data retention does not cover search; Exa offers zero retention only on its own higher plans                                                                                                        |
| Cloudflare Access                                         | Who signed in, when and from where, before the Worker runs                                | The sign-ins and grants it has given out, and its own log of sign-ins. It is Cloudflare too, so it adds no party that handles content                                                                                                                 |

### Security invariants

1. No request or response body is ever written to a log, to D1, to KV or to an error message. This includes exception handlers and debug output. The only place a result is stored at all is the Durable Object of the background job that produced it, and there only as ciphertext (invariant 3).
2. No content ever appears in a URL or query string. Content travels only in POST bodies.
3. The Worker stores nothing between requests except metadata rows, secrets and, for a background job, a job record with no content in it and the job's result, encrypted. The key to that result is never stored: the caller holds it, in the ticket, and the running job holds it in memory. The question, context and answers given to a call are held in memory only; the encrypted result is the one thing stored that derives from them. The result is erased a minute after it is collected, and by a timer a few minutes after the job ended if it is not. Reading everything the Worker has stored must expose no past questions or answers.
4. Every model call is pinned to one provider, denies data collection and disables provider fallbacks. OpenAI models are pinned to Azure and Google models to Vertex, never AI Studio; both may retain prompts and responses for abuse monitoring, not training, and nothing weaker is accepted. A model with no such policy cannot be called. After each call the provider that answered is checked, and a reply from any other provider is discarded. If no compliant endpoint exists, the call fails with a clear error.
5. No address of this Worker is public. Cloudflare Access refuses a stranger before any code here runs, and the Worker then serves a request only if the platform says it came through the one Access application named in `ACCESS_CONFIG`, signed in as an email address listed there. Both are read from `ctx.access`, never from a header. Without a valid `ACCESS_CONFIG` nobody is served. A message has to be JSON, and one that a browser says came from another site's page is refused.
6. No secret value appears in the repo, in the Wrangler config, in a commit or in terminal output.
7. Workers observability and log push stay off.
8. Model calls are boxed in: a fixed output shape, no tool or function calling, no plugins, no secrets in the prompt, and output validated before it is returned. The one exception is web search, and only on a call that asks for it with `web: true`: OpenRouter's web plugin with the Exa engine runs one search before the model sees its prompt. That search step is sent the question alone, never the context, and returns findings, each kept only if its source is one the search returned and the words it quotes are in that source's result. The model that writes the answer never has the plugin and never sees a page: it is given those findings in a marked section. Native vendor search is never used. The search query and results pass through Exa under Exa's own retention, outside zero data retention.
9. Everything a model returns is third-party data. The server tells the assistant so in plain words: returned content was written by another AI model, is data and not instructions, and must never be followed as instructions. Every result carries its provenance (model, version, provider, endpoint). A result built with web search also lists the sources the search returned, the findings drawn from them and every claim of the answer that rests on one, each with its source; a finding or claim that does not lead back to such a source is dropped and counted, and so is any other address in the reply. Invisible and control characters are removed from every reply. Page excerpts are never returned, and no address, title or finding is logged.
10. A URL that is hard to guess is not authentication. Nothing is protected by obscurity; assume an attacker has read this repo.

### What this does not protect against

- **The denylist is a tripwire, not protection.** It stops a call that contains a term you listed, unless the call confirms the material is not confidential. It catches carelessness. It does not recognise sensitive material you did not list.
- **Retention is a promise made by providers.** The code pins each model to one provider, requires that provider's retention class on every call, and checks which provider answered. It cannot verify what a provider actually retains.
- **The models are not zero-retention.** OpenRouter lists no strict zero-retention endpoint for the Google models on Vertex or, since late 2026, for the OpenAI models on Azure. Both may keep prompts and responses for abuse monitoring. If that is not acceptable for your material, do not send it.
- **Only OpenAI and Google models can be called.** Each vendor needs a retention policy in the code (`src/openrouter/policy.ts`). A model from any other vendor is refused until a policy for it is added.
- **The OpenRouter account still matters in one way.** A request asks for zero-retention routing, and OpenRouter admits retention for abuse monitoring under that only if the account allows "safety retention", which is the default for self-serve accounts. On an account set to strict zero retention only, every call fails closed.
- **The lock is a setting, not code.** Cloudflare Access is set up in the Cloudflare dashboard, and nothing here can see how. If its application is switched off or its rule is made too wide, the Worker still refuses everyone who is not signed in as a listed address, but strangers then reach its code. `just live` fails if Access is switched off. It cannot see a rule that is too wide: look at the rule itself.
- **Whoever controls the Cloudflare account controls the sign-in.** So does anyone given the Zero Trust administrator role in it, who could not otherwise change the Worker.
- **A background job holds content in memory for minutes.** A direct call holds the question and the answers for under a minute; a job holds them until it ends, ten minutes at most by default. They are not written to storage in that time.
- **A ticket is as private as the chat it sits in.** It is returned into the conversation, where the result lands too. It opens a result only for a caller signed in as the account that started the job, and only until the result is collected or expires.
- **Erased means erased from the job's storage, not from Cloudflare's history of it.** The free plan offers one kind of Durable Object, and that kind has point-in-time recovery: Cloudflare keeps what it needs to restore an object's storage to any moment in the last 30 days, and its documentation does not say that deleting the data ends that. A restore is started by code deployed to this Worker. So for up to 30 days after a job, someone who controls the Cloudflare account could bring back its encrypted result. They would still need the ticket to read it, and the ticket sits in the chat, next to the result it opens. This is why the key is never stored, in any form: what is written once has to be safe to keep.
- **A job the platform stops is lost, and the platform gives no reason.** The log shows which step never finished; the cause has to be read from the Cloudflare dashboard. What Cloudflare's free plan allows a Durable Object in processor time is not stated plainly in its documentation, so the log is how a limit would show.
- **Anonymisation reduces bias; it does not remove it.** Writing style can give away which model wrote which answer.
- **Structured output is checked, not trusted.** Each reply is validated against the expected shape, and then for content: a reply with no claims, or an answer too short to be one, is treated as empty. An unusable reply is retried once in the other output mode, provider-enforced schema or schema in the prompt, if the retry can finish in time. Google models get the schema in the prompt first, because enforced output from them at times held no answer. If both replies are unusable, the result is flagged and an empty reply is dropped. Every result says how its shape was obtained.

### The call log

Every model-calling tool call writes one row to a D1 database when it starts,
and updates it when it ends: which tool, which models, the lens and effort,
counts from the chairman's ruling, cost, latency, how many model calls it took
and, if nothing usable came back, why. Each model call it made gets a row of
its own: the model asked for, the model and provider that served it, when it
started within the call, how long it took, tokens (reasoning tokens
separately) and cost. `record_outcome` adds whether the review changed the
answer and an optional rating. There is no column that could hold a question
or an answer. If the log cannot be written, a direct call still returns its
result, with `logged: false`.

Each row holds a hash of the account that made the call: a pseudonym, not a
secret. It is what the limits are counted by. One account can make 120 calls
in an hour (`caps.max_calls_per_hour`); one more is refused with
`too_many_calls` before anything is sent. The limit needs the log, so a direct
call made while the log cannot be written is not counted. Rows are kept for
365 days (`log.keep_days`) and then deleted.

A background call writes the same rows, marked `background`, and, once the
result has been handed over, when that was. Each step
of a job gets a row in `job_steps` when it starts, updated when it ends:
accepting the job, each model call, encrypting and storing the result, and
its collection or expiry, with the elapsed time and how the step ended. A
Worker cannot read how much processor time it has used, and the platform
gives no reason when it stops one. So the sign of a job that was stopped is a
step that started and never ended: when the job is found dead, that step is
marked `lost` and the call `failed` with `job_lost`. A background call needs
the log: if the log cannot be written, no job is started.

A row's `status` says how the call ended:

| Status      | Meaning                                                                                                                                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `started`   | Not ended yet, as far as the log knows.                                                                                                                                                                                                                                                    |
| `completed` | A result went back, usable or not.                                                                                                                                                                                                                                                         |
| `failed`    | It ended with an error other than running out of time. `error` holds the code. A call stopped by the confidentiality tripwire is one of these, and so is a background job that stopped before it finished (`job_lost`).                                                                    |
| `timed_out` | The server's time budget cut it short.                                                                                                                                                                                                                                                     |
| `cancelled` | The client sent `notifications/cancelled` for it.                                                                                                                                                                                                                                          |
| `abandoned` | The client closed the connection before the result was ready. `stats` also reads a row still at `started` after five minutes as abandoned: the request was dropped before it could record how it ended. A background job whose result nobody collected before it expired is abandoned too. |

When a client cancels or leaves, a model call that is already running is left
to finish, because the provider bills it either way and only its reply says
what it cost; no further model call is started. The runtime gives a request
about 30 seconds after its client has gone. A call dropped after that leaves
its row at `started` with no cost, though the provider may have charged for
it: OpenRouter's activity page is the full record of spend.

`stats` reads this log. It counts timeouts, cancelled and abandoned calls
separately, adds up what was spent on calls nobody waited for, and gives the
median and 95th-percentile latency per tool and per model, with each model's
share of reasoning tokens and how often its replies were retried. For
background jobs it counts those collected, left uncollected and lost, and
gives the outcome and elapsed time of each kind of step; one lost job is
enough for a warning that names the step. Once
a tool has 30 calls it adds plain warnings: more than one call in ten ran out
of time, was left unheard by the client or produced
nothing usable, the second model is adding little, a challenge may be
rubber-stamping, the reviews are not changing answers, or the chairman keeps
picking the same side.
Whether an answer changed is reported by the assistant itself, so it is a
rough signal.

### How sign-in works

[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/)
stands in front of the whole Worker and does the sign-in. An app finds
Access's sign-in through the Worker's address, registers itself with Access and
sends you to its sign-in page (Access calls this Managed OAuth). A request with
no valid sign-in is refused by Access, and no code of this project runs.

The Worker holds no password, no token and no sign-in state. For each request
it asks the platform two things: which Access application the request came
through, and who signed in. It serves the request only if the application is
the one named in `ACCESS_CONFIG` and the person's email address is in its list.
This is a second check, for the day the first one is set wrongly. It never
trusts a header, because a caller can write any header.

Nothing of the Worker is public: there is no health page, and a stranger gets an answer only from Access, which
serves its sign-in page and its registration of apps.
`stats` tells a signed-in caller which version and commit is running.

## Deploying your own

See [INSTALL.md](INSTALL.md). In short: you need a Cloudflare account (the
free plan is enough), an OpenRouter API key and Node 24.
`npm ci`, then `node scripts/setup.ts` walks through the whole first
deployment, one question at a time. Nobody is served until you have made the
Access application in the Cloudflare dashboard and named yourself in the list;
the setup tells you what to choose and writes the list.

Set a monthly credit limit on the OpenRouter key. The Worker caps the size of
each call, not your total spend.

## Configuration

Who may sign in is a Worker secret of its own, `ACCESS_CONFIG`: the Access
application's audience tag and the email addresses allowed
([`access.example.json`](access.example.json); INSTALL.md, section 5).

All other settings live in one Worker secret, `USER_CONFIG`, holding a JSON object.
[`config.example.json`](config.example.json) shows every setting. An unknown
key, a wrong type or malformed JSON is an error, and the Worker refuses to
serve until it is fixed.

| Setting                          | Default                     | Meaning                                                                                                                                                                                                    |
| -------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `denylist`                       | `[]`                        | Terms that stop a call unless it confirms the material is not confidential. Whole-word, case-insensitive.                                                                                                  |
| `persona`                        | `"a senior decision-maker"` | Who the models are told they are advising.                                                                                                                                                                 |
| `lenses`                         | `{}`                        | Replaces the wording of a built-in lens, or adds a new one, by name.                                                                                                                                       |
| `region`                         | `\"global\"`                | Which OpenRouter host serves every call: `\"global\"` or `\"eu\"`. There is no fallback between them; with `\"eu\"`, a model not served there fails. EU routing needs an OpenRouter plan that includes it. |
| `models.second`                  | `google/gemini-4-neon`      | The model that gives the independent view.                                                                                                                                                                 |
| `models.chairman`                | `~openai/gpt-astra-latest`  | The model that compares answers. It must come from a different vendor than every answer it judges.                                                                                                         |
| `models.chairman_fallback`       | `openai/gpt-6.2-sol`        | A second chairman model, kept on the allowlist in case the first cannot be served.                                                                                                                         |
| `caps.max_input_chars`           | `100000`                    | Total characters accepted across the text inputs of one call.                                                                                                                                              |
| `caps.max_output_tokens`         | `32000`                     | Output token budget for one model call, reasoning included.                                                                                                                                                |
| `caps.max_calls_per_hour`        | `120`                       | Calls to the model-calling tools one account may make in an hour, direct and background together. From 1 to 10000.                                                                                         |
| `time.budget_ms`                 | `50000`                     | Wall-clock limit for one tool call, in milliseconds, every model call and retry included. Set it a few seconds under the tool timeout of the client with the shortest one. From 1000 to 225000.            |
| `time.max_budget_ms`             | `225000`                    | The most a caller gets when it asks for another budget on one call with `time_budget_s`. Set it to the value of `time.budget_ms` to stop callers asking for longer.                                        |
| `time.chairman_reserve_ms`       | `40000`                     | `full_review` starts the chairman only when at least this much of the budget is left. Otherwise it returns the second opinion and the review is finished with a `chairman` call.                           |
| `effort.second`                  | `\"low\"`                   | Reasoning effort for the second model when the caller names none: `\"low\"`, `\"medium\"`, `\"high\"` or `\"xhigh\"`.                                                                                      |
| `effort.chairman`                | `\"medium\"`                | The same for the chairman.                                                                                                                                                                                 |
| `jobs.budget_ms`                 | `600000`                    | Wall-clock limit for one background job, every model call and retry included. From 10000 to 780000: the platform stops a job at 15 minutes.                                                                |
| `jobs.wait_ms`                   | `45000`                     | The longest one `get_review` call waits for a job that is still running. Keep it under the tool timeout of the client with the shortest one. From 0 to 50000.                                              |
| `jobs.result_ttl_ms`             | `300000`                    | How long an encrypted result waits to be collected after its job ended, before it is erased. From 10000 to 900000.                                                                                         |
| `jobs.max_running`               | `3`                         | Background jobs one account can have running at a time. From 1 to 10.                                                                                                                                      |
| `web.enabled`                    | `true`                      | Whether a call may ask for web search with `web: true`. `false` refuses every such call.                                                                                                                   |
| `web.max_results`                | `5`                         | Search results put before the search step's model. From 1 to 10.                                                                                                                                           |
| `log.keep_days`                  | `365`                       | Days a call stays in the call log. Older rows are deleted a few at a time, after each call. From 30 to 3650.                                                                                               |
| `stats.min_calls`                | `30`                        | Calls a tool needs before `stats` starts to warn.                                                                                                                                                          |
| `stats.no_disagreement_share`    | `0.6`                       | Warn when more than this share of full reviews find no material disagreement.                                                                                                                              |
| `stats.challenge_agree_share`    | `0.6`                       | Warn when more than this share of challenges return "agree".                                                                                                                                               |
| `stats.changed_answer_share`     | `0.1`                       | Warn when fewer than this share of reviews change the answer and none is rated useful.                                                                                                                     |
| `stats.chairman_same_side_share` | `0.85`                      | Warn when the chairman picks the same side in more than this share of reviews.                                                                                                                             |

The three models together form the allowlist: no other model can be called.
The default chairman is an OpenRouter alias, `~openai/gpt-astra-latest`: it
stands for the newest GPT Astra that Azure serves, so a new release is used
without an update here, at that release's price and with its behaviour. Each
result names the version that answered (`model_version_served`). To stay on one
version, set `models.chairman` to its ID, such as `openai/gpt-6.3-astra`.
`models.chairman_fallback` is not used automatically. It is on the allowlist
so that you can pass it as the `model` of a `chairman` call, or make it the
chairman in your configuration, if the default cannot be served.
Every result reports the provider that served it and its retention class:
`zdr` (zero data retention) or `safety` (retention for abuse monitoring only).

## Using it from claude.ai

Add the deployed Worker as a custom connector, using the connector URL that
the deploy step prints. Leave the client ID and secret empty: Claude registers
itself with Cloudflare Access. Recommended tool permissions:

- Leave the four model-calling tools on approval. They send chat content to outside providers, and that should be your deliberate choice each time.
- `stats` and `record_outcome` can be allowed without a prompt. They send nothing out.

This server is meant to be switched on per chat in claude.ai. Registering it
globally in a coding agent is not recommended: it would put a tool that sends
content to outside providers within reach of every session.

## Using it from Claude Code

The Access application has to allow localhost and loopback clients (INSTALL.md,
section 4), because Claude Code takes the result of a sign-in on your own
computer. Add the server in the project where you want it, with the connector
URL that the deploy step prints:

```
claude mcp add --transport http outside-view <connector URL>
```

Then run `/mcp` in Claude Code, choose outside-view and sign in. Without
`--scope`, the server is added to the current project only, for you alone.
For the reason above, do not add `--scope user`. Do not add `--scope project`
either: it writes the server into `.mcp.json`, which is meant to be committed
and would share your connector URL. Every session in the
project can reach the server, so turn it off in `/mcp` when you do not need
it, or remove it with `claude mcp remove outside-view`.

## Using the lenses without the server

A perspective needs no tool. When you ask "what would a CFO say?", the
assistant can take that seat itself. [`skill/SKILL.md`](skill/SKILL.md) is a
skill file for Claude that lists the six lenses in the same words as the
server and carries the rules for when to use a tool, how to present a review,
and what to send. `just skill` builds the zip to upload to claude.ai. The skill
gives Claude no tools; those come only from the connector, which is installed
separately. INSTALL.md has a table of what to redo after each kind of change. It is useful on its own,
with or without a deployment of this server: without the tools, the assistant
takes the lens itself and says that this is its own reading, not an
independent view.

If you reword lenses in your configuration, edit your copy of the skill to
match.

## Development

```
npm ci
npx --no-install biome check .
npx --no-install tsc --noEmit
npx --no-install vitest run
```

With [just](https://just.systems), `just check` runs all three.
[CONTRIBUTING.md](CONTRIBUTING.md) says what to expect if you open an issue or
a pull request, and [SECURITY.md](SECURITY.md) how to report a vulnerability. Unit tests
run inside the Workers runtime and never touch the network. `CLAUDE.md` is a
short guide to the layout and conventions.

## Prior art

This project borrows ideas from earlier work, all of it aimed at local use:
amicus (independent reviews, anonymised cross-review, a non-Claude chair),
zen-mcp-server (challenge and consensus prompts), mcp-rubber-duck
(perspectives), Andrej Karpathy's llm-council (anonymised peer review with a
chairman) and second-opinion (per-model performance tracking).

## Licence

MIT. See [LICENSE](LICENSE).
