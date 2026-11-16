#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "$SCRIPT_DIR/scripts/manager.mjs" ]]; then REPO="$SCRIPT_DIR"
elif [[ -f "$SCRIPT_DIR/../scripts/manager.mjs" ]]; then REPO="$(cd "$SCRIPT_DIR/.." && pwd)"
else echo "找不到 scripts/manager.mjs" >&2; exit 1; fi
PRODUCT="$(sed -n 's/.*"productName": "\([^"]*\)".*/\1/p' "$REPO/brand.json")"
if [[ -n "${TANDEM_HOME:-}" ]]; then ROOT="$TANDEM_HOME"
elif [[ "$(uname -s)" == Darwin ]]; then ROOT="$HOME/Library/Application Support/$PRODUCT"
else ROOT="$HOME/.local/share/$(printf '%s' "$PRODUCT" | tr '[:upper:]' '[:lower:]')"
fi
VERSION="$(sed -n 's/.*"nodeVersion": "\([^"]*\)".*/\1/p' "$REPO/brand.json")"
PNPM="$(sed -n 's/.*"pnpmVersion": "\([^"]*\)".*/\1/p' "$REPO/brand.json")"
ARCH="$(uname -m)"
case "$(uname -s):$ARCH" in
  Linux:x86_64) NODE_ARCH=x64; PLATFORM=linux; NODE_EXT=tar.xz ;;
  Linux:aarch64|Linux:arm64) NODE_ARCH=arm64; PLATFORM=linux; NODE_EXT=tar.xz ;;
  Darwin:x86_64) NODE_ARCH=x64; PLATFORM=darwin; NODE_EXT=tar.gz ;;
  Darwin:arm64) NODE_ARCH=arm64; PLATFORM=darwin; NODE_EXT=tar.gz ;;
  *) echo "不支持的平台: $(uname -s) $ARCH" >&2; exit 1 ;;
esac
RUNTIME="$ROOT/runtime"
NODE="$RUNTIME/bin/node"
if [[ ! -x "$NODE" ]]; then
  NAME="node-v$VERSION-$PLATFORM-$NODE_ARCH.$NODE_EXT"
  BASE="https://nodejs.org/dist/v$VERSION"
  mkdir -p "$ROOT/downloads" "$RUNTIME"
  curl --fail --location --proto '=https' --proto-redir '=https' --retry 3 "$BASE/$NAME" -o "$ROOT/downloads/$NAME"
  curl --fail --location --proto '=https' --proto-redir '=https' --retry 3 "$BASE/SHASUMS256.txt" -o "$ROOT/downloads/SHASUMS256.txt"
  EXPECTED="$(awk -v n="$NAME" '$2==n || $2=="*" n {print $1}' "$ROOT/downloads/SHASUMS256.txt")"
  if command -v sha256sum >/dev/null 2>&1; then ACTUAL="$(sha256sum "$ROOT/downloads/$NAME" | awk '{print $1}')"
  else ACTUAL="$(shasum -a 256 "$ROOT/downloads/$NAME" | awk '{print $1}')"; fi
  [[ -n "$EXPECTED" && "$EXPECTED" == "$ACTUAL" ]] || { echo "Node SHA256 校验失败" >&2; exit 1; }
  STAGE="$(mktemp -d "$ROOT/.staging-node-XXXXXXXX")"
  tar -xf "$ROOT/downloads/$NAME" -C "$STAGE"
  cp -a "$STAGE/node-v$VERSION-$PLATFORM-$NODE_ARCH/." "$RUNTIME/"
  [[ "$STAGE" == "$ROOT"/.staging-node-* ]] || exit 1
  rm -rf "$STAGE"
fi
export PATH="$RUNTIME/bin:$PATH"
if [[ ! -x "$RUNTIME/bin/pnpm" ]]; then
  "$NODE" "$RUNTIME/lib/node_modules/npm/bin/npm-cli.js" install --global "pnpm@$PNPM" --prefix "$RUNTIME"
fi
export TANDEM_HOME="$ROOT"
exec "$NODE" "$REPO/scripts/manager.mjs" install "$@"
