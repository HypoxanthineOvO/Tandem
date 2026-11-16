#!/usr/bin/env bash
# Obtain only the sibling Core needed to develop this monorepo.
set -euo pipefail
ORG="${TANDEM_ORG:-HypoxanthineOvO}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target="$HERE/../Tandem-Core"
if [[ -e "$target" ]]; then
  echo "[跳过] Tandem-Core 已存在，保留原目录"
else
  git clone "https://github.com/$ORG/Tandem-Core.git" "$target"
fi
echo "先在 Tandem-Core 安装和构建，再在 Tandem 执行 pnpm install/build/typecheck/test。"
