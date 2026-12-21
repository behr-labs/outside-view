# Thin recipes. The logic lives in scripts/. Every recipe has a plain-command
# equivalent in INSTALL.md for people who do not use just.
#
# check, dev and upgrade, the shell, `wrangler` and WRANGLER_SEND_METRICS=false
# come from worker.just, which is template-owned. The recipes below are this
# repo's own. deploy replaces the kind's: this one also applies D1 migrations
# and prints the values a sign-in app needs.

set allow-duplicate-recipes

import 'worker.just'

# List the recipes.
default:
    @just --list

# Scan tracked files, ref names and the full history for private terms.
check-neutral:
    node scripts/check-neutral.ts --all

# Regenerate worker-configuration.d.ts after changing wrangler.jsonc.
types:
    {{ wrangler }} types --include-runtime=false --strict-vars=false

# Sign in to Cloudflare in the browser.
login:
    {{ wrangler }} login

# A first deployment from start to finish, one question at a time. Safe to run again.
setup:
    node scripts/setup.ts

# Deploy the committed code on main. Refuses a dirty tree or another branch.
deploy:
    node scripts/deploy.ts

# Set the Worker secrets. Prints nothing.
secrets:
    node scripts/secrets.ts

# Create an OAuth client for an app (claude, claude-code or live), print its client ID and save it for
# `just deploy` to print. With an existing ID, save that one and make no client.
client app="claude" id="":
    node scripts/client.ts {{ quote(app) }} {{ quote(id) }}

# Validate a config file and upload it as the USER_CONFIG secret.
config file="":
    node scripts/config.ts {{ quote(file) }}

# Build the skill zip for claude.ai and print how to upload it. Skill only, never the connector.
skill:
    node scripts/skill.ts

# Live check against the model provider. Writes metadata only.
smoke:
    node scripts/smoke.ts

# Live check of the deployed server: sign-in, tool list, one background job end to end. Metadata only.
live:
    node scripts/live.ts

# Deploy the pull-request reviewer (a second Worker) from the committed code on main.
pr-review-deploy:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ "$(git rev-parse --abbrev-ref HEAD)" != "main" ] || [ -n "$(git status --porcelain)" ]; then
        echo "refusing to deploy: be on main with a clean tree (a deploy is a snapshot of a commit)" >&2
        exit 1
    fi
    {{ wrangler }} deploy -c pr-review/wrangler.jsonc --var "COMMIT:$(git rev-parse HEAD)" < /dev/null | cat

# Set the pull-request reviewer's five secrets, one hidden prompt each. Prints nothing.
pr-review-secrets:
    #!/usr/bin/env bash
    set -euo pipefail
    for name in OPENROUTER_API_KEY GITHUB_APP_ID GITHUB_APP_PRIVATE_KEY GITHUB_WEBHOOK_SECRET ALLOWED_ACCOUNT_IDS; do
        echo "== $name"
        {{ wrangler }} secret put "$name" -c pr-review/wrangler.jsonc
    done
