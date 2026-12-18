#!/usr/bin/env bash
# Copies the built installers into site/public/download and deploys to Cloudflare Pages.
set -euo pipefail
cd "$(dirname "$0")/.."
WIN="dist-windows/Porchlight_0.1.0_x64-setup.exe"
MAC="dist-windows/mac/Porchlight_0.1.0_universal.dmg"
for f in "$WIN" "$MAC"; do
  [ -f "$f" ] || { echo "ERROR: missing installer: $f (build it first)" >&2; exit 1; }
done
mkdir -p site/public/download
cp "$WIN" site/public/download/Porchlight-windows-setup.exe
cp "$MAC" site/public/download/Porchlight-mac.dmg
# run from repo root (server/wrangler.jsonc is a Worker config and confuses Pages); use server's wrangler
server/node_modules/.bin/wrangler pages deploy site/public --project-name "${PAGES_PROJECT:-porchlight}" --branch main --commit-dirty=true
