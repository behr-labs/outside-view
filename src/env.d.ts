// Bindings that Wrangler's generated types do not know about.

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

declare global {
  interface Env {
    /** Worker secrets, set with `wrangler secret put`. */
    OPENROUTER_API_KEY: string;
    GITHUB_CLIENT_ID: string;
    GITHUB_CLIENT_SECRET: string;
    /** Optional JSON settings. Missing or blank means all defaults. */
    USER_CONFIG?: string;
    /** Injected by the OAuth provider for the sign-in routes. */
    OAUTH_PROVIDER: OAuthHelpers;
  }
}
