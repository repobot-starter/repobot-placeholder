#!/bin/sh
# "Check App Config" build phase (first in the AppIOS target): refuses to
# build an app whose GRAPHQL_URL is empty, because ConfigLoader would stop it
# at launch. Spaceboy's build pipeline stamps Config.<flavor>.plist
# (scripts/lib/stamp-ios-config.py); a plain local Development (Debug) build
# reads the git-ignored Config.local.plist that `spaceboy push` and
# `spaceboy app config` write (scripts/app-config.mjs).
#
# Inputs are Xcode build settings: FLAVOR, SRCROOT, SWIFT_ACTIVE_COMPILATION_CONDITIONS.
set -eu

case "${FLAVOR:-}" in
    "" | sandbox) exit 0 ;; # sandbox talks to the local emulators (committed localhost URL)
esac

repo_root="${SRCROOT}/.."
# Client-only projects (blank, pong) have no backend: the app boots on a placeholder.
if grep -Eq '"clientOnly"[[:space:]]*:[[:space:]]*true' "${repo_root}/repobot.deploy.json" 2>/dev/null; then
    exit 0
fi

plist_value() {
    [ -f "$1" ] || return 0
    /usr/libexec/PlistBuddy -c "Print :$2" "$1" 2>/dev/null || true
}

config_dir="${SRCROOT}/App/Config"
value="$(plist_value "${config_dir}/Config.${FLAVOR}.plist" GRAPHQL_URL)"
local_override=no
if [ "$FLAVOR" = dev ]; then
    case " ${SWIFT_ACTIVE_COMPILATION_CONDITIONS:-} " in
        *" DEBUG "*)
            local_override=yes
            override="$(plist_value "${config_dir}/Config.local.plist" GRAPHQL_URL)"
            [ -n "$override" ] && value="$override"
            ;;
    esac
fi

if [ -n "$value" ]; then
    echo "[ios:app-config] GRAPHQL_URL=${value}"
    exit 0
fi

if [ "$local_override" = yes ]; then
    echo "error: [ios:app-config] GRAPHQL_URL is empty, so this build would crash at launch. Point the app at your development backend, then build again: run \`spaceboy app config\` (or \`npm run app:config\`) in the project folder. \`spaceboy push\` does it after every development deploy; nothing deployed yet? Run \`spaceboy push\` first. It writes ios/App/Config/Config.local.plist (git-ignored)."
else
    echo "error: [ios:app-config] GRAPHQL_URL is empty in Config.${FLAVOR}.plist, so this build would crash at launch. Only Spaceboy's build pipeline stamps it for this configuration (spaceboy build ios). For a local build use the Development scheme's Debug configuration after \`spaceboy app config\`."
fi
exit 1
