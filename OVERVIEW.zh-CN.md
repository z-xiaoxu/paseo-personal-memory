# 个人共享记忆（Personal Memory）

面向 Paseo 多 Agent 协作场景的纯本地分层共享记忆插件。

## 工作原理

个人共享记忆将长期偏好、仓库规范、架构决策与工作区协作结论以私有 Markdown 文件与校验后的 JSON 目录保存在本机 `~/.personal-memory`（或环境变量 `PMEM_HOME` 指定目录）。

在 Paseo 打开交互式 Agent 会话时，插件按当前会话所属作用域注入记忆索引提示（`read-only` 与 `off` 会话不写盘），为主 Agent 挂载 5 个原生工具（`memory_search`、`memory_read`、`memory_save`、`memory_feedback`、`memory_forget`），为 Subagent 与后台 Helper 挂载 3 个最小权限工具（`memory_search`、`memory_read`、`memory_save`）。

记忆整理直接复用当前对话对应的 Paseo Agent 能力，提供两种模式：

- 当前对话 Agent 实时自整理（默认）：主 Agent 在正常对话中自动识别长期偏好、项目规范与关键决策，直接调用 `memory_save` 与 `memory_feedback` 维护记忆，同时在轮后保留显式“请记住”口令兜底，零额外后台会话开销。
- 后台同款 Agent 轮后异步整理（可选）：每轮有实质内容的主 Agent 对话结束后，使用同一 Agent Provider 拉起隐藏、自动归档的 Paseo 后台 Agent 对本轮对话进行异步归纳与旧记忆修订。

Subagent 与后台 Helper 不执行轮后自动提取，需通过 `memory_save` 主动将关键结论写入 `workspace` 或 `project` 作用域供同工作区协作者共享。工作区归档时，高价值决策、显式保存与被标记为有用的条目可自动晋升至所属项目记忆，其余临时笔记自动过期。

## 配置说明

无需外部数据库、独立服务端口或额外本地模型服务。插件运行在本机 Paseo 守护进程中，支持 macOS、Linux 与 Windows，要求 Paseo 0.17.6 及以上版本。

可在「设置 > 插件 > Personal Memory」中切换记忆整理模式（实时自整理 / 后台同款 Agent 异步整理）、开启或关闭 AES-256-GCM 静态加密、调整过期保留天数、配置工作区归档晋升策略与时间线提示。

## 能力与限制

- 仅读写本机 `~/.personal-memory`（或 `PMEM_HOME`）内的私有文件，使用 `0700` 目录权限与 `0600` 文件权限，内置事务日志崩溃恢复，且只读查询与 `read-only` / `off` 会话保证零写盘。
- 注册 `workspace.create.after`、`workspace.archive.after`、`agent.create.after`、`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after` 与 `agent.archive.after` 生命周期钩子。
- 为 Agent 提供搜索、读取、写入工具，并仅对主 Agent 开放反馈与遗忘工具。
- 提供跨端原生的侧边栏 Memory 管理页、工作区 Shared Memory 面板、输入框记忆模式选择器、`/memory` 斜杠命令与插件设置页。
- 所有记忆数据严格保存在本机磁盘，不连接任何第三方记忆云服务；开启后台异步整理模式时仅复用用户已在 Paseo 中配置的当前会话 Agent Provider。
