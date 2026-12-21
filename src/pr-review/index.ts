// The pull-request reviewer: a GitHub App's webhook. Each new commit on a pull
// request in an allowlisted account gets an independent review by two models
// from two labs, posted as the `independent-review` check. A ruleset that
// requires that check from this App makes the review a gate the author of the
// change cannot speak for.
//
// Routes: GET /health, POST /webhook. Nothing else answers.

import { readCappedBody } from "../body.ts";
import type { PrReviewEnv } from "./env.ts";
import { allowedAccounts, MAX_BODY_BYTES, reviewRequestOf, signatureValid } from "./webhook.ts";

export { PrReviewJob } from "./job.ts";

function status(code: number): Response {
  return new Response(null, { status: code });
}

export async function handle(request: Request, env: PrReviewEnv): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health" && request.method === "GET") {
    return Response.json({ ok: true, commit: env.COMMIT });
  }
  if (url.pathname !== "/webhook") {
    return status(404);
  }
  if (request.method !== "POST") {
    return status(405);
  }
  const body = await readCappedBody(request, MAX_BODY_BYTES);
  if (body === null) {
    return status(413);
  }
  if (!(await signatureValid(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get("x-hub-signature-256")))) {
    return status(401);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return status(400);
  }
  const review = reviewRequestOf(
    request.headers.get("x-github-event"),
    payload,
    allowedAccounts(env.ALLOWED_ACCOUNT_IDS),
    env.GITHUB_APP_ID,
  );
  if (review === null) {
    // Another event, or a repository outside the allowlist: acknowledged, nothing done.
    return status(204);
  }
  const stub = env.REVIEWS.get(env.REVIEWS.idFromName(`${review.repo}#${review.number}`));
  await stub.review(review);
  return status(202);
}

export default {
  fetch(request, env): Promise<Response> {
    return handle(request, env);
  },
} satisfies ExportedHandler<PrReviewEnv>;
