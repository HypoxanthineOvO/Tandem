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
export TANDEM_HOME="$ROOT"
export PATH="$ROOT/runtime/bin:$PATH"
exec "$ROOT/runtime/bin/node" "$REPO/scripts/manager.mjs" start "$@"
