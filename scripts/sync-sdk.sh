#!/usr/bin/env bash
# Copies @shieldtx/sdk from a Nightshade checkout into vendor/, so the app builds
# where only this repo is cloned. Run after changing the SDK, then `bun install`.
# Usage: scripts/sync-sdk.sh [path to nightshade] (default ../nightshade)
set -euo pipefail
cd "$(dirname "$0")/.."
sdk="${1:-../nightshade}/packages/shieldtx-sdk"
rm -rf vendor/shieldtx-sdk
mkdir -p vendor/shieldtx-sdk
cp -R "$sdk/src" "$sdk/package.json" "$sdk/README.md" vendor/shieldtx-sdk/
# Bundlers cache node_modules packages by version: stamp the commit so a synced
# copy is never served from the cache of an older one.
sha="$(git -C "$sdk" rev-parse --short HEAD)"
sed -i.bak -E "s/(\"version\": \"[0-9]+\.[0-9]+\.[0-9]+)[^\"]*\"/\1-$sha\"/" vendor/shieldtx-sdk/package.json
rm vendor/shieldtx-sdk/package.json.bak
echo "synced vendor/shieldtx-sdk from $sdk ($sha)"
