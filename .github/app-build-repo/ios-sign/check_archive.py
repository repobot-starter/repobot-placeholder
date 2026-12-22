"""Checks and unpacks the project's unsigned .xcarchive for the sign job.

Run by the platform build repository's ios-build.yml (job "sign") with
`python3 -I`, before the signing identity is touched. The archive was made
by the project's own code on another runner, so it is untrusted input:

- The tar may hold only regular files and folders under one top-level
  `App.xcarchive/`: no links, devices, absolute paths or `..`, and it is
  bounded in size and entry count. Nothing in it is ever executed.
- It must be this build's app: exactly one .app, whose bundle id is the one
  the platform derived for this build (APP_BUNDLE_ID), with no app
  extensions, App Clips, watch apps or nested apps (each would be signed
  as the team under a bundle id the build record does not name).
- Its entitlements (read from the ad-hoc signature with `codesign -d`,
  which parses and never runs the binary) are limited to what Spaceboy
  apps use; any team or application identifier in them is this build's.

Usage: check_archive.py <unsigned-archive.tar> <destination folder>
Exit 0: unpacked at <destination>/App.xcarchive. Otherwise a message and 1.
"""

from __future__ import annotations

import os
import plistlib
import subprocess
import sys
import tarfile
from pathlib import Path, PurePosixPath

TOP = "App.xcarchive"
MAX_ENTRIES = 50_000
MAX_TOTAL_BYTES = 4 * 1024**3
# What a Spaceboy app may ask for. application-identifier, the team id and
# keychain groups are checked against this build's team and bundle id.
ALLOWED_ENTITLEMENTS = {
    "aps-environment",
    "com.apple.developer.applesignin",
    "get-task-allow",
    "application-identifier",
    "com.apple.developer.team-identifier",
    "keychain-access-groups",
}
# Compared without regard to case: the runner's file system (APFS) and the
# signing tools treat "plugins" as "PlugIns" and "X.APPEX" as an extension.
FORBIDDEN_BUNDLE_SUFFIXES = (".appex", ".app")
FORBIDDEN_FOLDERS = {"plugins", "extensions", "watch", "appclips", "systemextensions"}


class Refused(Exception):
    pass


def check_members(archive: tarfile.TarFile) -> list[tarfile.TarInfo]:
    members = []
    total = 0
    for member in archive:
        if len(members) >= MAX_ENTRIES:
            raise Refused(f"the archive has more than {MAX_ENTRIES} entries")
        name = member.name
        path = PurePosixPath(name)
        if path.is_absolute() or ".." in path.parts or "\\" in name or "\x00" in name:
            raise Refused(f"unsafe path in the archive: {name!r}")
        if not path.parts or path.parts[0] != TOP:
            raise Refused(f"entry outside {TOP}/: {name!r}")
        if not (member.isfile() or member.isdir()):
            raise Refused(f"the archive may hold only files and folders; {name!r} is not one")
        total += max(member.size, 0)
        if total > MAX_TOTAL_BYTES:
            raise Refused("the archive is larger than any app Spaceboy signs")
        members.append(member)
    return members


def unpack(tar_path: Path, destination: Path) -> Path:
    destination.mkdir(parents=True, exist_ok=False)
    with tarfile.open(tar_path, mode="r:") as archive:
        members = check_members(archive)
        for member in members:
            target = destination / member.name
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            source = archive.extractfile(member)
            if source is None:
                raise Refused(f"unreadable entry: {member.name!r}")
            with source, open(target, "xb") as out:
                while chunk := source.read(1024 * 1024):
                    out.write(chunk)
            # Keep the executable bit (the app's binary needs it to be
            # signed); never setuid, setgid or sticky bits.
            os.chmod(target, 0o755 if member.mode & 0o111 else 0o644)
    root = destination / TOP
    if not root.is_dir():
        raise Refused(f"no {TOP} in the archive")
    return root


def read_plist(path: Path) -> dict:
    try:
        with open(path, "rb") as handle:
            value = plistlib.load(handle)
    except Exception as error:  # noqa: BLE001 - any parse failure is a refusal
        raise Refused(f"{path.name} is not a readable property list ({error.__class__.__name__})") from None
    if not isinstance(value, dict):
        raise Refused(f"{path.name} is not a dictionary")
    return value


def check_app(root: Path, bundle_id: str, team_id: str) -> Path:
    info = read_plist(root / "Info.plist")
    properties = info.get("ApplicationProperties")
    if not isinstance(properties, dict):
        raise Refused("the archive is not an app archive (no ApplicationProperties)")
    if properties.get("CFBundleIdentifier") != bundle_id:
        raise Refused(f"the archive's app is {properties.get('CFBundleIdentifier')!r}, not this build's {bundle_id!r}")
    archived_team = properties.get("Team")
    if archived_team not in (None, "", team_id):
        raise Refused(f"the archive names team {archived_team!r}, not {team_id!r}")

    applications = root / "Products" / "Applications"
    apps = [entry for entry in applications.iterdir()] if applications.is_dir() else []
    if len(apps) != 1 or not apps[0].is_dir() or apps[0].suffix.lower() != ".app":
        raise Refused("the archive must hold exactly one app under Products/Applications")
    app = apps[0]
    if properties.get("ApplicationPath") not in (None, f"Applications/{app.name}"):
        raise Refused("the archive's ApplicationPath does not name its app")
    if read_plist(app / "Info.plist").get("CFBundleIdentifier") != bundle_id:
        raise Refused(f"the app's Info.plist bundle id is not this build's {bundle_id!r}")

    for current, folders, _files in os.walk(app):
        for folder in folders:
            if folder.lower() in FORBIDDEN_FOLDERS or folder.lower().endswith(FORBIDDEN_BUNDLE_SUFFIXES):
                relative = Path(current, folder).relative_to(app)
                raise Refused(
                    f"the app contains {relative}: extensions, App Clips, watch apps and nested apps are not signed by Spaceboy builds"
                )
    return app


def check_entitlements(app: Path, bundle_id: str, team_id: str) -> None:
    # Parses the code signature; the binary is never run.
    result = subprocess.run(
        ["/usr/bin/codesign", "-d", "--entitlements", "-", "--xml", str(app)],
        capture_output=True,
        timeout=60,
        check=False,
    )
    if result.returncode != 0:
        raise Refused("the app is not ad-hoc signed, so its entitlements cannot be read (archive with CODE_SIGN_IDENTITY=- and AD_HOC_CODE_SIGNING_ALLOWED=YES)")
    if not result.stdout.strip():
        return
    try:
        entitlements = plistlib.loads(result.stdout)
    except Exception:  # noqa: BLE001
        raise Refused("the app's entitlements are not a readable property list") from None
    if not isinstance(entitlements, dict):
        raise Refused("the app's entitlements are not a dictionary")
    unknown = sorted(set(entitlements) - ALLOWED_ENTITLEMENTS)
    if unknown:
        raise Refused(f"the app asks for entitlements Spaceboy builds do not sign: {', '.join(unknown)}")
    if entitlements.get("application-identifier", f"{team_id}.{bundle_id}") != f"{team_id}.{bundle_id}":
        raise Refused("the app's application-identifier is not this build's")
    if entitlements.get("com.apple.developer.team-identifier", team_id) != team_id:
        raise Refused("the app's team identifier is not this build's team")
    groups = entitlements.get("keychain-access-groups", [])
    if not isinstance(groups, list) or any(not isinstance(group, str) or not group.startswith(f"{team_id}.") for group in groups):
        raise Refused("the app's keychain groups are not this team's")


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print("usage: check_archive.py <unsigned-archive.tar> <destination>", file=sys.stderr)
        return 2
    bundle_id = os.environ.get("APP_BUNDLE_ID", "")
    team_id = os.environ.get("APPLE_TEAM_ID", "")
    if not bundle_id or not team_id:
        print("APP_BUNDLE_ID and APPLE_TEAM_ID must be set by the platform.", file=sys.stderr)
        return 1
    try:
        root = unpack(Path(argv[1]), Path(argv[2]))
        app = check_app(root, bundle_id, team_id)
        if sys.platform == "darwin":
            check_entitlements(app, bundle_id, team_id)
    except Refused as refusal:
        print(f"Spaceboy did not sign this archive: {refusal}.", file=sys.stderr)
        return 1
    except (tarfile.TarError, OSError) as error:
        print(f"Spaceboy did not sign this archive: it could not be unpacked ({error.__class__.__name__}).", file=sys.stderr)
        return 1
    print(f"Archive checked: {app.name} ({bundle_id}) for team {team_id}.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
