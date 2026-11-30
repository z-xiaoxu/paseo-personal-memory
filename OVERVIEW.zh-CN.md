# 个人共享记忆（Personal Memory）

面向 Paseo 多 Agent 协作场景的纯本地分层共享记忆插件。

## 工作原理

个人共享记忆将长期偏好、仓库规范、架构决策与工作区协作结论以私有 Markdown 文件与校验后的 JSON 目录保存在本机 `~/.personal-memory`（或环境变量 `PMEM_HOME` 指定目录）。

在 Paseo 打开交互式 Agent 会话时，插件按当前会话所属作用域注入记忆索引提示（`read-only` 与 `off` 会话不写盘），为主 Agent 挂载 5 个原生工具（`memory_search`、`memory_read`、`memory_save`、`memory_feedback`、`memory_forget`），为 Subagent 与后台 Helper 挂载 3 个最小权限工具（`memory_search`、`memory_read`、`memory_save`）。

主 Agent 完成可写轮次后，插件在后台异步提取长期记忆，默认采用纯离线启发式提取器，也支持在插件设置中接入本机回环 OpenAI 兼容接口。Subagent 与后台 Helper 不执行自动提取，需通过 `memory_save` 主动将关键结论写入 `workspace` 或 `project` 作用域供同工作区协作者共享。

工作区归档时，高价值决策、显式保存与被标记为有用的条目可自动晋升至所属项目记忆，其余临时笔记自动过期。

## 配置说明

无需远端服务、账号或外部数据库。插件运行在本机 Paseo 守护进程中，支持 macOS、Linux 与 Windows，要求 Paseo 0.17.6 及以上版本。

可在「设置 > 插件 > Personal Memory」中开启或关闭 AES-256-GCM 静态加密、调整过期保留天数、配置工作区归档晋升策略、切换时间线提示，或配置本机回环 OpenAI 兼容提取端点。

## 能力与限制

- 仅读写本机 `~/.personal-memory`（或 `PMEM_HOME`）内的私有文件，使用 `0700` 目录权限与 `0600` 文件权限，内置事务日志崩溃恢复，且只读查询与 `read-only` / `off` 会话保证零写盘。
- 注册 `workspace.create.after`、`workspace.archive.after`、`agent.create.after`、`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.close.after` 与 `agent.archive.after` 生命周期钩子。
- 为 Agent 提供搜索、读取、写入工具，并仅对主 Agent 开放反馈与遗忘工具。
- 提供跨端原生的侧边栏 Memory 管理页、工作区 Shared Memory 面板、输入框记忆模式选择器、`/memory` 斜杠命令与插件设置页。
- 不会向任何远端服务器传输数据；可选 OpenAI 兼容提取器严格限制为本机回环地址（`127.0.0.0/8`、`localhost` 或 `[::1]`），不继承系统代理且拒绝 HTTP 重定向。
