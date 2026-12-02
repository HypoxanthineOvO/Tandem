# secret-vault Skill

将本目录作为 `secret-vault/` 安装到候选 skill loader 的 customSkillDirs（或在插件组合时复制到独立候选技能目录），入口为 `SKILL.md`。不改生产技能目录。宿主需先注册三项原生工具、真实执行能力 resolver、T3 源头及最终发布清洗；只加载 Skill 不产生授权。

首版支持 local-env、local-sudo 和用户确认卡；HTTP、cli-http、browser-fill、MCP 推后。Skill 不提供读取秘密或批准授权的能力。
