# 贡献指南

感谢关注 Hypo-DSH。

## 提交前自查

1. 通过审核工具（无密钥、无个人信息、许可证署名完整、无构建产物入库）：

   ```bash
   python3 ../Hypo-DSH/tools/audit/audit.py . --allowlist audit.allowlist.json
   ```

2. 构建与单测通过：`pnpm build && pnpm test`。
3. 不要提交真实配置、账号、密钥或个人机器路径；测试夹具一律使用明显虚构的值。

## 提交规范

- 一个分支只做一件事；commit message 首行为祈使句摘要。
- 涉及上游代码改动的，先读 [UPSTREAM.md](UPSTREAM.md) 并注明改动范围。

## License

提交即表示同意以本仓库 LICENSE 声明的许可证发布（模板默认 MIT；fork 仓库以
UPSTREAM.md 说明的、与上游兼容的许可证为准），并保留上游署名要求。
