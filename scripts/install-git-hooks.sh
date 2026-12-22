#!/usr/bin/env bash
# Install the repo git hooks (runs automatically via npm prepare).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d .git ] || exit 0
mkdir -p .git/hooks
cat > .git/hooks/pre-commit <<'HOOK'
#!/usr/bin/env bash
# 1. Format staged files with the project's installed prettier. Never
#    downloads anything and never blocks a commit for want of tooling: a
#    checkout without the starter's dependencies installed (a client-only
#    static site, a fresh clone) commits unformatted with a one-line note.
#    Files listed in .prettierignore (golden fixtures, generated docs) are
#    left alone.
# 2. In the kernel checkout, when a staged file sits under a manifest-tracked
#    surface (a directory with a .pristine-manifest.json, or web/app/tests),
#    regenerate the manifests with the repo's --write scripts and stage them,
#    so the "Platform publish gates" never see a stale manifest.
set -euo pipefail

staged=$(git diff --cached --name-only --diff-filter=ACM | grep -E '\.(ts|tsx|js|mjs|json|md|gql|css)$' || true)
if [ -n "$staged" ]; then
    prettier=""
    for candidate in node_modules/.bin/prettier web/app/node_modules/.bin/prettier; do
        if [ -x "$candidate" ]; then
            prettier="$candidate"
            break
        fi
    done
    if [ -z "$prettier" ]; then
        echo "pre-commit: prettier is not installed here (npm install adds it); committing without formatting."
    else
        echo "$staged" | xargs "$prettier" --ignore-unknown --write
        echo "$staged" | xargs git add
    fi
fi

# Manifest regeneration: kernel checkouts only (a composed repo carries the
# .repobot-template-ref stamp, and --write there would bless local edits).
if [ -f scripts/verify-ds-pristine.mjs ] && [ ! -f .repobot-template-ref ] && command -v node >/dev/null 2>&1; then
    tracked=0
    while IFS= read -r file; do
        dir=$(dirname "$file")
        while :; do
            if [ "$dir" = "web/app/tests" ] || [ -f "$dir/.pristine-manifest.json" ]; then
                case "$file" in */.pristine-manifest.json | web/app/tests/.pinned-tests.json) ;; *) tracked=1 ;; esac
                break
            fi
            [ "$dir" = "." ] && break
            dir=$(dirname "$dir")
        done
        [ "$tracked" = 1 ] && break
    done < <(git diff --cached --name-only --diff-filter=ACDMR)
    if [ "$tracked" = 1 ]; then
        node scripts/verify-ds-pristine.mjs --write >/dev/null
        [ -f scripts/verify-pinned-tests.mjs ] && node scripts/verify-pinned-tests.mjs --write >/dev/null
        git ls-files -m -o --exclude-standard -- '*.pristine-manifest.json' web/app/tests/.pinned-tests.json |
            xargs git add --
        echo "pre-commit: regenerated pristine and pinned-test manifests."
    fi
fi
HOOK
chmod +x .git/hooks/pre-commit
