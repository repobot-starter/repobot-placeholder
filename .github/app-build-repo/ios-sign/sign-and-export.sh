#!/bin/bash
# Re-signs the checked, unsigned archive with the Apple connection's
# distribution identity and exports the App Store .ipa. Run by the platform
# build repository's ios-build.yml (job "sign"), after check_archive.py.
#
# Spaceboy's code only, on a runner the project's code never touched:
# - the identity goes into a keychain made for this script (its key
#   imported non-extractable) and the keychain is deleted when it ends,
#   pass or fail; the .p12 file is deleted straight after the import;
# - the App Store profile is the one the platform made for this build's
#   bundle id and the identity's certificate; it must name this team and
#   bundle id;
# - xcodebuild -exportArchive gets an ExportOptions.plist written here:
#   manual signing, that certificate (by SHA-1) and that profile. Never
#   -allowProvisioningUpdates and never an App Store Connect key, so
#   nothing on the person's Apple team is created or changed;
# - the exported app must be signed by this team's Apple Distribution
#   identity.
#
# Usage: sign-and-export.sh <checked App.xcarchive> <export folder>
# Env: APP_BUNDLE_ID APPLE_TEAM_ID APPLE_DIST_P12_BASE64
#      APPLE_DIST_P12_PASSWORD APPLE_PROFILE_BASE64
set -euo pipefail

archive="${1:?archive path}"
export_dir="${2:?export folder}"
: "${APP_BUNDLE_ID:?}" "${APPLE_TEAM_ID:?}" "${APPLE_PROFILE_BASE64:?}"
if [ -z "${APPLE_DIST_P12_BASE64:-}" ] || [ -z "${APPLE_DIST_P12_PASSWORD:-}" ]; then
    echo "Spaceboy did not pass this build its signing identity, so it stopped before signing (nothing on your Apple team was touched). Start the build again." >&2
    exit 1
fi

work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/spaceboy-sign.XXXXXX")"
keychain="$work/spaceboy-signing.keychain-db"
keychain_password="$(openssl rand -hex 32)"
profiles_dirs=("$HOME/Library/MobileDevice/Provisioning Profiles" "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles")
installed_profiles=()
original_keychains=()
while IFS= read -r line; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%\"}"
    line="${line#\"}"
    [ -n "$line" ] && original_keychains+=("$line")
done < <(security list-keychains -d user)

cleanup() {
    if [ "${#original_keychains[@]}" -gt 0 ]; then
        security list-keychains -d user -s "${original_keychains[@]}" >/dev/null 2>&1 || true
    fi
    security delete-keychain "$keychain" >/dev/null 2>&1 || true
    for profile in "${installed_profiles[@]+"${installed_profiles[@]}"}"; do
        rm -f "$profile"
    done
    rm -rf "$work"
}
trap cleanup EXIT

# The App Store profile: this team, this bundle id, App Store (no devices).
printf '%s' "$APPLE_PROFILE_BASE64" | base64 --decode >"$work/profile.mobileprovision"
security cms -D -i "$work/profile.mobileprovision" >"$work/profile.plist"
profile_uuid="$(/usr/libexec/PlistBuddy -c 'Print :UUID' "$work/profile.plist")"
profile_team="$(/usr/libexec/PlistBuddy -c 'Print :TeamIdentifier:0' "$work/profile.plist")"
profile_app_id="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:application-identifier' "$work/profile.plist")"
if [ "$profile_team" != "$APPLE_TEAM_ID" ] || [ "$profile_app_id" != "$APPLE_TEAM_ID.$APP_BUNDLE_ID" ]; then
    echo "The provisioning profile is not this build's (team $profile_team, app $profile_app_id)." >&2
    exit 1
fi
if /usr/libexec/PlistBuddy -c 'Print :ProvisionedDevices' "$work/profile.plist" >/dev/null 2>&1; then
    echo "The provisioning profile lists devices, so it is not an App Store profile." >&2
    exit 1
fi
for dir in "${profiles_dirs[@]}"; do
    mkdir -p "$dir"
    cp "$work/profile.mobileprovision" "$dir/$profile_uuid.mobileprovision"
    installed_profiles+=("$dir/$profile_uuid.mobileprovision")
done

# The identity, in a keychain of its own; the key cannot be exported again.
security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 1800 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
(
    umask 077
    printf '%s' "$APPLE_DIST_P12_BASE64" | base64 --decode >"$work/identity.p12"
)
security import "$work/identity.p12" -k "$keychain" -f pkcs12 -P "$APPLE_DIST_P12_PASSWORD" -x -T /usr/bin/codesign >/dev/null
rm -f "$work/identity.p12"
unset APPLE_DIST_P12_BASE64 APPLE_DIST_P12_PASSWORD
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" "${original_keychains[@]+"${original_keychains[@]}"}"

identities="$(security find-identity -v -p codesigning "$keychain" | awk '/[0-9A-F]{40}/ { print $2 }')"
if [ "$(printf '%s\n' "$identities" | grep -c .)" -ne 1 ]; then
    echo "The signing identity did not import as exactly one code signing identity." >&2
    exit 1
fi
identity_sha1="$identities"

cat >"$work/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>method</key>
    <string>app-store-connect</string>
    <key>destination</key>
    <string>export</string>
    <key>signingStyle</key>
    <string>manual</string>
    <key>teamID</key>
    <string>${APPLE_TEAM_ID}</string>
    <key>signingCertificate</key>
    <string>${identity_sha1}</string>
    <key>provisioningProfiles</key>
    <dict>
        <key>${APP_BUNDLE_ID}</key>
        <string>${profile_uuid}</string>
    </dict>
    <key>manageAppVersionAndBuildNumber</key>
    <false/>
    <key>uploadSymbols</key>
    <true/>
</dict>
</plist>
PLIST
plutil -lint "$work/ExportOptions.plist" >/dev/null

rm -rf "$export_dir"
xcodebuild -exportArchive \
    -archivePath "$archive" \
    -exportPath "$export_dir" \
    -exportOptionsPlist "$work/ExportOptions.plist"

# The result must be this team's distribution signature on this app.
shopt -s nullglob
ipas=("$export_dir"/*.ipa)
if [ "${#ipas[@]}" -ne 1 ]; then
    echo "The export did not produce exactly one .ipa." >&2
    exit 1
fi
mkdir "$work/verify"
ditto -x -k "${ipas[0]}" "$work/verify"
apps=("$work/verify/Payload"/*.app)
if [ "${#apps[@]}" -ne 1 ]; then
    echo "The .ipa does not hold exactly one app." >&2
    exit 1
fi
codesign --verify --deep --strict "${apps[0]}"
details="$(codesign -d -vv "${apps[0]}" 2>&1)"
if ! grep -q "^TeamIdentifier=$APPLE_TEAM_ID\$" <<<"$details" || ! grep -q "^Authority=Apple Distribution" <<<"$details"; then
    echo "The exported app is not signed by this team's Apple Distribution identity." >&2
    exit 1
fi
echo "Signed and exported $(basename "${ipas[0]}") for $APP_BUNDLE_ID (team $APPLE_TEAM_ID)."
