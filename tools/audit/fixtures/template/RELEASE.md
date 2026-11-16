# 发布打包说明

每个子仓库发布（打 tag + GitHub Releases）前，按总仓库 `docs/REVIEW.md` 的门禁顺序执行，先审后传：

1. 源码审核通过：`python3 ../Hypo-DSH/tools/audit/audit.py .`（含 git 全历史；merge、分支、tag、历史路径与历史大文件都会检查）；
2. 构建通过，产物 tgz 生成在 `artifacts/`（不入 git）；
3. **最终包审核**：`python3 ../Hypo-DSH/tools/audit/audit.py --package artifacts/<组件>-<版本>.tgz`，记录输出的 sha256；
4. 相关包单测通过；
5. 在干净 DSH profile 上用总仓库 `install.sh`（本地 tgz 路径）安装冒烟通过（确认 `dsh.profile.bundles` 注册）；
6. Reviewer 按 `docs/REVIEW.md` 清单审查通过。

全部通过后才：打 tag → 上传 GitHub Releases → 用记录的 sha256 汇总进总仓库 `manifest.lock.json`（见 `docs/MANIFEST.md`）→ `install.sh --dry-run` 验证。不要先上传后审核。

## 打包约定

- 版本号：`<上游版本>-hypo.<N>`（fork）或 `0.x.y`（原创），tag 前缀 `v`。
- 产物命名：`<npm 包名（scope 去掉，小写连字符）>-<版本>.tgz`。
- `artifacts/` 在 `.gitignore` 中；sha256 以最终包审核输出为准。
- fork 仓库发布前确认 UPSTREAM.md 的署名要求已满足；若上游许可证不是 MIT，LICENSE 必须换成与上游兼容的许可证文本。
- 实例化 `oss/_template` 后检查没有未替换的占位符（双大括号包裹的大写变量名原样保留会被审核工具报错）。
