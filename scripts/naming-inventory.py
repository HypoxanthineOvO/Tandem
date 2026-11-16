#!/usr/bin/env python3
"""Regenerate an exhaustive file/line naming reference for both source checkouts."""
from pathlib import Path
import os
import re

ROOT = Path(__file__).resolve().parent.parent
CATEGORIES = {
    'Product / 产品名': re.compile(r'\bTandem\b'),
    'Mode / 模式名': re.compile(r'Tandem (?:mode|模式)'),
    'Work / Direct': re.compile(r'Work mode|Direct mode|工作模式|直接模式|WORK_MODE_LABEL|DIRECT_MODE_LABEL|session-mode/selected'),
    'npm scope / 包名': re.compile(r'@tandem-dsh/'),
    'Repositories / 仓库': re.compile(r'HypoxanthineOvO/Tandem(?:-Core)?|\.\./Tandem-Core|oss/Tandem'),
    'Install root / 安装目录': re.compile(r'\.local/share/tandem|Application Support[/\\]+Tandem|LOCALAPPDATA.*Tandem|TANDEM_HOME|defaultHome\('),
    'Environment / 环境变量': re.compile(r'\bTANDEM_[A-Z_]+\b'),
    'Artifact / 产物名': re.compile(r'tandem-(?:dsh-|core-|launch-|x-cut-)'),
}
EXCLUDE = {'.git', 'node_modules', 'lib', 'dist', 'artifacts', '.release-stage', '__pycache__', '.pytest_cache', '.cache', '.dsh-build', '.dsh-report'}
references = {key: [] for key in CATEGORIES}
env = set()
for repo in [ROOT, ROOT.parent / 'Tandem-Core']:
    for directory, dirs, names in os.walk(repo):
        dirs[:] = sorted(d for d in dirs if d not in EXCLUDE)
        for name in sorted(names):
            p = Path(directory) / name
            if p.is_symlink() or name in {'NAMING.md', 'DELIVERY.md', 'MIGRATION-RENAMES.json'} or p.suffix in {'.png', '.mp4', '.jpg', '.webp', '.tsbuildinfo'}:
                continue
            try:
                lines = p.read_text(encoding='utf-8').splitlines()
            except (UnicodeError, OSError):
                continue
            relative = os.path.relpath(p, ROOT / 'docs').replace(os.sep, '/')
            display = os.path.relpath(p, ROOT).replace(os.sep, '/')
            for category, pattern in CATEGORIES.items():
                hits = [i for i, text in enumerate(lines, 1) if pattern.search(text)]
                if hits:
                    refs = ', '.join(str(i) for i in hits)
                    references[category].append(f'| [{display}](<{relative}#L{hits[0]}>) | {refs} |')
            env.update(re.findall(r'\bTANDEM_[A-Z_]+\b', '\n'.join(lines)))
header = '''# Naming reference / 名字出现位置清单

This reference covers maintained text in Tandem and the adjacent Tandem-Core, including docs, tests, package manifests, workspace configuration and lockfiles. Each row lists every matching line in that file. Generated lib/dist, dependency trees, Git objects, archives, binary images/video, this generated inventory, delivery evidence and migration statistics are excluded. Rebuild outputs after renaming; binaries are not editable naming definitions. Regenerate with `python3 scripts/naming-inventory.py` after source changes.

## Definitions / 定义处

| Name | Definition and change owner |
|---|---|
| Product: **Tandem** / **Tandem Core** | `brand.json#productName` controls installer labels and default folders; `packages/agent-teams/src/branding.ts#PRODUCT_NAME` controls AgentTeams labels. Static package descriptions, patches, README titles and Core metadata also require updating. |
| Preset: **Tandem mode / Tandem 模式** | `packages/agent-teams/src/branding.ts#MODE_NAME`; static preset names are in `packages/agent-teams/cordis.patch.yml`. This is the product preset, not a third Work/Direct state. |
| **Work mode / 工作模式**, **Direct mode / 直接模式** | AgentTeams branding constants and prompt resources; Core `packages/api/session-controller/src/mode.ts`, client `ui-session-mode` and their locale/test references own the actual selection and notices. Keep protocol values `work` / `direct` and durable events unchanged. |
| npm: **@tandem-dsh/** | Each `packages/*/package.json#name`, internal logic/contracts imports, bundle module IDs/patch rows, tests and lockfile; Core root is `@tandem-dsh/core`. Internal upstream `@deepseek-ai/*` names remain unchanged. |
| Repositories: **HypoxanthineOvO/Tandem**, **HypoxanthineOvO/Tandem-Core** | Component `repository.url`, manifest Release URLs, docs, dev setup and CI checkout; Core attribution remains upstream DeepSeek Harness. Git remotes are not edited by naming updates. |
| Install folders | Linux `~/.local/share/tandem`, macOS `~/Library/Application Support/Tandem`, Windows `%LOCALAPPDATA%\\Tandem`; manager `defaultHome()` and platform entrypoints derive these from brand.json. Core-only docs use `tandem-core`. `TANDEM_HOME` overrides the distribution root; `DSH_HOME` remains Core's protocol/environment key and points to `<root>/home`. |
| Environment | `TANDEM_HOME`, `TANDEM_PORT`, `TANDEM_PORT_MAX`, `TANDEM_NO_BROWSER`, `TANDEM_START_TIMEOUT`, `TANDEM_ARTIFACTS` are manager/launcher inputs; `TANDEM_ORG` is dev-setup, `TANDEM_ARTIFACT_DIR` is Core packaging, and `TANDEM_CI_ARTIFACTS` is a CI fixture. No old-brand compatibility aliases are retained in this pre-release snapshot. |
| Artifacts | `scripts/pack.mjs` derives tgz names from package identity; Core `scripts/package-core.py#PRODUCT` and VERSION derive tar.gz archive and root-directory names. `manifest.lock.json` must record actual filenames, hashes and expected Release URLs; `scripts/update-manifest` updates both component and platform hashes. |

## Future rename checklist / 以后改名

1. Update both product definitions, mode labels and static bundle/manifest/package metadata; use the sections below for every current reference.
2. Update launcher environment keys and folder policy together on Bash, macOS command, PowerShell/BAT and Node manager; choose explicitly whether to retain environment aliases.
3. Update workspace imports and bundle module IDs, then regenerate pnpm lockfile. Do not rename RPC/event IDs such as `plugin:agent-teams/*`, `agentTeams.*`, `collab.*`, `betterSidebar` or `session-mode/selected`.
4. Build Core and all plugins, pack new names into a new output directory, refresh manifest hashes, and run the full installer in a fresh isolated data root. Do not relabel old frozen archives.
5. Re-render promotional media separately; regenerate this inventory and review the residual old-name list below.

## Deliberately retained old branding / 有意残留

- Archived v2 MP4/PNG files under `docs/assets/v2/` retain their original pixels/audio and former branding. Current README media uses Tandem v3; `docs/assets/README.md` records the archive and source.
- `docs/MIGRATION-RENAMES.json` retains the original Core patch-document filename solely as an exact historical source-location record.
- Existing Git source history and source directories are retained unchanged. Their historical commit messages/content are outside the current-tree text inventory; no compatibility alias or old npm scope is retained in current code.

## Audio compatibility semantics

Audio declares `>=0.2.1-rc.2 <0.3.0` in the effective top-level `engines.dsh` and mirrored `dsh.engines.dsh`. Core's `plugin-compatibility.ts` reads top-level `engines.dsh` and uses semver `{ includePrerelease: true }`; the nested metadata alone is not its requirement source. `scripts/compatibility.test.mjs` invokes that exact evaluator: rc.2, stable 0.2.1, 0.2.2-rc.1 and 0.2.9 pass; rc.1 and stable 0.3.0+ fail. With this policy, 0.3.0-rc.1 is also below 0.3.0 and is admitted. A future strict prerelease cutoff would use `<0.3.0-0` instead.

'''
output = [header, '## Environment identifiers observed\n\n', ', '.join(f'`{item}`' for item in sorted(env)), '\n\n']
for category, rows in references.items():
    output += [f'## {category}\n\n', '| File | All matching lines |\n|---|---|\n', '\n'.join(sorted(rows)), '\n\n']
(ROOT / 'docs/NAMING.md').write_text(''.join(output).rstrip() + '\n', encoding='utf-8')
print(f'NAMING.md: {sum(len(rows) for rows in references.values())} file/category rows')
