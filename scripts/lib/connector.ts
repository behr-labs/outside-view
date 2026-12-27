// What the scripts print about signing in and connecting an app. Pure, so it
// can be tested. INSTALL.md says the same at more length.

/** Where claude.ai takes the result of a sign-in. The Access application accepts no other web address. */
export const CLAUDE_CALLBACKS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
] as const;

/** The Access application to make in the Cloudflare dashboard, setting by setting. */
export function accessSettings(): readonly string[] {
  return [
    "In the Cloudflare dashboard: Zero Trust > Access controls > Applications > Create, type Self-hosted.",
    "  Destination:      this Worker, so that every address it has is covered. No public paths.",
    "  Policy:           one, action Allow, include Emails: your own address. Never Everyone.",
    "  Sign-in method:   one, and your best protected: anyone who can use it as you is you.",
    "    Your Cloudflare account with two-factor sign-in is good; a code by email is only as safe as the mailbox.",
    "  Session duration: how often you sign in again, up to 1 month. Shorter limits a stolen session.",
    "  Managed OAuth:    on, with these settings:",
    "    clients may register themselves; allowed redirect URIs, exactly these:",
    ...CLAUDE_CALLBACKS.map((address) => `      ${address}`),
    "    localhost and loopback clients: on for Claude Code, or while `just live` runs; otherwise off",
  ];
}

/** What `just deploy` prints about connecting an app: everything the dialog asks for, in one place. */
export function connectorInstructions(connectorUrl: string): readonly string[] {
  return [
    "Custom connector in claude.ai (Settings > Connectors > Add custom connector):",
    `  URL:              ${connectorUrl}`,
    "  Authentication:   Sign in now",
    "  OAuth client ID:  leave empty",
    "  Client secret:    leave empty",
    "  A connector that is already added needs nothing after a deploy. Open a new chat to see new tools.",
    "",
    "Claude Code:",
    `  claude mcp add --transport http outside-view ${connectorUrl}`,
  ];
}
