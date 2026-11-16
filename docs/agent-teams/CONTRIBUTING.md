# 贡献指南

## 提交前自查

1. 在 Tandem 仓库根目录通过审核工具（无密钥、无个人信息、许可证署名完整、无构建产物入库）：

   ```bash
   python3 tools/audit/audit.py .
   ```

2. 类型检查与测试通过：`pnpm typecheck && pnpm test`。
3. 不要提交真实配置、账号、密钥或个人机器路径；测试夹具一律使用明显虚构的值。
4. 契约是唯一依据。发现契约矛盾或缺口，记录到 `OPEN-QUESTIONS.md`，不要改契约文档或自行补协议。

## 提交规范

- 一个分支只做一件事；commit message 首行为祈使句摘要。
- 需要真实运行时才能验证的行为，先写 todo 测试并在 `OPEN-QUESTIONS.md` 写清生命周期问题、Core 候选接点（文件:行号）和倾向方案。

## License

提交即表示同意以 MIT 许可证发布。
