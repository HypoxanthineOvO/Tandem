# Tandem promotional and setup media

The README media uses the **Work in tandem.** slogan. Choose the full launch film, the shorter X cut or the posters below for introductions and sharing.

## Current v3 files

| File | Bytes | Use |
|---|---:|---|
| [tandem-launch-60s-1080p.mp4](<tandem-launch-60s-1080p.mp4>) | 18,193,188 | Full launch film |
| [tandem-x-cut-30s-1080p.mp4](<tandem-x-cut-30s-1080p.mp4>) | 9,679,400 | Short X cut |
| [tandem-x-1-team.png](<posters/tandem-x-1-team.png>) | 1,409,842 | Multi-model team |
| [tandem-x-2-roles.png](<posters/tandem-x-2-roles.png>) | 1,340,634 | Role-based model choices |
| [tandem-x-3-talk.png](<posters/tandem-x-3-talk.png>) | 1,286,330 | Direct conversation with any team member |
| [tandem-x-4-mainline.png](<posters/tandem-x-4-mainline.png>) | 1,356,438 | Decisions return to a clean mainline |
| [tandem-x-5-workflow.png](<posters/tandem-x-5-workflow.png>) | 1,259,101 | Shared rules and progress |
| [tandem-x-6-hero.png](<posters/tandem-x-6-hero.png>) | 1,275,051 | Bilingual README header |
| [tandem-icon-512.png](<posters/tandem-icon-512.png>) | 15,213 | 512px icon |
| [tandem-icon-64.png](<posters/tandem-icon-64.png>) | 1,711 | 64px icon |

Both videos are below the 50 MB repository limit (about 17.35 MiB and 9.23 MiB), so they are included in Git and linked locally from the READMEs. No file over 50 MB is added. Future oversized videos belong in Release attachments with documented links rather than Git. Public Releases have not been published; these local links work without a Release upload.

The current head image is poster 6. The READMEs use posters 1, 3, 4 and 5 for the main benefits. Tasks and counts shown in the promotional scenes are illustrative.

## Previous media archive

The original two v2 videos, six v2 posters and three original README images have moved to `v2/`, with bytes preserved. Their embedded old branding and “进入子线程” wording remain historical material. Current READMEs do not reference them.

- Original README images: [hero](<v2/tandem-hero.png>), [stepin](<v2/tandem-stepin.png>), [flowback](<v2/tandem-flowback.png>).
- Original v2 videos: [full film](<v2/tandem-launch-60s-1080p.mp4>), [short cut](<v2/tandem-x-cut-30s-1080p.mp4>).
- Original v2 posters: [1 mix](<v2/posters/tandem-x-1-mix.png>), [2 drag](<v2/posters/tandem-x-2-drag.png>), [3 org](<v2/posters/tandem-x-3-org.png>), [4 stepin](<v2/posters/tandem-x-4-stepin.png>), [5 workflow](<v2/posters/tandem-x-5-workflow.png>), [6 hero](<v2/posters/tandem-x-6-hero.png>).

## Setup screenshots

Captured with `browser_bridge` from a new, empty-credential Linux x64 installation on temporary port 3195. The instance used locally installed, manifest-locked Core and plugin artifacts; no API key was entered. See the [setup guide](<../SETUP-FOR-AGENTS.md#4-ask-the-user-to-enter-their-api-key>) for the exact labels. The final locked `4bd0071` artifacts passed new-session Tandem/Work mode, plugin model-selector and English expert-page checks with all nine roles; see the [verification summary](<../maintainers/verification-notes.md#2026-11-16-release-verification>). **TODO(verify):** test real model requests and delegation with a user-configured provider.

| Screenshot | Content |
|---|---|
| [en-onboarding-api-key.png](<setup/en-onboarding-api-key.png>) | Official DeepSeek onboarding shortcut |
| [en-models-api-key.png](<setup/en-models-api-key.png>) | Existing DeepSeek card in Settings → Models |
| [en-add-provider.png](<setup/en-add-provider.png>) | Add model provider → Third-party model provider, OpenAI selected |
| [zh-models-api-key.png](<setup/zh-models-api-key.png>) | 设置 → 模型中的已有 DeepSeek 卡片 |
| [zh-add-provider.png](<setup/zh-add-provider.png>) | 添加模型提供商 → 第三方模型提供商，已选 OpenAI |
