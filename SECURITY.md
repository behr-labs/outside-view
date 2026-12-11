# Security

## Reporting a vulnerability

Report it privately, through GitHub: on this repository's **Security** tab,
choose **Report a vulnerability**. Please do not open a public issue or pull
request for a vulnerability, and do not include real secrets, addresses or
private material in a report.

This is a personal project maintained in spare time. Expect a first answer
within a couple of weeks. There is no bounty.

A useful report says which commit you looked at, what an attacker needs
(for example, only the server's address, or a signed-in account), what they
gain, and how to reproduce it against your own deployment.

## What this covers

The code in this repository: the Worker, its sign-in, its calls to the model
provider, and the scripts that deploy and configure it.

Each deployment belongs to whoever deployed it. This project runs no shared
service and holds nobody's data, so a problem with one deployment's
configuration, secrets or Cloudflare account is for its owner. Never test
against a deployment that is not yours.

## What the design promises

The README lists the [security invariants](README.md#security-invariants) and,
just as plainly, [what the design does not protect
against](README.md#what-this-does-not-protect-against). A way to break an
invariant is a vulnerability. Something on the second list is a known limit;
a report that it is worse than described is still welcome.

Known and accepted:

- Anyone who knows a deployment's address can use up the day's requests on
  Cloudflare's free plan. Requests from callers who have not signed in store
  nothing, but they count.
- A sign-in in progress is held in cookies that expire in the browser after
  ten minutes. The server keeps no record of it, so it cannot end one early.
- A background job that the platform stops is lost: nothing is stored that
  it could be resumed from, and the call has to be made again.
- The limit on background jobs per account is checked before a job starts,
  not held as a lock, so calls made at the same instant can pass it by one or
  two.
- If a job's timer never fires, its record (an ID, a state, a check value and
  times; no content) stays in its Durable Object. An encrypted result that
  outlived its timer would stay unreadable without its ticket.
- An erased result is gone from its Durable Object's storage, but
  Cloudflare's point-in-time recovery may be able to restore that storage
  for up to 30 days, to someone who controls the Cloudflare account. What it
  would restore is ciphertext, and a check value, without the key.
- A client created with `just client` has no secret. Its ID is not a secret
  either: signing in still needs an allowlisted GitHub account.

## Supported versions

Only the latest commit on `main` is supported. If you run your own
deployment, update it when the CHANGELOG lists a security fix.
