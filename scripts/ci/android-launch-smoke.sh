#!/bin/bash
# Installs a debug APK on the running emulator, launches it and fails if the
# app is not still running 15 s later or logged a crash (the starter app with
# an empty GRAPHQL_URL died here at launch). Usage: android-launch-smoke.sh <apk>
set -euo pipefail
apk=$1
pkg=com.baseapp.android.dev
adb install -r "$apk"
activity=$(adb shell cmd package resolve-activity --brief "$pkg" | tail -1 | tr -d '\r')
adb logcat -c
adb shell am start -W -n "$activity"
sleep 15
if adb logcat -d | grep -A20 "FATAL EXCEPTION"; then
    echo "The app crashed at launch."
    exit 1
fi
pid=$(adb shell pidof "$pkg" | tr -d '\r' || true)
test -n "$pid" || { echo "The app is not running 15 s after launch."; exit 1; }
echo "Launched and still running (pid $pid)."
