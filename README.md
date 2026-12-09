# EchoMusic 插件：AI 分类歌单同步 (`ai-playlist-sync`)

一款专为 [EchoMusic](https://github.com/hoowhoami/EchoMusic)（要求 `>= 2.3.2-beta.1`）打造的原生歌单整理插件。

以 **「我喜欢」红心歌单** 为唯一基准源，支持一键自动完成：**移出取消红心曲目 → 智能多维度分类新增红心 → 保护置顶代表曲顺序 → 后台安全同步（支持一键撤销）**。

## 核心特性

- **极简一键整理**：打开即点「一键整理歌单」，完成后给出清晰战报并支持**一键撤销本次整理**；也支持「先预览再确认」手动微调。
- **多维度 + 独占互斥体系**：自动发现所有以 `【AI】` 开头的自建歌单，支持按场景、年代等维度分组多选，以及独占专题歌单互斥保护。
- **云端 / 本机大模型 + 本地特征协同**：
  - 支持任意 OpenAI 兼容协议（OpenAI、DeepSeek、Gemini、硅基流动、本机 Ollama 等），支持一键从远端拉取模型列表选择；
  - 自动结合你已有分类历史（Few-shot）、BPM、曲风、版本标记（Live / 钢琴版 / 氛围版 / 重录版）与专辑简介精准归类。
- **隐私 100% 本地隔离**：
  - 插件代码与个人数据完全分离，你的大模型 API Key、歌单规则、置顶列表、忽略清单与同步日志**仅保存在本机 EchoMusic 私有 SQLite 中**；
  - 酷狗登录态由宿主托管，调用大模型时仅传输歌曲公开元数据，绝不携带任何账号凭据。
- **内置低频实用工具**（收于右上角「更多工具」）：整理记录与一键撤销、重复歌曲三层体检、待听池清理与自建歌单补红心、新建私密歌单与历史老歌回填。

## 在 EchoMusic 中一键安装与自动更新

1. 打开 EchoMusic → **设置 → 插件管理 → 插件源**；
2. 点击 **添加插件源**，填入本仓库的 GitHub 地址：`https://github.com/Vexingly3865/echomusic-ai-playlist-sync`；
3. 刷新插件列表，找到 **「AI 分类歌单同步」** 点击安装并启用；
4. 进入插件设置填入你的大模型 `Base URL` 与 `API Key`，点击「从远端拉取模型」选择模型并保存即可使用。

> 后续仓库更新版本时，EchoMusic 插件管理会自动检测到新版本并一键更新，你的本地 SQLite 配置与 API Key 会完整保留。

## 本地开发与构建

```bash
# 重新打包单文件 plugin/index.js（兼容 EchoMusic Blob ESM 加载）
node scripts/build.mjs

# 运行单元测试
node --test tests/*.test.mjs

# 部署到本机 EchoMusic 插件目录（Windows）
node scripts/deploy.mjs
```
