#!/bin/bash
# Installs a debug APK on the running emulator, launches it and fails if the
# app is not still running 15 s later or logged a crash (the starter app with
# an empty GRAPHQL_URL died here at launch). Usage: android-launch-smoke.sh <apk>
set -euo pipefail

# Reads logcat text on stdin and prints our app's crash (the FATAL EXCEPTION
# block whose "Process:" line names <package>); exit 0 when there is one. A
# crash of any other app on the emulator (Gmail crashed in #126) is not ours.
own_crash() {
    awk -v pkg="$1" '
        /FATAL EXCEPTION/ { block = $0; n = 20; ours = 0; next }
        n > 0 {
            block = block "\n" $0
            if (index($0, "Process: " pkg ",")) ours = 1
            if (--n == 0 && ours) { print block; found = 1 }
        }
        END { if (n > 0 && ours) { print block; found = 1 } exit !found }
    '
}

main() {
    local apk=$1
    local pkg=com.baseapp.android.dev
    adb install -r "$apk"
    local activity
    activity=$(adb shell cmd package resolve-activity --brief "$pkg" | tail -1 | tr -d '\r')
    adb logcat -c
    adb shell am start -W -n "$activity"
    sleep 15
    if adb logcat -d | own_crash "$pkg"; then
        echo "The app crashed at launch."
        exit 1
    fi
    local pid
    pid=$(adb shell pidof "$pkg" | tr -d '\r' || true)
    test -n "$pid" || { echo "The app is not running 15 s after launch."; exit 1; }
    echo "Launched and still running (pid $pid)."
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    main "$@"
fi
