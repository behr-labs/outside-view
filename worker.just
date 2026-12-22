# Template release v1.0.21. Written by Copier: the release this file came from.
# Template-owned. The verbs every Worker has: check, dev, deploy and upgrade. The repo's own `justfile` imports
# this file and adds its own recipes; a recipe there with the same name as one here replaces it (with
# `set allow-duplicate-recipes`). Settings live here, so the repo's file sets none.
#
# wrangler runs only as `npx --no-install wrangler`: the version in package-lock.json, never a download.
# Each recipe's plain command is the line it runs, so nothing here is needed to use the Worker without just.

set shell := ["bash", "-euo", "pipefail", "-c"]

# wrangler's usage telemetry stays off.
export WRANGLER_SEND_METRICS := "false"

wrangler := "npx --no-install wrangler"

# Leftover merge-conflict lines, Biome, tsc, Vitest. Run before declaring anything done; every commit on main passes it.
check:
    prek run check-merge-conflict --all-files --stage manual
    npx --no-install biome check .
    npx --no-install tsc --noEmit
    npx --no-install vitest run

# Run the Worker locally. Local secret values go in .dev.vars, which git ignores.
dev:
    {{ wrangler }} dev

# Deploy a snapshot of the committed code on main, with the commit passed to the Worker as COMMIT.
deploy *args:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ "$(git rev-parse --abbrev-ref HEAD)" != "main" ]; then
        echo "refusing to deploy: not on main (a deploy is a snapshot of main)" >&2
        exit 1
    fi
    if [ -n "$(git status --porcelain)" ]; then
        echo "refusing to deploy: the working tree has uncommitted changes (a deploy is a snapshot of a commit)" >&2
        exit 1
    fi
    # No terminal: an interactive wrangler that creates a resource writes its ID back into the wrangler config.
    {{ wrangler }} deploy --var "COMMIT:$(git rev-parse HEAD)" {{ args }} < /dev/null | cat
    if [ -n "$(git status --porcelain)" ]; then
        echo "the deploy changed tracked files: check the wrangler config and discard any resource ID" >&2
        exit 1
    fi

# Move dependencies to their newest versions outside the 7-day cooldown, then audit them.
upgrade:
    npm update
    npm audit --audit-level=high
