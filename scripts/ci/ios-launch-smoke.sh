#!/bin/bash
# Boots a throwaway simulator, installs a simulator .app, launches it and fails
# if it is not still running 15 s later (the starter app with an empty
# GRAPHQL_URL died here at launch). Deletes the simulator afterwards.
# Usage: ios-launch-smoke.sh <path/to/App.app>
set -euo pipefail

# True when the app's launchd job is listed on the simulator. The listing is
# captured first: `launchctl list | grep -q` under pipefail fails when grep
# exits at the first match and launchctl dies of SIGPIPE, which reported a
# running app as crashed (scripts/ios-launch-smoke.test.mjs).
app_running() {
    local listing
    listing=$(xcrun simctl spawn "$1" launchctl list)
    grep -qF "$2" <<<"$listing"
}

main() {
    local app=$1
    # The newest available iOS runtime and an iPhone it supports.
    read -r runtime devicetype < <(xcrun simctl list runtimes -j | python3 -c '
import json, sys
runtimes = [r for r in json.load(sys.stdin)["runtimes"] if r["isAvailable"] and r["platform"] == "iOS"]
r = runtimes[-1]
phones = [d["identifier"] for d in r.get("supportedDeviceTypes", []) if d.get("productFamily") == "iPhone"]
print(r["identifier"], phones[-1])')
    udid=$(xcrun simctl create starter-app-config-smoke "$devicetype" "$runtime")
    trap 'xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true; xcrun simctl delete "$udid" >/dev/null 2>&1 || true' EXIT
    xcrun simctl boot "$udid"
    xcrun simctl bootstatus "$udid" >/dev/null
    bundle_id=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$app/Info.plist")
    xcrun simctl install "$udid" "$app"
    xcrun simctl launch "$udid" "$bundle_id"
    sleep 15
    if ! app_running "$udid" "$bundle_id"; then
        echo "The app is not running 15 s after launch (crash at launch?)."
        xcrun simctl spawn "$udid" log show --last 1m --predicate "process == \"BaseApp\"" --style compact | tail -40 || true
        exit 1
    fi
    echo "Launched and still running ($bundle_id)."
}

# Sourced by the test for app_running; run directly in CI.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    main "$@"
fi
