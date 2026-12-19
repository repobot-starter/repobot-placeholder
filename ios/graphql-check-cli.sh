#!/usr/bin/env bash
# Ensures ./apollo-ios-cli (Apollo iOS codegen, 11 MB) is present. It is not
# committed: the first run downloads the release that matches the Swift
# package pin (ApolloGraphql/AppGraphqlApi/Package.swift) and checks its
# SHA-256. Git ignores the binary.

set -euo pipefail

APOLLO_VERSION="1.25.5"
APOLLO_SHA256="0f15d9c696298d2d89b4d402366244f818b0f7af716f1d7e2204c6ccc77f66a7"

if [ -x "./apollo-ios-cli" ] && [ "$(./apollo-ios-cli --version 2>/dev/null)" = "$APOLLO_VERSION" ]; then
  exit 0
fi

echo "Downloading apollo-ios-cli $APOLLO_VERSION..."
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/cli.tar.gz" \
  "https://github.com/apollographql/apollo-ios/releases/download/$APOLLO_VERSION/apollo-ios-cli.tar.gz"
tar -xzf "$tmp/cli.tar.gz" -C "$tmp"
actual="$(shasum -a 256 "$tmp/apollo-ios-cli" | cut -d' ' -f1)"
if [ "$actual" != "$APOLLO_SHA256" ]; then
  echo "apollo-ios-cli checksum mismatch (got $actual). Install it by hand:"
  echo "  swift package --package-path ./ApolloGraphql/AppGraphqlApi --allow-writing-to-package-directory apollo-cli-install"
  exit 1
fi
mv "$tmp/apollo-ios-cli" ./apollo-ios-cli
chmod +x ./apollo-ios-cli
