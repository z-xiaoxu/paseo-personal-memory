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

打开「设置 > 插件 > Personal Memory」，在「设备同步」中配对、验证连接和预览可发送的记忆数量。同步默认关闭，一台发起即可双向合并，可手动执行或设置自动同步，默认间隔 4 小时。「自动整理」可设置本机清理、历史保留时间和智能合并。建议只在一台设备上合并共享记忆，默认由接收方处理。

## 能力与限制

- **本地存储**：只读写 `~/.personal-memory`（或 `PMEM_HOME`），目录权限 `0700`、文件权限 `0600`。内置事务日志防崩溃，`read-only` 和 `off` 模式下不写盘。
- **设备同步（默认关闭）**：不经过任何第三方云服务。开启后只直连你自己填写的对端地址（内网、Tailscale 或 SSH 隧道），传输使用 `~/.personal-memory/sync.key`（`0600` 权限）做 AES-256-GCM 加密。
- **同步边界**：只同步全局记忆和已关联项目（按 Git 远程地址或手动目录别名匹配），工作区临时笔记和敏感记忆永远只留本机。接收端默认只监听 `127.0.0.1`，禁止监听 `0.0.0.0`。
- **发往模型的内容**：会话记忆提示、工具返回结果（`memory_search` / `memory_read`）、同步导入的共享记忆，以及可选定时合并任务的提示词，会发送给你在 Paseo 中当前启用的 AI 模型服务商。
- **钩子、工具与界面**：注册 `workspace.create.after`、`workspace.archive.after`、`agent.create.after`、`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after` 与 `agent.archive.after` 生命周期钩子；提供搜索、读取、保存、反馈与遗忘工具，以及侧边栏管理页、工作区面板、输入框模式切换、`/memory` 命令和设置页。
