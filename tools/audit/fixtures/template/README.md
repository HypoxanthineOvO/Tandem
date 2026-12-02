# {{REPO_NAME}}

{{ONE_LINE_DESCRIPTION}}

## 功能

- {{FEATURE_LIST}}

## 安装

通过总仓库 [Hypo-DSH](../Hypo-DSH) 的 `install.sh` 安装；单独开发时见下方。

## 开发

```bash
pnpm install
pnpm build
pnpm test
```

## 发布

见 [RELEASE.md](RELEASE.md)：源码审核（含 git 历史）→ 打包 → 最终包审核（记录 sha256）→ 上传 GitHub Releases。

```bash
python3 ../Hypo-DSH/tools/audit/audit.py .
python3 ../Hypo-DSH/tools/audit/audit.py --package artifacts/{{ARTIFACT_NAME}}.tgz
```

## 上游与署名

如本仓库是 fork，必须填写 [UPSTREAM.md](UPSTREAM.md)（上游地址、许可证、改动范围），并保留原 LICENSE 与 NOTICE（若有）。**许可证说明**：本模板默认带 MIT 的 LICENSE；若 fork 的上游不是 MIT，实例化模板时必须把 LICENSE 换成与上游兼容的许可证文本，并满足上游的署名要求。

## License

MIT（见 [LICENSE](LICENSE)；fork 且上游非 MIT 时按上一节替换）。

---

> 实例化本模板时：替换所有 `{{UPPER_CASE}}` 占位符，然后删除 `audit.allowlist.json`
> 中对模板占位符的豁免条目（保留你自己的），否则未替换的占位符不会被发现。
