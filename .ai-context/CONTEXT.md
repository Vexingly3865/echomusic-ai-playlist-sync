# EchoMusic AI 分类歌单同步插件 AI 上下文快照（CONTEXT）

> 最后更新于 2026-12-16 20:24（由 Antigravity 更新）
> **维护原则**：本文件始终保持“当前完整状态快照”（控制在 200 行以内），供 Antigravity 与 Codex 双端共享。历史决策见 `DECISIONS.md`，历史长记录归档见 `archive/`。

---

## 0. 当前进行中（断点追踪）

- （无）

---

## 1. 项目概览与运行环境

- **项目性质**：EchoMusic 原生插件（`ai-playlist-sync`），通过 GitHub 公开仓库（`echo-plugins.json`）向 EchoMusic 插件管理分发代码，配置与数据 100% 本机 SQLite 隔离（支持可选加密 WebDAV 云同步）。
- **技术栈 / 运行环境**：零外部依赖纯原生 ESM（Node.js 22.13+ / 当前 Node v26，内置 `node:test` 与 `node:sqlite` 测试），EchoMusic 宿主 `>= 2.3.2-beta.1`（Vue 3 `ctx.vue` + `ctx.kugou` + `ctx.sqlite` + `ctx.tasks` + `ctx.net` + `ctx.kugouVerification`）。
- **仓库与分支状态**：
  - 当前分支：`main`，最新提交：`fddde18`（`v2.0.1`）
  - 远端跟踪：`origin/main`（`https://github.com/Vexingly3865/echomusic-ai-playlist-sync`）

---

## 2. 核心目录与关键文件

| 模块 | 路径 | 说明 |
| --- | --- | --- |
| 插件入口与常量 | `src/index.js`, `src/constants.js`, `src/service.js` | 插件生命周期注册、默认配置、核心业务编排 |
| 酷狗接口与 Diff | `src/kugou/client.js`, `diff.js`, `order.js` | 严格身份校验、一致性分页、联合等效键 Diff、熔断、置顶顺序恢复 |
| 分类引擎 | `src/classifier/{index,features,localModel,rules,promptBuilder,llmClient,batches}.js` | 大模型 AI / 纯本地双模式、Few-shot 检索、按模型限制拆批与固定单批串行请求 |
| 本机存储与缓存 | `src/storage/{db,drafts,scanCache}.js` | SQLite 持久化、按账号隔离 24h 扫描缓存与预览草稿、启动过期清理 |
| 同步、体检与云同步 | `src/sync/{runner,preview,retry,health,config,configDiff,webdav}.js` | 任务中心后台执行、逐首核对撤销/重试、歌单体检与旧歌 AI 复查、PBKDF2+AES-GCM WebDAV 加密同步 |
| 界面组件 | `src/ui/{MainPage,SettingsPanel,CloudSync,HealthPanel,RunDetails,VirtualList}.js` | 极简一键整理主界面、按歌单选项卡筛选预览、整理记录明细、设置页、虚拟列表 |
| 构建与产物 | `scripts/{build,deploy}.mjs`, `plugin/{manifest.json,index.js,style.css}`, `echo-plugins.json` | 零依赖单文件 Blob ESM 打包器、本机部署脚本与 EchoMusic 在线插件源索引 |
| 测试套件 | `tests/*.test.mjs` | 覆盖构建、Diff、分类拆批、预览草稿、历史撤销重试、WebDAV 加密同步与设置布局 |

---

## 3. 已完成进度与最近提交

- 本次提交（2026-12-16）：初始化 Antigravity ↔ Codex 双端互接与防断开协作规范（`AGENTS.md` 与 `.ai-context/`）。
- `fddde18`（v2.0.1）：移除本机自动整理，AI 分类固定每次串行请求一批。
- `1fd0fde`（v2.0.0）：提供只增不删的后台执行模式等能力（自动整理已在 `v2.0.1` 移除）。
- `c844c14`（v1.9.0）：精简分类 JSON 输出、按模型限制动态拆批并汇总本机 Token 用量。
- `47d4514`（v1.8.0）：支持预览批量调整歌单与本机 24 小时预览草稿恢复。
- `56f873f` / `05e3679` / `cebd859`（v1.6–v1.7.1）：歌单体检与可预览/撤销的旧歌 AI 复查、分批续跑、独占专题归类与中文版本标签细分。
- `19892de` / `bb95084` / `640e72a` / `8310ebf`（v1.4–v1.5）：歌单选项卡预览与批量重判、逐首删除核对与防误删红心、自动补齐分组说明、整理记录搜索/失败项重试/单曲撤销。

---

## 4. 未提交状态与注意事项

- 工作区干净（`AGENTS.md` 与 `.ai-context/` 已随本轮提交推送至 `origin/main`）。
- 本机工作区 `.gitignore` 已忽略 `gpt.md`、`docs/` 及所有本地数据库/密钥文件，切勿强制 `git add -f`。
- 本机 EchoMusic 已部署产物版本与仓库代码一致（`v2.0.1`）。

---

## 5. 当前待办 / 下一步

- [ ] 等待用户下达下一项功能迭代、问题排查或发版指令。
