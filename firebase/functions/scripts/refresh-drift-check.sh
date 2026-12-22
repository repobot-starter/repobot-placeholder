#!/usr/bin/env bash
# The drift check as a project that takes this kernel by REFRESH only sees it.
#
# A kernel refresh delivers firebase/functions/migrations (and Services/,
# Resolvers/ ...) but not src/Data/, which rides `spaceboy kernel upgrade`,
# except the kernel surfaces inside it (src/Data/KernelTables: re-exports of
# kernel-owned tables, so a new kernel table arrives with its migration).
# So a refreshed project runs this kernel's migrations against its OLDER
# drizzle models, and its own drift check must still pass: a kernel
# migration that touches a table modelled in src/Data/ has to be
# drift-neutral for the older model (e.g. a widened CHECK keeps its name,
# which drizzle-kit compares; 20261216T120000__add_media_upload_profile.sql).
#
# This script stages a copy of firebase/functions whose src/Data/ is taken
# from the base kernel (KERNEL_REFRESH_BASE, default origin/main), those
# surfaces from this one, and runs drift-check.sh in it against a fresh
# database it creates beside DATABASE_URL's (the regular drift check already
# migrated and pushed DATABASE_URL's database, so it cannot be reused).
# Staged migrations: those a refresh delivers (migrations/.pristine-manifest.json
# entries not marked upgradeOnly) plus every migration already on the base. The base's src/Data/ (and the
# Services tables it re-exports, e.g. Data/Jobs/JobRun.ts) models the base's
# upgrade-only migrations (docs/kernels.md, "Upgrade-only migrations"), so
# leaving those out reports drift that is not real. An upgrade-only migration
# new in this change is still left out: it arrives with the src/Data/ model.
# Nothing to do when src/Data/ is unchanged against the base.
set -euo pipefail
cd "$(dirname "$0")/.."
functions_dir="$(pwd)"
repo_root="$(git rev-parse --show-toplevel)"

base="${KERNEL_REFRESH_BASE:-}"
if [ -z "$base" ]; then
    git -C "$repo_root" fetch --quiet --depth=1 origin main
    base="$(git -C "$repo_root" rev-parse FETCH_HEAD)"
fi

if git -C "$repo_root" diff --quiet "$base" -- firebase/functions/src/Data; then
    echo "refresh-drift-check: src/Data/ matches the base kernel ($base); nothing to check."
    exit 0
fi

# Inside the repo, so node resolves the hoisted root node_modules.
stage="$(mktemp -d "$repo_root/firebase/.refresh-drift.XXXXXX")"
scratch_db="refresh_drift_$$"
scratch_url=""
cleanup() {
    rm -rf "$stage"
    if [ -n "$scratch_url" ]; then
        (cd "$functions_dir" && ADMIN_URL="$DATABASE_URL" DROP_DB="$scratch_db" node --input-type=module -e '
            import pg from "pg"
            const c = new pg.Client({ connectionString: process.env.ADMIN_URL })
            await c.connect()
            await c.query(`DROP DATABASE IF EXISTS "${process.env.DROP_DB}" WITH (FORCE)`)
            await c.end()' || true)
    fi
}
trap cleanup EXIT
for entry in package.json tsconfig.json drizzle.config.ts migrations scripts src generated; do
    cp -R "$functions_dir/$entry" "$stage/"
done
ln -s "$functions_dir/node_modules" "$stage/node_modules"
rm -rf "$stage/src/Data"
on_base="$(git -C "$repo_root" ls-tree --name-only "$base" firebase/functions/migrations/ | sed 's|.*/||')"
(cd "$stage" && ON_BASE="$on_base" MANIFEST_LIB="$repo_root/scripts/lib/pristine-manifest.mjs" node --input-type=module -e '
    import fs from "node:fs"
    const { refreshDelivered } = await import(process.env.MANIFEST_LIB)
    const delivered = refreshDelivered(JSON.parse(fs.readFileSync("migrations/.pristine-manifest.json", "utf8")))
    const onBase = new Set(process.env.ON_BASE.split("\n"))
    for (const f of fs.readdirSync("migrations")) {
        if (f.endsWith(".sql") && !(f in delivered) && !onBase.has(f)) fs.rmSync("migrations/" + f)
    }')
git -C "$repo_root" archive "$base" firebase/functions/src/Data | tar -x -C "$stage" --strip-components=2
# Exactly what a refresh does deliver under src/Data/: its kernel surfaces
# (directories with a .pristine-manifest.json, e.g. src/Data/KernelTables),
# taken from this kernel.
while IFS= read -r manifest; do
    surface="$(dirname "$manifest")"
    rm -rf "${stage:?}/$surface"
    mkdir -p "$stage/$surface"
    cp -R "$functions_dir/$surface/." "$stage/$surface/"
done < <(cd "$functions_dir" && find src/Data -name .pristine-manifest.json)

echo "refresh-drift-check: this kernel's migrations against src/Data/ from $base:"
git -C "$repo_root" diff --stat "$base" -- firebase/functions/src/Data
scratch_url="$(ADMIN_URL="$DATABASE_URL" NEW_DB="$scratch_db" node --input-type=module -e '
    import pg from "pg"
    const c = new pg.Client({ connectionString: process.env.ADMIN_URL })
    await c.connect()
    await c.query(`CREATE DATABASE "${process.env.NEW_DB}"`)
    await c.end()
    const u = new URL(process.env.ADMIN_URL)
    u.pathname = "/" + process.env.NEW_DB
    console.log(u.toString())')"
(cd "$stage" && DATABASE_URL="$scratch_url" bash scripts/drift-check.sh)
