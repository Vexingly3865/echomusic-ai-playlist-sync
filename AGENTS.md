# EchoMusic AI 分类歌单同步插件（ai-playlist-sync）AI 协作规则（Antigravity & ChatGPT / Codex 共用）

本文件位于项目根目录，由 Antigravity 与 Codex 自动加载，用于保障双端切换或中途额度耗尽断开时的无缝续接。

## 双端上下文协作规则（`.ai-context/`）

1. **开场接手与防推翻**
   - 在本项目中首次执行实质开发、排查、提交或设计修改任务前，先阅读 `.ai-context/CONTEXT.md` 与 `.ai-context/DECISIONS.md`，并检查 `git status` / `git diff` 确认是否存在上次中断遗留的未完成改动。
   - 若 `CONTEXT.md` 顶部的「当前进行中」非空，优先核对磁盘实际改动并顺着断点继续完成。
   - 必须遵守 `.ai-context/DECISIONS.md` 中已拍板的架构、命名、数据与编码规范；除非用户明确要求变更，不得自行推翻。

2. **多步任务动工前先留断点**
   - 开始跨多文件修改、重构、数据库变更或耗时编译/测试前，先在 `.ai-context/CONTEXT.md` 顶部的「当前进行中」写入 1 行简明目标与计划范围。
   - 这样即使执行中途因额度耗尽被强行中断，下一个 AI 也能凭该断点与 `git diff` 立即续接。

3. **完成即同步（检查点更新）**
   - 每完成一次代码、配置、数据、文档或 Git 提交的实质修改后，在最终回复用户前顺手更新 `.ai-context/CONTEXT.md`：
     - 清空或更新「当前进行中」；
     - 刷新「最后更新」时间、已完成改动、验证结果、Git 提交/未提交状态与下一步待办。
   - 若本轮有新拍板或被推翻的架构/业务/编码规则，同步追加或修订 `.ai-context/DECISIONS.md`。
   - **纯问答、代码讲解或未产生实际文件/规则变化时，不修改 `.ai-context/` 文档。**

4. **保持精简与归档规范**
   - `.ai-context/CONTEXT.md` 只保留当前最新完整状态快照（尽量控制在 200 行以内），已完成的待办及时清理或合并，禁止把原始长对话粘贴进去。
   - `.ai-context/archive/` 仅作历史归档（只增不删），日常任务默认不读取，仅在需要追溯某次历史讨论细节时按需查阅。

## 本项目通用约束（公开仓库安全与构建要求）

- **隐私隔离**：本仓库为公开 GitHub 插件源仓库，严禁提交个人歌单记录、酷狗凭据、大模型 API Key、WebDAV 密码/口令、本机绝对路径或 `.sqlite*` 文件（`gpt.md`、`docs/` 等已列入 `.gitignore`）。
- **构建与测试闭环**：EchoMusic 通过 Blob URL 加载单文件 `plugin/index.js`；任何 `src/` 改动后必须运行 `node scripts/build.mjs` 与 `node --test tests/*.test.mjs`，发版时同步更新 `plugin/manifest.json` 与 `package.json` 版本号。
