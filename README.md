# Personal Memory — Paseo 纯本地多 Agent 共享记忆插件

`Personal Memory`（运行时插件 ID：`personal-memory`）是一款**纯本地、零远端依赖、文件优先（File-first）**的 [Paseo](https://paseo.sh) 原生插件，用于在同一台设备上的主 Agent、Subagent 和多工作区之间安全共享长期记忆与协作上下文。

> **为什么不需要独立 Web 控制台或数据库？**  
> 本插件完全运行在 Paseo 守护进程与原生客户端（桌面端 / Web / 移动端）中，不监听任何独立端口，不依赖外部数据库，所有记忆均以私有 Markdown 与 JSON 文件保存在本机 `~/.personal-memory/`。

---

## 核心特性

- **实时自整理 + 多定时任务加权 LRU 淘汰双引擎（职责正交，防存储无限膨胀）**：
  - **实时自整理（零额外模型调用）**：直接由当前对话的主 Agent 在对话过程中自动识别长期偏好、项目规范与关键决策，同轮顺手调用 `memory_save` / `memory_feedback` 维护，并保留“请记住”显式口令兜底。
  - **多定时整理任务（独立指定 Agent 与模型）**：支持在设置页配置多个周期性任务，既可定时运行零模型开销的**多维加权 LRU 淘汰 + 物理磁盘 GC**（综合最后被读取时间、累计命中次数、重要度与反馈控制活跃水位线，物理清除超期历史 `.md` 与孤儿索引），也可为定时去重合并任务单独指定任意 Paseo Agent Provider（如 `antigravity`、`codex`、`claude`、`pi`）及其旗下的具体模型（如轻量 Flash 模型），并支持一键「立即执行」。
- **主 Agent 与 Subagent 协同分工**：
  - **主 Agent**：挂载 5 个原生记忆工具，在可写 `on` 模式下每次精读（`memory_read`）都会自动刷新对应记忆的使用计数与最近访问时间，让高频使用的核心记忆自动续期保活。
  - **Subagent / 后台 Helper**：不触发自动提取（避免中间噪音污染长期记忆），仅挂载最小权限的 3 个工具（搜索、读取、显式写入），发现重要结论时通过 `memory_save` 主动写入共享作用域。
- **四层隔离作用域**：支持 `global`（个人通用偏好）、`project`（绑定 Paseo 项目的仓库规范与架构决策）、`workspace`（当前任务的多 Agent 临时协作笔记）与 `assistant`（角色记忆），严格防止跨项目串扰。
- **Workspace 归档自动沉淀**：归档工作区时，高价值协作结论（`decision` / 显式保存 / 点赞条目 / 高重要度）可自动晋升到所属 `project` 长期记忆，其余临时笔记自动过期。
- **纯本地隐私与数据安全**：
  - 私有目录权限 `0700`、文件权限 `0600`；内置常见密钥与令牌拦截规则。
  - 支持一键开启 **AES-256-GCM 静态加密**（正文、总览与 `catalog.json` 目录整体加密，关闭明文索引文件）。
  - 写时复制（MVCC）轮转 + `.tx-journal.json` 崩溃恢复事务日志 + 跨进程文件锁；只读查询与 `read-only` / `off` 会话严格零写盘。
  - 无需额外部署 Ollama 或外接记忆云服务，数据全部落在 `~/.personal-memory/`。
- **跨端原生 Paseo UI**：提供侧边栏 **Memory** 全局管理页、工作区 **Shared Memory** 面板、输入框记忆模式切换器、`/memory` 斜杠命令和插件设置页，兼容桌面端与移动端。

---

## 环境要求

- **Paseo**：`>= 0.17.6`（服务端 Daemon 与客户端 App 均需满足）
- **操作系统**：macOS / Linux / Windows
- **Node.js**：`>= 20`（仅在本地开发、运行单元测试或 `npm pack` 时需要；普通用户通过 Git / npm 安装运行无需手动构建）

---

## 安装前准备：开启 Paseo 插件开关

> **安全提示**：Paseo 插件属于非沙箱受信任代码，服务端插件可以访问本机守护进程的文件与进程权限。安装任何第三方插件前，请先确认信任其源码。

如果尚未在 Paseo 中启用插件功能，请任选其一：

1. **在 Paseo App 中开启**：打开 `Settings > Plugins > Enable plugins`。
2. **通过配置文件开启**：编辑 Paseo 守护进程配置文件（默认 `~/.paseo/config.json`），设置 `"pluginsEnabled": true`，然后重载配置：
   ```bash
   paseo reload --json
   ```

---

## 给他人使用的安装与分发方式

本插件无构建产物依赖（无需配置 `build` 步骤），支持以下 4 种标准分发方式：

### 方式一：通过 Git 仓库一键安装（推荐团队 / GitHub 分享）

其他用户只需一条命令即可直接从 GitHub 安装：

```bash
# 从 GitHub 安装
paseo plugin install github:z-xiaoxu/paseo-personal-memory --ref main

# 或使用完整 Git URL（同样适用于私有/内部 Git 仓库）
paseo plugin install https://github.com/z-xiaoxu/paseo-personal-memory.git --ref main
```

后续你推送新版本后，使用者只需运行：

```bash
paseo plugin update personal-memory
```

### 方式二：发布到 npm / 私有 npm 仓库后按包名安装

适合希望通过语义化版本（semver）管理升级的场景：

1. **发布方准备**：
   - 将 `package.json` 中的 `"name"` 改为你自己的包名（例如 `@your-org/paseo-personal-memory`）。
   - 执行发布前全量校验与打包预览：
     ```bash
     npm install
     npm run verify
     ```
   - 发布到 npm（或企业私有 npm registry）：
     ```bash
     npm publish --access public
     ```
2. **使用方安装**：
   ```bash
   paseo plugin install npm:@your-org/paseo-personal-memory
   # 或指定版本
   paseo plugin install npm:@your-org/paseo-personal-memory@0.2.2
   ```

### 方式三：通过源码目录直接安装（适合离线 / 内网 / 本地二次开发）

将仓库克隆或拷贝到目标机器的固定目录后，直接传入**绝对路径**安装：

```bash
git clone <your-repo-url> /path/to/paseo-personal-memory
paseo plugin install /path/to/paseo-personal-memory
```

> 也可先在打包机执行 `npm pack` 生成 `paseo-personal-memory-0.2.2.tgz` 离线分发，解压后按绝对路径安装。

### 方式四：提交到 Paseo 官方插件市场（Plugin Registry）

本仓库已按 Paseo Registry 规范准备好：
- `paseo-plugin.json`（含 `id`、`name`、`description`、`translations.zh-CN`、`requirements.paseo`）
- `OVERVIEW.md` 与 `OVERVIEW.zh-CN.md`（符合官方市场校验规则，无安装命令与营销文案）
- `package.json` 中的 `files` 白名单与 MIT `LICENSE`

向 Paseo Plugin Registry 提交审核通过后，用户即可直接通过简短标识安装：

```bash
paseo plugin install <owner>/personal-memory
```

---

## 验证安装与常用管理命令

安装完成后，确认插件状态达到 `running` 且无错误：

```bash
# 查看插件状态（STATUS 应为 running，ERROR 为空）
paseo plugin ls

# 查看插件运行日志
paseo plugin logs personal-memory

# 热重载插件（本地目录开发修改代码后使用）
paseo plugin reload personal-memory

# 更新通过 Git / npm / Registry 安装的插件
paseo plugin update personal-memory

# 临时停用 / 重新启用 / 卸载插件
paseo plugin disable personal-memory
paseo plugin enable personal-memory
paseo plugin remove personal-memory
```

> **提示**：对于安装或重载插件**之前已经打开的旧 Agent 会话**，Paseo 会在下一轮交互或重新打开会话时自动注入最新版工具与系统提示词；客户端侧边栏与面板会在重载后立即生效。

---

## 使用指南

### 1. 原生界面入口

| 入口位置 | 用途 |
| --- | --- |
| 侧边栏 **Memory** | 按作用域和关键词查找记忆，点「筛选」选择偏好、知识、流程或决策，也可以包含历史及过期记忆 |
| 工作区 **Shared Memory** 面板 | 实时查看当前工作区协作记忆与所属项目记忆，支持一键将高价值工作区记忆晋升为项目记忆 |
| 对话输入框 **共享记忆模式** 选择器 | 按会话独立切换：`记忆: 开启`（读写 + 自动提取）、`记忆: 只读`（只读零写盘）、`记忆: 关闭`（不加载不写入） |
| 命令面板（`Cmd+K` / `Ctrl+K`） | 快速打开 `Open Personal Memory` 或 `Open Workspace Shared Memory` |
| `Settings > Plugins > Personal Memory` | 配置加密开关、自动实时整理、保留周期、归档晋升、时间线提示与多定时整理任务 |

点 **+** 新增记忆，点卡片展开全文、来源、反馈和编辑删除操作。右上角的 **⋯** 可以查看统计、编辑个人说明书和清理过期记忆。

「知识」包含原来的事实、项目和其他条目。只编辑正文或标题会保留原分类，已有记忆无需迁移。

### 2. 斜杠命令（在 Agent 输入框输入）

| 命令 | 说明 |
| --- | --- |
| `/memory` 或 `/memory status` | 纯只读查看当前会话的记忆模式、可见作用域与生效条数（不写入对话时间线历史） |
| `/memory on` | 为当前会话开启共享记忆（读写 + 主 Agent 自动提取） |
| `/memory read-only` | 切换为只读模式（可检索读取，禁止一切保存/遗忘/自动提取与写盘） |
| `/memory off` | 关闭当前会话的共享记忆 |
| `/memory forget <关键词>` | 按关键词删除当前会话可见作用域内的匹配记忆（仅主 Agent 可用） |
| `/memory forget all` | 删除当前会话可见作用域内的全部记忆（仅主 Agent 可用） |

### 3. 多 Agent 工具权限与协作策略

| Agent 类型 | 挂载的原生工具 | 轮后自动提取 | 推荐协作方式 |
| --- | --- | --- | --- |
| **主 Agent**（`parentAgentId === null && !background`） | `memory_search`、`memory_read`、`memory_save`、`memory_feedback`、`memory_forget` | 开启（仅在 `on` 模式且配置开启自动提取时） | 自动沉淀用户显式要求记住的偏好与项目规范；也可主动检索、评分与遗忘 |
| **Subagent / 后台 Helper** | `memory_search`、`memory_read`、`memory_save`（服务端同步拒绝 `feedback` 与 `forget`） | **关闭** | 任务开始时先读取共享记忆；发现关键根因、接口约定或决策后，显式调用 `memory_save` 写入 `workspace` 或 `project` 作用域共享给其他 Agent |

### 4. 分层作用域与自动晋升规则

- **`global`（全局）**：跨项目通用的个人偏好与沟通习惯（例如“回复默认使用简体中文并保持简洁”）。默认提取器会主动拦截“全局变量 / 本服务接口”等仓库规则，防止污染全局记忆。
- **`project`（项目）**：绑定到 Paseo 注册项目 ID 的长期技术栈、代码规范与架构决策，同项目下所有工作区共享（调用 `memory_save` 省略 `scope` 时，非 `preference` 记忆默认优先写入可用的 `project`）。
- **`workspace`（工作区）**：当前任务下主 Agent 与 Subagent 的临时协作笔记与中间结论（临时任务笔记请显式传 `scope: "workspace"`）。
- **归档晋升**：当开启 `promoteWorkspaceOnArchive` 且工作区被归档时，满足以下任一条件的 `workspace` 记忆会自动晋升到所属 `project` 作用域，其余临时协作笔记自动标记为 `expired`：
  - 被标记过“有用”（`helpfulCount > 0`）
  - 重要度 `importance >= 0.85`

---

## 配置说明

### 插件设置（`Settings > Plugins > Personal Memory`）

**设备同步** 默认关闭。两台设备各启用一次，任选一台常在线的设备接收连接。

1. 在接收方点「允许其他设备连接」，选择能互访的内网地址，生成并复制配对口令。使用 SSH 隧道时保留回环地址，只复制配对码。
2. 在另一台设备点「用口令连接」并验证保存。只有配对码时，先在高级设置填好对方地址。更换配对码后，其他设备需要重新配对。
3. 点「验证连接并预览」核对双方可发送的数量。预览只交换加密的统计信息。点「立即同步」才会手动合并两端数据，也可以只在发起方开启自动同步，默认间隔 4 小时。
4. 同一 Git 远程仓库的项目自动匹配。其他目录默认留在本机，需要共享时，在两台设备的「关联本地目录」中填同一个名称。关联会向配对设备发送该目录的非敏感项目记忆，解除关联会保留已有副本。敏感记忆和工作区笔记不会参与同步。

**自动整理** 中，两台设备分别管理本机容量和闲置过期。智能合并默认由接收方处理共享记忆，建议只选一台。合并结果和被替代状态会同步，缩短历史保留期前可以查看预计清理的条数。高级设置里可以选择模型、增删任务。

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| 记忆总开关（`enabled`） | `true` | 全局开启或暂停记忆读写 |
| 自动实时沉淀与整理记忆（`autoExtract`） | `true` | 开启后由当前对话的主 Agent 在对话中实时自整理长期记忆（零额外后台调用）；关闭后仅响应手动保存 |
| 多定时整理任务（`schedules`） | 每 6 小时清理，智能合并默认关闭 | 支持增删多个定时任务，每个任务可独立设置周期、动作类型（`lru-gc` / `agent-compact`）、指定执行 Agent Provider 与具体模型，支持手动立即执行 |
| 自动提取闲置过期天数（`retentionDays`） | `90` | 按最后活跃时间（含最后被读取时间）判定闲置过期；常被读取的记忆自动续期，在界面手动新建或“请记住”口令触发的显式记忆不因闲置过期 |
| 活跃记忆容量上限（`maxActiveMemories`） | `300` | 超过上限时按多维加权 LRU 分数淘汰低价值旧记忆，防止长期膨胀 |
| 历史物理清理宽限天数（`inactiveGraceDays`） | `30` | 已过期/被替代/标错的条目超过宽限期后，从磁盘彻底删除 `.md` 文件与目录记录 |
| AES-256-GCM 静态加密（`encryptAtRest`） | `false` | 开启后本机生成 `content.key`，自动加密所有正文、`summary.md` 与 `catalog.json`，并清除明文索引 |
| 自动整理过期记忆（`autoConsolidate`） | `true` | 每完成 10 次提取自动触发一次过期整理 |
| 归档工作区自动晋升（`promoteWorkspaceOnArchive`） | `true` | 工作区归档时自动将高价值协作记忆晋升至所属项目 |
| 显示时间线提取通知（`showTimelineNotices`） | `true` | 后台自动保存新记忆后在时间线展示简洁卡片 |

### 环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PMEM_HOME` | `~/.personal-memory` | 自定义本地记忆库存储目录（需在启动 Paseo 守护进程的环境中设置） |

---

## 本地存储结构

所有数据均私有存储在 `~/.personal-memory/`（或 `PMEM_HOME`），目录权限 `0700`，文件权限 `0600`：

```text
~/.personal-memory/
├── summary.md                         # 个人说明书（可直接在编辑器手改，自动保留外部修改）
├── catalog.json                       # 记忆元数据、作用域、修订链、反馈与归档状态（加密模式下为密文封包）
├── content.key                        # 开启静态加密后自动生成的 32 字节本机 AES-256-GCM 密钥（请妥善备份）
├── details/
│   └── <stem>[--r<rev>].md            # 按主题一文一档的 Markdown 正文（写时复制轮转）
└── agent-indexes/
    └── <agent>--<tupleDigest>.md      # 明文模式下的按会话元组隔离索引（开启加密时自动彻底清除）
```

---

## 本地开发与维护

```bash
# 安装开发与测试依赖
npm install

# 运行类型检查、全量单元测试与 npm 打包清单检查
npm run verify

# 按本地目录挂载到本机 Paseo 进行开发调试（请勿直接修改 ~/.paseo/plugins/ 托管目录）
paseo plugin install /absolute/path/to/paseo-personal-memory
paseo plugin reload personal-memory
```

### 目录结构

```text
.
├── paseo-plugin.json          # Paseo 插件清单（ID、多语言名称描述、最低 Paseo 版本）
├── package.json               # 包信息、npm 发布白名单与验证脚本
├── OVERVIEW.md                # Paseo 插件市场英文介绍页
├── OVERVIEW.zh-CN.md          # Paseo 插件市场中文介绍页
├── index.client.tsx           # 客户端入口（Screen / Panel / Composer / Slash Command / Settings / Timeline）
├── index.server.ts            # 服务端入口（Store / Service / Hooks / RPC / Subscriptions）
├── shared/                    # 客户端与服务端共享的 Zod 契约与设置定义
├── client/                    # React Native 跨端原生界面组件
├── server/                    # 核心存储引擎、加解密、检索安全、钩子、工具与提取器
└── tests/                     # 存储事务、多 Agent 协作、并发锁与安全回归测试
```

---

## 常见问题（FAQ）

**1. 卸载插件会删除我保存的记忆吗？**  
不会。`paseo plugin remove personal-memory` 仅移除插件注册与插件配置，你的记忆数据独立保存在 `~/.personal-memory/`。如需彻底清除，手动删除该目录即可。

**2. 开启静态加密后，还能切换回明文吗？**  
可以。在设置中关闭静态加密即可安全解密回明文（采用事务日志提交后落盘策略，中断不会产生半明文残留）。**注意：开启加密期间请勿手动删除 `~/.personal-memory/content.key`，否则密文将无法解密。**

**3. 如何备份或换机迁移记忆？**  
直接备份整个 `~/.personal-memory/` 目录（若开启加密，需确保包含 `content.key`），拷贝到新机器同路径并保持目录权限 `0700`、文件权限 `0600` 即可。

**4. 侧边栏看不到 Memory 或 `/memory` 命令没有出现？**  
运行 `paseo plugin ls` 检查状态是否为 `running`；若刚修改代码或刚安装，执行 `paseo plugin reload personal-memory` 并查看 `paseo plugin logs personal-memory`。

---

## License

[MIT](./LICENSE)
