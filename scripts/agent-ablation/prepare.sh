#!/bin/bash
# prepare.sh <repo> <commit> <dest>: single-commit export of <commit> with cloned node_modules, no history.
set -euo pipefail
REPO=$1; SHA=$2; DEST=$3
rm -rf "$DEST"; mkdir -p "$DEST"
git -C "$REPO" archive "$SHA" | tar -x -C "$DEST"
rm -rf "$DEST/scripts/agent-ablation"
for nm in node_modules apps/docs/node_modules apps/example/node_modules apps/viewer/node_modules; do
  [ -d "$REPO/$nm" ] && [ -d "$DEST/$(dirname $nm)" ] && cp -cR "$REPO/$nm" "$DEST/$nm"
done
cd "$DEST"
git init -q -b develop
git -c user.name=dev -c user.email=dev@example.invalid add -A >/dev/null
git -c user.name=dev -c user.email=dev@example.invalid commit -qm "base" --no-verify
git rev-parse HEAD > /dev/null
