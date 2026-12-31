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

- The sign-in is Cloudflare Access, set up in the Cloudflare dashboard. The
  Worker cannot see those settings. It makes its own check of the application
  and the person on every request, and `just live` checks that a stranger is
  refused. The Worker takes Access's word for who signed in, so the sign-in is
  as strong as the weakest method the application allows. Allow one, with a
  second factor.
- Access has to allow localhost and loopback clients for Claude Code and
  `just live`. Any program on a computer can then ask to be let in; it still
  needs a listed person to allow it. While your browser is signed in to Access,
  that is one click and no new sign-in, so read the page before you allow.
- A background job that the platform stops is lost: nothing is stored that
  it could be resumed from, and the call has to be made again.
- The limits per account (calls in an hour, background jobs at a time) are
  counted in the call log, in the statement that records the call. A direct
  call made while the log cannot be written is not counted; a background one
  is refused.
- If a job's timer never fires, its record (an ID, a state, a check value and
  times; no content) stays in its Durable Object. An encrypted result that
  outlived its timer would stay unreadable without its ticket.
- An erased result is gone from its Durable Object's storage, but
  Cloudflare's point-in-time recovery may be able to restore that storage
  for up to 30 days, to someone who controls the Cloudflare account. What it
  would restore is ciphertext, and a check value, without the key.

## Supported versions

Only the latest commit on `main` is supported. If you run your own
deployment, update it when the CHANGELOG lists a security fix.
