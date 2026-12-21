// What the pull-request reviewer's Worker is given. Kept apart from the main
// server's `Env`: the two Workers share code, never bindings or secrets.

export interface PrReviewEnv {
  /** OpenRouter key for this Worker alone, set with `wrangler secret put`. */
  readonly OPENROUTER_API_KEY: string;
  /** The GitHub App's numeric ID. */
  readonly GITHUB_APP_ID: string;
  /** The GitHub App's private key, PEM, as GitHub hands it out (PKCS#1) or PKCS#8. */
  readonly GITHUB_APP_PRIVATE_KEY: string;
  /** The webhook secret set on the GitHub App. */
  readonly GITHUB_WEBHOOK_SECRET: string;
  /**
   * Comma-separated numeric IDs of the GitHub accounts (users or organisations)
   * whose repositories may be reviewed. Empty refuses every event.
   */
  readonly ALLOWED_ACCOUNT_IDS: string;
  /** The two reviewing models, comma-separated OpenRouter IDs from two different labs. */
  readonly REVIEW_MODELS: string;
  /** The deployed commit, set at deploy time. */
  readonly COMMIT: string;
  readonly REVIEWS: DurableObjectNamespace<import("./job.ts").PrReviewJob>;
}
