#!/usr/bin/env bash
# `npm run check`: the fast gate to run before every commit and push (target
# well under 30 s on a warm tree). It catches what a deploy build would fail
# on: codegen output out of date, and code that does not compile (backend and
# web). `npm run check:all` is the full gate (lint, build, web tests,
# prettier, kernel contracts); run it once when the work is done.
#
# Codegen writes generated files (firebase/functions/generated,
# web/app/src/generated): commit whatever it changed together with your edits.
#
# `npm run check -- --fast` (what `spaceboy push` runs) skips what is safe to
# skip on the way to a development deploy: the separate typechecks of
# web/core and web/design-system (kernel-owned, unchanged in a project, and
# web/app's typecheck already checks every use of them), the typed client
# in client/ (scripts and bots; not deployed), and the kernel wiring
# warnings. The backend, the web app, codegen and migration names are
# checked either way. `npm run check:all` and CI check everything.

source "$(dirname "$0")/lib/common.sh"
cd "$REPO_ROOT"

FAST=false
for arg in "$@"; do
    case "$arg" in
        --fast) FAST=true ;;
        *) fail "Unknown option $arg. Usage: npm run check [-- --fast]" ;;
    esac
done

CHECK_BACKEND=true
if [ -f repobot.deploy.json ]; then
    eval "$(node scripts/lib/check-scope.mjs)"
fi

started=$(date +%s)
if [ "$CHECK_BACKEND" = true ]; then
    log "Codegen (skips itself when the schema is unchanged)..."
    bash scripts/codegen.sh >"$LOG_DIR/check-codegen.log" 2>&1 || {
        cat "$LOG_DIR/check-codegen.log" >&2
        fail "Codegen failed (above). Fix the .gql/.proto/operation it names."
    }
fi

# Committed config must never hold a deployed endpoint URL.
node scripts/check-committed-endpoints.mjs ||
    fail "Remove the endpoint URL named above; run spaceboy app config instead (never commit endpoint URLs)."

# A phone screen shows a caught error only through ApiError.message(for:) /
# ApiException.messageFor: a cancelled call is never an error on screen.
node scripts/check-phone-error-messages.mjs ||
    fail "Show the caught error named above through ApiError.message(for: error) (iOS) or ApiException.messageFor(e) (Android)."

# Migration file names decide the order they apply in (kernel-owned check).
if [ "$CHECK_BACKEND" = true ] && [ -f scripts/scaffold/check-migrations.mjs ]; then
    node scripts/scaffold/check-migrations.mjs ||
        fail "Rename the migration above (it has not shipped, so renaming is safe), or create it with: spaceboy add migration <description>"
fi

if [ "$FAST" = true ]; then
    log "Typechecking backend and web app (parallel; --fast)..."
else
    log "Typechecking backend and web (parallel)..."
fi
if [ "$CHECK_BACKEND" = true ]; then
    # Incremental: a re-run re-checks only what changed (cache under node_modules).
    run_bg backend-typecheck npx --no-install tsc -p firebase/functions/tsconfig.json --noEmit \
        --incremental --tsBuildInfoFile firebase/functions/node_modules/.cache/repobot-typecheck.tsbuildinfo
fi
if [ "$FAST" = true ]; then
    run_bg web-typecheck npm --workspace web/app run typecheck
else
    run_bg web-typecheck npm run typecheck
    if [ -f client/tsconfig.json ]; then
        run_bg client-typecheck "$REPO_ROOT/node_modules/.bin/tsc" -p client/tsconfig.json --noEmit
    fi
fi
wait_bg

# Warnings only: app-owned files that must stay thin for kernel changes to
# reach this project (scripts/capabilities/kernel-wiring.mjs, kernel-owned).
if [ "$FAST" = false ] && [ -f scripts/capabilities/kernel-wiring.mjs ]; then
    node scripts/capabilities/kernel-wiring.mjs || true
fi

# Informational: calls of the deprecated keyed-topic live API, each with its
# replacement (the liveKeyedTopics flag in scripts/kernel-flags.json says until when).
if [ -f scripts/check-live-deprecations.mjs ]; then
    node scripts/check-live-deprecations.mjs || true
fi

# AGENTS.md follows repobot.deploy.json (scripts/agents-md.mjs): a capability
# added by hand or a platform change pulled in gets its card here. A project
# that took AGENTS.md over (no generated marker) is left alone.
if [ -f scripts/agents-md.mjs ]; then
    node scripts/agents-md.mjs --write >/dev/null
fi

CHANGED="$(git status --porcelain -- AGENTS.md firebase/functions/generated web/app/src/generated client/src/generated ios/App/View/Theme android/app/src/main/kotlin 2>/dev/null || true)"
if [ -n "$CHANGED" ]; then
    log "Generated files changed (codegen, AGENTS.md; exact paths below); commit them with your change, or the next check:all fails:"
    echo "$CHANGED"
fi
log "check passed in $(($(date +%s) - started)) s. Before you finish, run npm run check:all once."
