#!/usr/bin/env bash
agy --model gemini-4-argon-medium --sandbox -p 'Write promotional copy for Tandem. Return only Markdown text; do not run tools, browse, edit files, or request credentials. This is a drafting task, not permission to change the README.

Deliver three distinct versions of each of these four items (12 drafts total):
1. A Chinese README opening (about 100–180 Chinese characters, excluding heading).
2. An English README opening (about 60–100 words).
3. A Chinese X launch post (one post, concise).
4. An English X launch post (one post, concise).
Label all versions clearly. Use the exact slogan “Work in tandem.” in every version; Chinese may also use “与你并肩干活”. Make the drafts different in emphasis, not merely synonym swaps.

Confirmed product facts:
- Tandem is an open-source, multi-model agent-team extension built on DeepSeek Harness. The upstream is MIT-licensed, attribution is preserved, and Tandem has its own identity following upstream BRAND_GUIDELINES. It is independently maintained.
- Main repository: https://github.com/HypoxanthineOvO/Tandem . It is one monorepo containing packages/agent-teams, Sidebar plus audio/video preview packages, scripts and docs.
- https://github.com/HypoxanthineOvO/Tandem-Core is a separate DSH Core fork for interface patches only. Product logic lives in Tandem.
- Core experience: the main agent in Work mode proactively delegates, checks results, and brings confirmed conclusions back to the mainline. The product preset is called “Tandem 模式” / “Tandem mode”; Work mode / 工作模式 and Direct mode / 直接模式 are the two work styles inside it.
- Nine specialists use role manuals: Executor, Executor · Light, Mentor, Reviewer, Consultant, Writer, Frontend, Media, Computer. Models can be assigned to roles through any registered provider, using the user'"'"'s own API keys. Do not imply every model is bundled, free, preconfigured, or connected to an included account.
- People can directly talk with ANY team member, including a Manager or a Reviewer, add context, discuss findings, or change direction. Conclusions are confirmed by the person before being synced back to the mainline. Working details stay with the members; the mainline context stays clean.
- The collaboration tree, timed questions to the user, and health inspections help the mainline coordinate work.
- Companion external module https://github.com/HypoxanthineOvO/Hypo-Workflow provides shared project rules, progress and handoff records, and P0–P3 review priorities. Describe it as “配套 Hypo-Workflow” / “with the companion Hypo-Workflow”; do not imply its optional skills are automatically installed by the current root launcher.
- Public Releases are not published yet. This is a source/release-preparation phase. Linux x64 integrated installer is verified; Windows x64 and macOS arm64 have older/candidate hardware results, with integration retests pending; Intel Mac is pending. Omit platform claims and launch-availability claims from short promo copy rather than inventing completion.
- Account-management and relay modules are outside this publication.

Center the copy on collaboration: multiple models divided by role, direct human conversation with any member, confirmed conclusions synced to a clean mainline, and shared Hypo-Workflow rules/progress.

Approved v3 media wording for reference:
“Many models. One team. Working with you.”
“Talk to anyone on the team. Change course mid-task. Decisions sync back; the mainline stays clean.”
“Work in tandem.”
“多家模型，一个团队，与你并肩。”
“直接和团队任一成员对话，随时调方向。结论同步回主线，主线上下文保持干净。”
“和 Reviewer 直接聊审查重点，和 Manager 调整任务顺序。团队继续干活，结论同步回主线，过程留在成员那里。”

Expression rules:
- Lead with the product and concrete benefit. Use the project'"'"'s voice, not an assistant'"'"'s progress report.
- No defensive disclaimers, boilerplate, invented objections, empty promises, benchmark numbers, or unsupported comparisons.
- Avoid “not X but Y” positioning against an imaginary competitor.
- Never use “下潜”, “潜入”, “进入子线程”, “enter a child thread”, “dive into”, or similar spatial metaphors. Say talk directly with a team member instead.
- Keep names stable. There are unrelated projects called Tandem: include the DeepSeek Harness agent-team positioning in README openings so readers know which project this is, without a defensive disambiguation paragraph.
- Finish X posts with the main repository URL. Do not claim a Release or public install is available.
'
