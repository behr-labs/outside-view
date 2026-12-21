// One Durable Object per pull request runs its reviews, so that a review that
// takes minutes is not tied to the webhook delivery, which GitHub abandons
// after ten seconds.
//
// What is stored: the latest review request (repository, number, commit,
// installation), and nothing else. The diff, the models' answers and the
// tokens live in memory for the length of one alarm. A request that arrives
// while a review runs replaces the stored one, and the next alarm reviews the
// newest commit only.

import { DurableObject } from "cloudflare:workers";
import type { PrReviewEnv } from "./env.ts";
import {
  appJwt,
  changedFiles,
  finishCheck,
  type GitHubDeps,
  importAppKey,
  installationToken,
  pullRequest,
  startCheck,
} from "./github.ts";
import { conclude, diffText, refusedOutput, reviewDiff, reviewModels } from "./review.ts";
import type { ReviewRequest } from "./webhook.ts";

/** How the reviewer reaches the network. Tests replace it; production never does. */
export const prReviewRuntime: { fetch: typeof fetch; now: () => number } = {
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
};

/** How long one review may take, model calls included. The platform allows an alarm 15 minutes. */
const REVIEW_BUDGET_MS = 10 * 60_000;
const MAX_OUTPUT_TOKENS = 4_000;

/** Runs one review end to end. Exported for tests; the object below calls it. */
export async function runReview(request: ReviewRequest, env: PrReviewEnv): Promise<"done" | "stale"> {
  const deps: GitHubDeps = { fetch: prReviewRuntime.fetch };
  const models = reviewModels(env.REVIEW_MODELS);
  const key = await importAppKey(env.GITHUB_APP_PRIVATE_KEY);
  const jwt = await appJwt(env.GITHUB_APP_ID, key, Math.floor(prReviewRuntime.now() / 1000));
  const token = await installationToken(deps, jwt, request.installationId);

  const pr = await pullRequest(deps, token, request.repo, request.number);
  if (pr.state !== "open" || pr.headSha !== request.headSha) {
    // Closed, or a newer commit was pushed: its own event reviews that one.
    return "stale";
  }
  if (pr.baseRef !== pr.defaultBranch) {
    // Only a change into the default branch is reviewed, and always against it.
    // A pass earned against another base would follow the commit to a pull
    // request into the default branch, so none is posted at all.
    return "stale";
  }
  const checkId = await startCheck(deps, token, request.repo, request.headSha);
  try {
    // Pinned to the reviewed commit, against the default branch: a push made
    // while this runs cannot change what is reviewed.
    const files = await changedFiles(deps, token, request.repo, pr.defaultBranch, request.headSha);
    const diff = files === null ? { refused: "the change touches too many files" } : diffText(files);
    if ("refused" in diff) {
      await finishCheck(deps, token, request.repo, checkId, "failure", refusedOutput(diff.refused));
      return "done";
    }
    const verdicts = await reviewDiff(models, diff.text, {
      apiKey: env.OPENROUTER_API_KEY,
      fetch: prReviewRuntime.fetch,
      region: "global",
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      deadlineAt: prReviewRuntime.now() + REVIEW_BUDGET_MS,
    });
    const { conclusion, output } = conclude(verdicts, env.COMMIT);
    await finishCheck(deps, token, request.repo, checkId, conclusion, output);
  } catch {
    // The check is open: close it as failed, so the change waits for a re-run or the owner.
    await finishCheck(deps, token, request.repo, checkId, "failure", {
      title: "Review incomplete",
      summary: "The review could not finish. Press Re-run to try again.",
    });
  }
  return "done";
}

export class PrReviewJob extends DurableObject<PrReviewEnv> {
  /** Queues a review of this pull request's commit, replacing any not yet started. */
  async review(request: ReviewRequest): Promise<void> {
    await this.ctx.storage.put("pending", request);
    await this.ctx.storage.setAlarm(prReviewRuntime.now());
  }

  override async alarm(): Promise<void> {
    const request = await this.ctx.storage.get<ReviewRequest>("pending");
    if (request === undefined) {
      return;
    }
    // Taken before the review starts: a request arriving meanwhile is kept for the next alarm.
    await this.ctx.storage.delete("pending");
    try {
      await runReview(request, this.env);
    } catch (error) {
      // Nothing was posted (GitHub could not be reached, or the key is wrong).
      // Put the request back unless a newer one arrived, and let the platform
      // retry the alarm. The required check stays missing meanwhile, which
      // blocks the merge.
      if ((await this.ctx.storage.get("pending")) === undefined) {
        await this.ctx.storage.put("pending", request);
      }
      throw error;
    }
  }
}
