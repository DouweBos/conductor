#!/usr/bin/env bash
# Build the host-side fold helper into
# packages/cli/drivers/ios-fold/conductor-fold (ad-hoc signed).
#
# Requires macOS + Xcode. CoreSimulator and libxpc's simulator bridge are
# resolved at runtime, so the build only needs the public SDK.
set -euo pipefail

PKG_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$PKG_ROOT/Sources/ConductorFold"
OUT_DIR="${1:-$PKG_ROOT/../cli/drivers/ios-fold}"
mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR/conductor-fold.dylib"

echo "==> Compiling conductor-fold"
clang -O2 -fobjc-arc -mmacosx-version-min=13.0 \
  -o "$OUT_DIR/conductor-fold" "$SRC/main.m" -framework Foundation

echo "==> Ad-hoc signing"
codesign --force --sign - "$OUT_DIR/conductor-fold"

echo "==> Built $OUT_DIR/conductor-fold"
