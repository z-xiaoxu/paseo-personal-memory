# 个人共享记忆（Personal Memory）

面向 Paseo 多 Agent 协作场景的本地优先（Local-first）分层共享记忆插件，支持可选的端到端加密跨主机定时合并。

## 工作原理

个人共享记忆将长期偏好、仓库规范、架构决策与工作区协作结论以私有 Markdown 文件与校验后的 JSON 目录保存在本机 `~/.personal-memory`（或环境变量 `PMEM_HOME` 指定目录）。

在 Paseo 打开交互式 Agent 会话时，插件按当前会话所属作用域注入记忆索引提示（`read-only` 与 `off` 会话不写盘），为主 Agent 挂载 5 个原生工具（`memory_search`、`memory_read`、`memory_save`、`memory_feedback`、`memory_forget`），为 Subagent 与后台 Helper 挂载 3 个最小权限工具（`memory_search`、`memory_read`、`memory_save`）。

记忆生命周期由「实时整理」与「多定时任务淘汰/合并」双引擎协同维护：

- 实时自整理：由当前对话的主 Agent 在对话中自动识别长期偏好、规范与决策并调用 `memory_save` / `memory_feedback` 落盘（辅以轮后显式“请记住”口令兜底），零额外后台模型调用。
- 多定时整理与加权 LRU 淘汰：支持在设置页配置多个独立的周期性定时任务。可运行零模型开销的「多维加权 LRU 淘汰 + 物理磁盘 GC」（综合最近被查询/读取时间、累计查询频次、显式/自动来源、反馈与重要度控制活跃容量上限，并物理删除超期历史 `.md` 文件与孤儿索引），也可为定时合并任务单独指定使用哪个 Paseo Agent Provider 与具体模型定期去重合并碎片记忆。

Subagent 与后台 Helper 不执行轮后自动提取，需通过 `memory_save` 主动将关键结论写入 `workspace` 或 `project` 作用域供同工作区协作者共享。工作区归档时，高价值决策、被标记为有用或高重要度（`importance >= 0.8`）的条目可自动晋升至所属项目记忆，其余临时协作笔记自动过期。

## 配置说明

无需外部数据库、第三方云存储或额外本地模型服务。插件运行在本机 Paseo 守护进程中，支持 macOS、Linux 与 Windows，要求 Paseo 0.17.6 及以上版本。

可在「设置 > 插件 > Personal Memory」中随时调整：多个定时整理任务（独立周期、任务类型、执行 Agent Provider 与具体模型）、可选的跨主机点对点定时同步（默认关闭，支持总开关与定时开关、默认每 4 小时自动同步、一键立即同步、127.0.0.1/内网接收端监听与 `~/.personal-memory/sync.key` 32 字节配对密钥）、活跃记忆容量上限与物理清理宽限天数、AES-256-GCM 静态加密以及工作区归档晋升策略。

## 能力与限制

- 仅读写本机 `~/.personal-memory`（或 `PMEM_HOME`）内的私有文件，使用 `0700` 目录权限与 `0600` 文件权限，内置事务日志崩溃恢复，且 `read-only` 与 `off` 会话严格保持零写盘。
- 注册 `workspace.create.after`、`workspace.archive.after`、`agent.create.after`、`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after` 与 `agent.archive.after` 生命周期钩子。
- 为 Agent 提供搜索、读取、写入工具，并仅对主 Agent 开放反馈与遗忘工具；在可写 `on` 模式下记录检索与读取频次以驱动多维 LRU 保活。
- 提供跨端原生的侧边栏 Memory 管理页、工作区 Shared Memory 面板、输入框记忆模式选择器、`/memory` 斜杠命令与插件设置页。
- 默认所有记忆文件仅保存在本机磁盘，不连接任何第三方记忆云服务。仅当你显式开启可选的「跨主机定时同步」后，插件才会通过你配置的内网/Tailscale 地址或 SSH 转发隧道，使用独立保存在 `~/.personal-memory/sync.key`（`0600` 权限）的 32 字节配对密钥以 AES-256-GCM 加密交换快照（仅同步 Global 与带 Git `remote:` 标识的 Project 记忆，自动排除 Workspace 与敏感记忆；接收端默认仅监听 `127.0.0.1`，禁止监听 `0.0.0.0`）。
- 注意：注入会话的系统提示、记忆工具返回值（`memory_search` / `memory_read`）、同步导入的共享记忆以及可选定时合并任务的提示词，会发送给你在 Paseo 中配置并使用的 AI Agent Provider。
