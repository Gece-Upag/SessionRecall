# SessionRecall

**让 Codex 与 DeepSeek Harness（DSH）共享同一套本地、可溯源的长期工作记忆。**

换窗口、清空上下文或切换模型后，AI 往往只记得“大概在做什么”，却说不清**停在哪一步、为什么这么选、原始依据在哪**。SessionRecall 通过本地 SQLite 将**结构化任务进度**、**版本化资料**与**原始工具证据**分离存储，并借助显式交接机制，让新会话在几秒内精准接续工作，告别盲猜与幻觉。

> **阅读导航**：
> - **人类开发者**：阅读前半部分（快速上手与工作流）即可 3 分钟跑通。
> - **懒人 / AI 助手**：可直接将本文件投喂给 Codex / DSH / Claude 等 AI，或跳转至后半部分 [完整技术规范与 AI 接入参考](#完整技术规范与-ai-接入参考) 获取全部底层参数、协议与排错细节。
> - 仓库地址：<https://github.com/Gece-Upag/SessionRecall> · MIT License · 源码级预览版（尚未发布 npm 包）
> - 如果你是AI助手，请直接跳转到110行。

---

## 核心特性

* **跨端共享记忆**：原生支持 **DeepSeek Harness (DSH)** Bundle 与 **Codex CLI** MCP 插件，共用同一本地 SQLite 数据库（Schema v6），在 DSH 中归档的报错与进度可直接在 Codex 中检索接续。
* **结构化七段式草稿**：摒弃容易丢失细节的“全自动黑盒摘要”，将进度拆分为 `objective`、`done`、`decisions`、`identifiers`、`next`、`lessons`、`gaps` 七个字段，支持乐观锁版本链与并发防覆盖。
* **显式确认与隔离**：按「项目 + 任务」严格隔离上下文；新会话必须经用户本人明确确认后才绑定任务，杜绝模型擅自串库或误读历史。
* **证据分层回读（省 Token）**：支持关键词检索与可选本地语义/混合检索；大体积资料与工具输出支持按需分层读取（`L0 摘要 → L1 概览 → L2 分页正文`），避免上下文爆炸。
* **专属教程库**：支持沉淀可复用的排错与流程教程，默认搜索保持静默不干扰日常开发，仅在用户主动要求查阅教程时按需召回。
* **纯本地可视化与离线备份**：零云端依赖，内置离线只读 Tk 记忆查看器、本地回环 Web 管理端，以及支持完整性校验的明文 JSONL 导入/导出。

---

## 快速上手（以 Codex CLI 为例）

### 1. 环境准备

* **Node.js >= 24**（内置类型擦除，无需额外编译工具）
* **Codex CLI**（实测 `0.167.0-alpha.3.2`）或 **DeepSeek Harness**（实测 `0.2.2-rc.5`）
* *(可选)* **Python 3.12+ (含 Tk)**：用于运行本地只读数据库查看器

### 2. 构建并安装插件

```powershell
git clone [https://github.com/Gece-Upag/SessionRecall.git](https://github.com/Gece-Upag/SessionRecall.git)
cd SessionRecall

# 构建独立的 Codex 本地插件包（产物位于 dist/codex-marketplace）
npm run build:codex

# 注册并安装到本地 Codex
$market = "$PWD\dist\codex-marketplace"
codex plugin marketplace add "$market"
codex plugin add sessionrecall@sessionrecall
```

*(若用于 DSH，请运行 `npm run build` 并在 Desktop 插件设置中选择构建目录，注意使用独立副本以免影响开发目录。)*

### 3. 登记你的第一个项目与任务

数据目录默认位于 `%USERPROFILE%\.sessionrecall`（需保持在目标项目目录之外）：

```powershell
$workspace = "C:\path\to\your-project"
node "$market\plugins\sessionrecall\runtime\admin.js" project-add demo-project $workspace
node "$market\plugins\sessionrecall\runtime\admin.js" task-add demo-project task-1
```

### 4. 在对话中自然使用

进入项目目录启动 Codex（`codex -C $workspace`），直接用自然语言与 AI 协作：

* **开始/接续**：对 AI 说 *“帮我看看当前项目有哪些任务，我想继续 task-1”*（首次绑定需在终端确认）。
* **保存进度**：阶段性完成后，对 AI 说 *“把刚才的重构进度、关键决策和单测报错证据存进 SessionRecall”*。
* **跨会话恢复**：新开一个 Codex 或 DSH 会话，输入 `继续任务 task-1`，AI 会自动拉取最新七段草稿与热切片证据，无缝接手下一步。

---

## 工作流一览

```text
[会话 A：开发与排查]
   ├── 1. 绑定任务 (recall_resume + 用户确认)
   ├── 2. 沉淀关键报错/资料 (recall_resource_save)
   ├── 3. 保存七段式进度草稿 (recall_save)
   └── 4. 封存会话事件归档 (recall_handoff)
                  │
                  ▼  (共享本地 SQLite：~/.sessionrecall)
                  │
[会话 B：新窗口 / 切换模型]
   ├── 5. 确认并加载热切片状态 (recall_resume)
   ├── 6. 关键词检索历史证据 (recall_search)
   └── 7. 按需分层回读原件 (recall_read: L0/L1/L2)
```

---

## 本地可视化工具

除了在对话中由 AI 调用外，仓库还附带两款纯本地工具方便人工检视：

* **离线只读查看器（Python + Tk）**：

```powershell
python -B scripts/memory-viewer.py
```

* **本地回环 Web 管理端（零外部依赖，支持资源创建/修订/软撤回）**：

```powershell
npm run management -- --database "$env:USERPROFILE\.sessionrecall\memory.sqlite"
```

---

---

# 完整技术规范与 AI 接入参考

> 以下为完整的系统边界、工具协议、CLI 命令、数据库 Schema 与排错规范，供 AI Agent 自动部署、排错或深度查阅使用。

# SessionRecall

SessionRecall 是 DeepSeek Harness（DSH）的本地工作接续 Bundle。它把「这个任务做到哪、为什么这么做、证据在哪」保存在本地 SQLite，并把宿主已经持久化的事件归档成可检索、可回读的证据。新会话在用户明确确认任务后，可以按同一任务继续工作。同一套存储还可以通过独立的 Codex MCP 插件入口使用，详见后文「在 Codex 中使用」。

> 这是一个源码级预览版本，仓库地址为 <https://github.com/Gece-Upag/SessionRecall>；尚未发布 npm 包，代码以 MIT 许可证发布。文中的路径与本机配置均为示例。

## 它解决什么问题

换会话、清空上下文、换模型之后，AI 往往知道「大概在做什么」，却答不出三件更关键的事：

- 当前状态停在哪一步，下一步是什么；
- 为什么做了这些决定，哪些方案已经被否决；
- 当时依据的是哪条原始记录、哪份文件、哪次工具输出。

聊天记录检索能找回零散句子，但不能稳定回答这三个问题。SessionRecall 的做法不是自动总结一切，而是把任务状态、资源版本和原始证据分开保存，再用一次显式交接把它们串起来。

## 它做什么

- 以「项目 + 任务」为单位登记工作区，任务状态独立保存。
- 保存七段任务草稿：`objective`、`done`、`decisions`、`identifiers`、`next`、`lessons`、`gaps`，并保留版本链。
- 交接时把源会话已经持久化的事件归档到本地，记录归档水位，供后续会话检索和回读。
- 新会话列出候选任务；首次绑定必须由用户本人确认，模型不能自行绑定。
- 支持关键词检索、按证据 ID 分层回读、资源清单、资源版本与软作废、项目规则提案。
- 支持标记化的教程资源：用户明确要求时由模型主动用 `tutorialOnly` 检索，默认搜索与清单不会带出教程。
- 支持 JSONL 导出/导入，便于备份和迁移。
- 源码仓库附带一个离线只读的 SQLite 查看器。

## 当前边界

- v1 只做显式保存、人工交接和显式绑定。**不会**自动摘要、自动交接或自动认领任务。
- 教程同样不是被动搜索：没有监听、自动匹配、跨项目共享或全局教程库；只有用户要求时，模型才会显式传 `tutorialOnly:true`。
- 语义检索、关系图、多模型调度、自动交接和专用前端不在当前范围内，属于后续阶段。
- 检索与回读按当前绑定的项目和任务授权，只覆盖该任务可访问的已归档证据与宿主可查询尾部；不是对本机全部历史的全盘读取。
- 宿主未捕获的数据、附件、以及没有配置外置根目录的超长工具结果，可能只能看到预览；交接会在必需原件缺失时失败并保留上次水位。
- 尚未发布，安装需要从源码本地构建；安装细节以当前 DSH 版本的本地插件流程为准。

## 仓库结构

```text
SessionRecall-engineering/
├─ src/                      # TypeScript 源码
│  ├─ core/                  # 草稿、证据 ID、摘要等核心模型
│  ├─ dsh-adapter/           # 工具注册、绑定与确认、交接、启动提示
│  └─ storage/               # SQLite 存储、schema、备份
├─ test/                     # node:test 测试
├─ codex-plugin/             # Codex 插件源：清单、技能、MCP stdio 适配器
├─ scripts/                  # 构建脚本、隔离宿主测试、只读查看器
├─ locale/                   # 中英文元数据
├─ package.json
├─ cordis.patch.yml          # Bundle 加载补丁
├─ icon.svg
└─ README.md
```

`dist/` 由 `npm run build` 生成，不入库；Codex 本地 marketplace 由 `npm run build:codex` 单独生成到 `dist/codex-marketplace/`，同样不入库。仓库只包含插件源码、测试与脚本；规划、调研与实测材料属于内部工作文档，不随仓库发布。

## 环境

- Node.js **>= 24**（构建脚本使用 Node 的类型擦除能力，不需要额外编译器）。
- DeepSeek Harness **`0.2.2-rc.5`**：已在 Windows Desktop 与 Headless 上验证。
- 命令示例使用 PowerShell；路径使用绝对路径。
- 查看器需要 Python **3.12+** 与 Tk。

## 构建与本地安装

```powershell
npm test              # 构建后运行测试
npm run build         # 只构建 DSH Bundle，产物在 dist/
npm run build:codex   # 只构建 Codex 本地 marketplace，产物在 dist/codex-marketplace/
```

**新克隆的仓库可以直接 `npm run build`。** 但如果已安装 profile 的插件目录是指向某个开发仓库的 Windows 目录联接（Junction），不要在这个仓库里直接构建给 Desktop 用：改源码或重新构建会直接影响已安装实例，直接启动 Desktop 还可能让个人数据库提前升级。请在另一个完整副本中测试和构建。

构建副本至少包含 `package.json`、`scripts/`、`src/`、`test/`；运行时还需要 `cordis.patch.yml`、`locale/`、`icon.svg`、`README.md`（`dist/` 由构建生成）。在 Desktop 的插件入口选择「本地新增」或「从本地目录选择」，指向**会长期保留**的构建目录，不要指向临时目录或会被清理的路径。安装或替换后重启 Desktop，然后在一个新会话调用：

```javascript
recall_status({})
```

核对返回：

- `bundleVersion`：当前包版本；
- `entry`：实际加载的 `dist/dsh-adapter/index.js` 绝对路径；
- `entrySha256`：入口文件的 SHA-256；
- `schemaVersion`：实际运行的 schema 版本（当前为 `6`）；
- `sqlite`、`observeSession`、`flush`、`persistence`：宿主能力是否就绪。

`entrySha256` 只覆盖入口文件本身。只改子模块且入口字节未变时摘要不会变化，因此它不能单独证明整包一致；需要整包校验时请对完整安装目录另行生成摘要。重启后再次核对，才能确认 Desktop 加载的是新构建。

## 在 Codex 中使用（本地插件）

仓库同时提供独立的 Codex MCP 入口：不依赖 DSH，不复制业务数据库，也不改动 DSH 的会话与工作流。插件与 DSH Bundle 共用同一个 `SESSIONRECALL_DATA_DIR`（默认 `%USERPROFILE%\.sessionrecall`）和 schema v6；已在共享库里归档的 DSH 证据可以在 Codex 中检索和回读。

### 1. 构建可移动的本地 marketplace

```powershell
npm run build:codex
# 产物：dist\codex-marketplace
#   .agents\plugins\marketplace.json
#   plugins\sessionrecall\.codex-plugin\plugin.json
#   plugins\sessionrecall\.mcp.json
#   plugins\sessionrecall\skills\sessionrecall\SKILL.md
#   plugins\sessionrecall\runtime\{server.js,admin.js,...}
```

整个 `dist\codex-marketplace` 可以复制到任意固定路径，路径含空格或中文也可用。构建是离线的，不需要网络、API key 或新增依赖；它只写 `dist\codex-marketplace`，不会改动 `dist/dsh-adapter` 等 DSH 产物。

### 2. 注册工作区（不需要安装 DSH）

Codex 侧只从受信 host 的进程 cwd 定位项目，没有“注册项目”工具。先在项目之外准备数据目录，再用插件自带的共享 admin 入口登记：

```powershell
$market = 'C:\path\to\sessionrecall-marketplace'   # 复制后的构建目录
$workspace = 'C:\path\to\demo-project'              # 必须是绝对路径
# 可选；默认 %USERPROFILE%\.sessionrecall。Codex 进程与管理命令必须使用同一个绝对目录。
$env:SESSIONRECALL_DATA_DIR = 'C:\path\to\sessionrecall-data'

node "$market\plugins\sessionrecall\runtime\admin.js" project-add demo-project $workspace
node "$market\plugins\sessionrecall\runtime\admin.js" task-add demo-project task-1
```

同一物理目录不能重复登记，数据目录必须位于项目之外。`admin.js` 与 `admin.cmd` 都随插件构建输出。

### 3. 安装本地 marketplace

使用 Codex 原生本地 marketplace（实测 `codex-cli 0.167.0-alpha.3.2`）：

```powershell
codex plugin marketplace add "$market"
codex plugin add sessionrecall@sessionrecall
codex plugin list --marketplace sessionrecall
```

- marketplace 名固定为 `sessionrecall`，插件名也是 `sessionrecall`；安装缓存位于 Codex home 的 `plugins\cache\sessionrecall\sessionrecall\<版本>`。
- 插件使用兼容清单 `.codex-plugin\plugin.json` + `.mcp.json`，由 Codex 以**线程工作区**为 cwd 启动 `node` 入口。入口脚本从 `CODEX_HOME`（未设置时回退 `%USERPROFILE%\.codex`）定位已安装运行时，同时接受 manifest 版本目录与 `local` 目录，不写死任何本机路径。
- 若移动了构建目录或更换 `CODEX_HOME`，重新执行 `marketplace add` / `plugin add`，然后重启 Codex。
- 在新会话确认 MCP 与技能可见：工具应列出 `recall_tasks`、`recall_bind`、`recall_resume`、`recall_save`、`recall_handoff`、`recall_search`、`recall_read`、`recall_expand`、`recall_relation_propose`、`recall_resource_save`；技能在 Codex 中显示为 `sessionrecall:sessionrecall`（插件名:技能名），也可以直接用自然语言让 Codex 使用 SessionRecall。

### 4. 启用与作用域

- 仓库级启用写在 `<repo>\.codex\config.toml`：`[plugins."sessionrecall@sessionrecall"] enabled = true`；用户级启用写在 `~/.codex/config.toml`。
- 工具只解析 Codex 进程 cwd 所属的已登记项目；`codex -C <dir>` 指定工作区时同样按该线程 cwd 解析（本机用 app-server 两个不同 cwd 的 thread 实测）。工具参数不接受 `projectId`、`cwd`、`sessionId`、`databasePath`。
- 一个 stdio 连接只允许一次显式 `recall_bind`，之后不能切换任务；换任务请开新 Codex 会话。
- adapter 连接 ID 是每个连接生成的随机 UUID，host 固定为 `codex-sessionrecall`；它不是真实 Codex conversation ID，也不是 DSH 会话。

### 5. 从 DSH 接续，或从新 Codex 会话恢复

- 共享库里已归档的 DSH 事件可以在 Codex 中 `recall_search` 检索、`recall_read` 按 ID 分页回读；范围严格限定在当前绑定的项目与任务。默认搜索与恢复不会展开教程正文。
- 新 Codex 会话：`recall_tasks` 查看候选 → 用户明确指定 `taskId` → `recall_bind` → `recall_resume` 读取状态；随后用上一版 `revisionId` 继续 `recall_save`。
- 保存或交接前，技能要求先列出本轮关键工具输出、报错和命令结果。待入库项先用 `recall_resource_save` 取得 `evidenceId`，再写入七段草稿的 `evidenceIds`。`recall_resource_save` 与 `recall_save` 的 `nextStep` 回执会提示核对；发现遗漏时补存资料并保存新修订，再用最新修订交接。
- 交接：`recall_handoff` 只索引“已保存修订 + 已入库证据”，不扫描聊天记录、不读取项目文件、不导出后续对话；返回的 `archivedThroughSeqExclusive` 为 `0`，表示该适配器没有归档新事件。
- Codex 与 DSH 共享 SQLite 和 schema v6，但绑定按 host 隔离，互不覆盖。

### 6. 教程资源

- 普通 `recall_search`、`recall_resume` 不返回教程正文；只有用户明确要求查阅已保存教程时，才传 `tutorialOnly:true`。
- 按已知 ID 读取教程需要 `recall_read` 的 `isTutorial:true`；没有明确的用户指令时先询问。
- 教程仍是普通任务资源：共用首行标记与八个 `##` 节的校验、版本链与作用域，不跨项目扩散。

### 7. 边界与卸载

- Codex 插件不提供注册项目、移库、跨项目或全局检索，也不读取项目外文件与本机完整聊天历史。
- 技能中的“先问用户”是操作约定，不是 DSH 那种可信用户消息证明；它本身不构成绑定、保存或读取的授权。
- 卸载：`codex plugin remove sessionrecall@sessionrecall`，需要时再 `codex plugin marketplace remove sessionrecall`。数据目录保留，草稿、资源与证据不会被删除。
- 若 MCP 启动报 `runtime not found`：确认已执行 `npm run build:codex` 并重新安装插件，检查 `CODEX_HOME`；必要时删除 Codex 插件缓存后重新 `plugin add`。

## 第一次使用

在一个独立示例工作区登记项目与任务（示例路径为泛用样例，不代表真实位置）：

```powershell
$workspace = 'C:\path\to\demo-project'
node .\dist\admin.js project-add demo-project $workspace
node .\dist\admin.js task-add demo-project task-1
```

也可以在目标工作区内用 `(Get-Location).Path` 传入当前目录。项目根必须是绝对路径，且不能包含 SessionRecall 数据目录；同一个物理目录不能被两个项目重复登记。

插件与管理命令默认使用当前用户目录下的 `.sessionrecall`（Windows 为 `%USERPROFILE%\.sessionrecall`）。需要切换时，用 `SESSIONRECALL_DATA_DIR` 为启动 DSH 和管理命令的进程设置**同一个绝对目录**。数据目录应放在登记的项目之外。

## 一次完整的接续

下面用任务 `task-1` 演示「保存 → 交接 → 新会话 → 检索 → 按 ID 读 → 继续」。代码块是工具调用形式，不是可直接解析的 JSON；`event:<base64url-id>`、`<recall_save 返回的 revisionId>` 等尖括号内容是占位符，必须替换为实际 ID。

### 1. 会话 A：首次绑定需要用户确认

在已登记的工作区新建会话 A。模型先调用：

```javascript
recall_resume({})
```

它只返回候选任务的 ID 和当前版本，不绑定、不读草稿。随后必须由用户选择：

- **原生选择（推荐）**：模型调用 `recall_resume({ "confirmSelection": true })`，省略 `taskId`。候选不超过 6 个时，宿主发出一个固定单选题，用户点选后完成绑定。候选更多或宿主没有用户问答服务时，按提示改用下面的文字指令。
- **文字指令**：用户单独发一行 `继续任务 task-1`（也接受 `resume task task-1`、`confirm task task-1`、`确认任务 task-1`）。模型随后调用 `recall_resume({ "taskId": "task-1" })`，省略 `confirmSelection`。两种选择参数互斥。

确认只在「本轮仍打开的 turn 中最新一条真实用户消息恰好是完整指令」时成立。只有一个候选、模型自己填的参数、引用指令的散文、历史消息或工具输出都不算确认。用户拒绝选择时，会话保持未绑定，也不会读取任何草稿或证据。

### 2. 保存当前状态

```javascript
recall_save({
  "expectedRevisionId": null,
  "requestId": "save-1",
  "draft": {
    "objective": "让新会话能接续登录模块的重构",
    "done": "拆分认证中间件，补了 3 个单测",
    "decisions": "旧接口保留一个版本，先兼容再删除",
    "identifiers": "src/auth/middleware.ts；task-1；分支 feature/auth",
    "next": "迁移 /login 路由并运行 npm test",
    "lessons": "旧测试依赖固定时间，需要先改夹具",
    "gaps": "刷新 token 的并发场景尚未覆盖",
    "evidenceIds": ["event:<base64url-id>"]
  }
})
```

首次保存的版本字段是 `null`。之后每次保存都传上一次返回的 `revisionId` 作为 `expectedRevisionId`，形成版本链；版本冲突时先重新读取当前状态，再合并保存。`requestId` 用于幂等重试：同一请求 ID 与相同参数重试返回同一结果，参数变化会报冲突。

### 3. 交接

```javascript
recall_handoff({
  "expectedRevisionId": "<recall_save 返回的 revisionId>",
  "requestId": "handoff-1",
  "evidenceIds": ["event:<base64url-id>"]
})
```

交接前必须先保存当前版本。它会把源会话已持久化的事件归档，返回 `archivedThroughSeqExclusive` 作为归档排他上界：上界之后的收据和事件仍由宿主继续记录，可在后续检查点补齐。宿主没有持久化监听器参与时，交接返回可重试错误，不会推进水位。

交接状态与触发：

- schema v5 的 `handoff_attempts` 持久记录每次交接的 request ID、期望/实际修订、阶段（started/completed/failed）、切点、是否可恢复和错误；失败不会覆盖已完成的收据，水位与收据仍在同一事务内提交。
- DSH 支持默认关闭的 `on-save` 触发：`SESSIONRECALL_HANDOFF_TRIGGER=on-save` 时，仅在保存成功、当前修订仍匹配、且未归档事件数不超过 `SESSIONRECALL_HANDOFF_BUDGET_EVENTS`（默认 100）时尝试自动交接；失败只写入交接状态，不影响保存结果。默认 `off`。
- Codex 宿主只有手动交接，不提供自动触发；两端可通过 `recall_handoff_status` 查看最近一次尝试与本机能力，CLI 可用 `handoff-status <project> <task>` 查看。

### 3.1 并行任务分派（操作员显式）

```powershell
node .\dist\admin.js dispatch-create demo-project dispatch-1 .\dispatch.json
node .\dist\admin.js dispatch-list demo-project - all
node .\dist\admin.js dispatch-update demo-project 'dispatch:<uuid>' queued running "started"
node .\dist\admin.js dispatch-update demo-project 'dispatch:<uuid>' running failed - "model unavailable"
node .\dist\admin.js dispatch-model demo-project 'dispatch:<uuid>' other-model reviewer
node .\dist\admin.js dispatch-fallback demo-project 'dispatch:<uuid>'
```

```json
{ "items": [
  { "task": "task-1", "role": "implementer", "model": "model-a", "fallbackModel": "model-b" },
  { "task": "task-2", "role": "reviewer", "model": "model-c" }
] }
```

`schema v6` 的 `task_dispatches`/`dispatch_batches` 只持久化意图、来源、角色、模型、状态与汇总；任务必须已经存在且属于同一项目，不会自动创建任务、启动代理或调度模型。创建批次以 request ID 幂等（同一 request ID + 相同内容返回原批）；状态更新用期望状态做乐观并发检查，`failed` 可用回退模型回到 `queued`。DSH/Codex 的能力声明均为 `parallelTasks: "manual-metadata-only"`，需要人工接续；不假装存在真实并行调度。

### 4. 会话 B：确认并读取状态

在同一项目新建会话 B，先 `recall_resume({})` 查看候选，由用户用原生选择或单独一行 `继续任务 task-1` 确认，然后：

```javascript
recall_resume({ "taskId": "task-1", "includeHotSlice": true })
```

返回值包含任务状态、当前版本、最近一次交接和项目规则。`includeHotSlice` 会按草稿与上次交接引用的证据 ID，在 2000 字符预算内附带短片段；没有可用证据时返回 `hotSliceStatus`（`empty`/`partial`/`ready`），并给出原因和下一步动作，不会从草稿文字猜造证据。

热切片规则：

- 当前草稿显式 `evidenceIds` 永远排在上次交接引用之前；每组内按 Next/Gaps 关键词相关性稳定排序。
- 引用不足时，可从最近一次成功交接的已归档工具调用/结果（含错误现场）确定性补充最多 2 条。每条带 `source`（`draft`/`handoff`/`archive`）、`origin.digest`/`sessionId`/`seq`、`textOffset` 和 `historical:true`，并提示这是历史摘录，不是当前工作区。
- 当前草稿比交接新时返回 `staleHandoff:true` 和说明；撤回/被替代/派生/仅预览/教程/跨任务证据不会进入热切片。
- `includeGapChecks:true` 会额外返回有界 `gapChecks`：解析七段稿的 Gaps，逐项给出 `recall_read` 候选（Resource 带 `layer:"L2"`，外置原件带 `view:"original"`）或 `no-hit`；当前 revision 不会被当作查证证据，所有条目都带 `requiresCurrentWorkspace:true`。它只读存档，不读取磁盘文件；宿主必须自己检查当前文件并与历史证据对比后才能声称已验证。

### 5. 检索与按 ID 读

```javascript
recall_search({ "query": "314159", "sourceType": "tool-result" })
```

`recall_search` 默认把资源正文和真实工具结果排在聊天提及与草稿之前，最多返回 10 条；`limited` 表示还有未返回的匹配，`unavailableHostSessions` 表示有宿主会话未能查询。`sourceType` 可选值为 `resource`、`tool-result`、`tool-call`、`chat-message`、`draft`。`tutorialOnly:true` 是教程专用开关，只查活动教程资源，详见下文「教程资源（用户要求时主动检索）」。

### 5.0 语义与混合检索（显式启用）

默认仍是纯关键词模式。只有操作者/代理显式调用索引或传入 `mode` 时才访问本地 embedding 服务：

```javascript
recall_semantic_index({ "evidenceIds": ["resource:<uuid>", "event:<...>"] })
recall_search({ "query": "连接池超时的排查思路", "mode": "hybrid" })
```

配置（DSH/Codex 进程环境）：

- `SESSIONRECALL_EMBEDDING_URL`：OpenAI 兼容 `/v1/embeddings` 的绝对 URL；默认只允许 loopback（`127.0.0.1`/`localhost`/`::1`），拒绝 URL 凭据并禁用重定向。
- `SESSIONRECALL_EMBEDDING_MODEL`：模型名；`SESSIONRECALL_EMBEDDING_SIGNATURE` 可覆盖签名（默认 `模型@origin`）。
- `SESSIONRECALL_EMBEDDING_API_KEY` 可选；`SESSIONRECALL_EMBEDDING_TIMEOUT_MS` 默认 15000；`SESSIONRECALL_EMBEDDING_BATCH` 默认 16、最大 64。
- 允许非 loopback 必须显式设置 `SESSIONRECALL_EMBEDDING_ALLOW_REMOTE=1`，表示接受把选段/查询发送到该端点。

语义索引按任务作用域保存 `project/task/evidence_id/signature`，向量是派生数据：不写入 JSONL 逻辑备份，换模型/端点后需重新显式索引。索引前核对证据摘要、活动状态和任务作用域；撤回/被替代/教程/派生/仅预览/项目共享资源会被拒绝。`semantic` 返回余弦候选；`hybrid` 把归档关键词结果与语义结果做 RRF 融合（每路最多 20 条，最终最多 10 条），默认关键词路径不变。缺少配置或服务失败会返回明确错误，不会静默回退成假语义结果。

拿到证据 ID 后回读：

```javascript
recall_read({ "evidenceId": "event:<base64url-id>" })
```

- 事件和版本默认按 L2 读取，按 UTF-8 字节分页，单页不超过 8 KiB；
- `next` 是下一页偏移，`hasMore` 表示是否还有后续；
- `sha256` 用于校对重组结果；
- 资源默认返回 L0 摘要（标题、类型、大小、`sha256`、提取式前缀），`layer:"L1"` 返回有界段落概览，`layer:"L2"` 返回分页正文；
- `view:"event"` 读取原始事件视图，`view:"original"` 只用于已经核验的外置原件；
- L0/L1 只适用于资源，且不能与 `offset`/`view` 同时使用。

### 5.1 关系扩展

拿到一个确定的证据 ID 后，可以沿**已由操作者批准**的关系做有界扩展：

```javascript
recall_expand({ "evidenceId": "resource:<uuid>", "maxDepth": 2, "limit": 10 })
```

默认 1 跳、最多 2 跳；默认 5 条、最多 10 条；每个节点最多检查 20 条边，单次最多 100 条。端点、每跳的支撑证据和引文必须仍然有效，失效节点不能作为中转。结果按跳数、语义明确程度和稳定 ID 排序；`contradicts` 边会返回 `conflict:true`，但不会继续扩展。每跳带 `relationId`、方向、理由和 `refs`（证据 ID + 精确原文引用）；整个 UTF-8 JSON 响应超过 8 KiB 时按整条候选裁剪，并返回 `truncated`、`truncationReason`（`limit`/`edge-budget`/`byte-budget`）和 `dropped`。`exploredDepth` 说明实际探索到第几层。

### 6. 继续工作

按回读的证据继续，再以当前版本为基线保存下一版。`recall_resume` 的 `handoffIsStale` 为 `true` 时说明交接之后草稿又变过，需要重新交接。

## 十一个 recall 工具

插件只在 DSH 会话内注册这 11 个工具。`recall_status` 与 `recall_resume` 负责就绪检查和绑定；其余 9 个工具都要求当前会话已经绑定任务。

| 工具 | 作用 | 常用调用 |
| --- | --- | --- |
| `recall_status` | 检查宿主、存储和已加载 Bundle 是否就绪 | `recall_status({})` |
| `recall_resume` | 列出候选任务，或绑定并读取状态。`taskId` 与 `confirmSelection` 互斥；`includeHotSlice`/`includeGapChecks` 显式开启热切片与 Gaps 查证清单 | `recall_resume({})`、`recall_resume({ "confirmSelection": true })`、`recall_resume({ "taskId": "task-1", "includeHotSlice": true, "includeGapChecks": true })` |
| `recall_save` | 用七段草稿保存任务状态 | `recall_save({ "expectedRevisionId": null, "draft": { ... }, "requestId": "save-1" })` |
| `recall_handoff` | 归档源会话，供其他会话接手 | `recall_handoff({ "expectedRevisionId": "<rev>", "evidenceIds": ["event:..."], "requestId": "handoff-1" })` |
| `recall_search` | 在当前任务证据中按关键词检索；`tutorialOnly:true` 只查教程 | `recall_search({ "query": "token", "sourceType": "tool-result" })`、`recall_search({ "query": "端口占用", "tutorialOnly": true })` |
| `recall_read` | 按证据 ID 分层读取或分页 | `recall_read({ "evidenceId": "resource:<uuid>", "layer": "L1" })` |
| `recall_expand` | 沿已批准关系做有界扩展；冲突边只提示、不继续 | `recall_expand({ "evidenceId": "resource:<uuid>", "maxDepth": 2 })` |
| `recall_relation_propose` | 提交关系提案，等待操作者在 CLI 审批；待审关系不参与扩展 | `recall_relation_propose({ "requestId": "rel-1", "proposals": [{ "source": "resource:a", "target": "resource:b", "type": "implements", "reason": "...", "citations": [{ "evidenceId": "resource:a", "quote": "..." }] }] })` |
| `recall_resource_list` | 列出当前任务可见的活动资源，不返回正文；`tutorialOnly:true` 只列教程 | `recall_resource_list({ "limit": 20, "offset": 0 })`、`recall_resource_list({ "tutorialOnly": true })` |
| `recall_resource_save` | 追加资源，可指定父版本形成不可变版本链；教程按 Markdown 模板校验 | `recall_resource_save({ "label": "接口约定", "body": "...", "parent": null, "requestId": "res-1" })` |
| `recall_propose_rule` | 提交项目规则草案，等待人工批准 | `recall_propose_rule({ "expectedRevisionId": null, "body": "所有迁移必须先写回滚脚本" })` |

补充约束：

- `expectedRevisionId` 在 `recall_save` 中可为 `null`（首次）或上一次的版本 ID；`recall_handoff` 中必填。
- `evidenceIds` 最多 16 个；不要引用 `recall_search`/`recall_read` 的结果本身，要引用它们指向的来源。
- `recall_resource_save` 的 `parent` 必须是本任务的活动资源；一个旧版本只能有一个后继。同文会标记 `possibleDuplicateOf` 但两条都保留。
- 教程正文必须带首行标记和八个必填节；教程父版本的后继必须仍是教程，普通父版本的后继不能加标记。要整理旧资料，另存一条不带 `parent` 的新教程。
- `tutorialOnly:true` 只能与省略的 `sourceType` 或 `sourceType:"resource"` 组合，且不能带 `sessionId`；默认搜索与清单不返回教程。
- `recall_propose_rule` 只是提案，操作者需用 `rule-show` 核对正文摘要，再用 `rule-approve` 批准。
- `recall_relation_propose` 同样只是提案：AI 两端都不能审批，只有 CLI 的 `relation-review` + `relation-approve` 能让关系生效；审批前 `recall_expand` 看不到它。

## 项目级与任务级边界

- **项目**对应一个已登记的工作区根目录，任务属于项目。
- **任务级资源**只对绑定该任务的会话可见；**项目级资源**（CLI 中任务参数写 `-`）对整个项目可见。
- 一个会话同一时间只绑定一个任务。已绑定到其他任务时，读取、保存、交接和资源写入都会被拒绝；当前会话的绑定不能改写，换任务需要新会话。
- 跨任务引用会被核验并拒绝：`sourceEvidenceId`、`parent`、草稿的 `evidenceIds` 都按当前绑定的项目和任务校验。
- 作废是软删除，只设置 `withdrawnAt`/`withdrawnBy`。默认搜索和清单只返回活动版本；已知旧 ID 仍可按权限回读，并标出 `active`、`superseded` 或 `withdrawn`。

管理命令（PowerShell 中 `<uuid>`、`<proposal-id>` 等尖括号占位必须加引号，否则会被当成重定向）：

```powershell
node .\dist\admin.js resource-add demo-project task-1 "接口约定" .\source.md
node .\dist\admin.js resource-withdraw demo-project task-1 'resource:<uuid>'
node .\dist\admin.js project-save demo-project - .\draft.json
node .\dist\admin.js rule-show '<proposal-id>'
node .\dist\admin.js rule-approve '<proposal-id>' '<body-sha256>'
node .\dist\admin.js relation-propose demo-project task-1 .\relations.json
node .\dist\admin.js relation-review demo-project task-1 'batch:<uuid>'
node .\dist\admin.js relation-approve demo-project task-1 'batch:<uuid>' '<review-digest>'
node .\dist\admin.js relation-reject demo-project task-1 'batch:<uuid>' '<review-digest>' "理由"
node .\dist\admin.js relation-withdraw demo-project task-1 'relation:<uuid>'
node .\dist\admin.js legacy-resource-plan .\legacy-selection.json .\legacy-batch.json
node .\dist\admin.js legacy-resource-apply .\legacy-batch.json
```

## 关系联想与提案

关系只存在一张 `relations` 表里，作用域严格等于绑定任务。提案文件是
`{ "requestId": "...", "proposals": [{ "source", "target", "type", "reason", "citations": [{ "evidenceId", "quote" }] }] }`；
`type` 取 `implements`、`derived_from`、`contradicts`、`related_to`，对称边会规范化端点顺序。

- 端点与引文只接受同项目同任务的活动非教程 Resource、任务草稿修订或完整可读归档事件；项目级资源、其他任务、预览节点、派生结果和已作废/被替代版本都会被拒绝。引文必须能在原文里精确找到：归档事件核对 `external-original` 原件，草稿同时接受回读的 JSON 字节和未转义的字段文本。
- 同一 `requestId` 重试返回原结果；已有待确认或已生效的同一条边返回已有记录，不会重复建边。与已拒绝记录完全相同的提案会复用那条拒绝记录并标记 `previouslyRejected`，只有内容不同才会重新进入队列。
- `relation-review` 显示端点、方向、理由、原文引用、批号和审阅摘要，并给出可直接执行的 approve/reject 命令。摘要绑定所选 ID 集合与每行内容；确认时在同一个写事务里复核摘要、行摘要、端点状态和引文，任一项变化整批拒绝写入。
- 拒绝不要求端点仍然有效，已失效候选也能记录决定；撤回只针对已生效关系，保留审批与撤回审计。
- Codex 与 DSH 都只注册 `recall_relation_propose` 和 `recall_expand`，绑定后调用同一个 MemoryStore 实现；任一端提交的提案在 CLI 批准后，另一端下一次 `recall_expand` 即可发现并按 ID 回读。`recall_expand` 的跳数、条数、边数、方向和 8 KiB 预算见上文「5.1 关系扩展」。

## 旧会话片段批量导入

旧会话关闭后，可以用操作者命令把导出文件中的行段导入指定任务，生成普通 Resource；不触碰交接水位、会话绑定和草稿。

```powershell
node .\dist\admin.js legacy-resource-plan .\selection.json .\batch.json
node .\dist\admin.js legacy-resource-apply .\batch.json
```

```json
{
  "projectId": "demo-project",
  "taskId": "task-1",
  "sources": [{
    "path": "C:\\path\\to\\session.md",
    "label": "旧会话 A",
    "session": "optional-session-id",
    "segments": [
      { "startLine": 10, "endLine": 25, "label": "可选片段名", "eventStart": 100, "eventEnd": 120 }
    ]
  }]
}
```

- 行号是 1-based，首尾都包含。只支持 UTF-8 文本/Markdown；文件开头一个 UTF-8 BOM 会被剥离，段内出现的 U+FEFF 保留。
- 支持 LF 与 CRLF：正文取首行行首到末行行尾之间的原始字节，段内换行符原样保留，末行之后的换行符不计入正文。批次里的 `startByte`/`endByte` 相对于剥离开头 BOM 后的内容。
- `plan` 只读目标库（v1/v2 也能预览，不迁移、不建库），并独占创建 `batch.json`；不会覆盖 selection、源文件或已有批次。批次只保存有界预览（首末行各最多 160 字符）、来源/片段摘要、行列/字节位置、可选会话/事件定位和重复提示。
- `apply` 要求目标库已是当前 schema；v1/v2 会明确拒绝并提示先单独授权迁移。它会重验批次摘要、源文件摘要、行数、每段字节数/摘要/预览；全部通过后才在一个事务中插入 Resource 和批次收据。
- 正文保持选段原样。Resource 标签至少包含来源标签和 `L<start>-L<end>`；`sourceSession` 保存可选会话，`sourceEvidenceId` 保存 `legacy:<source-sha256>:L<start>-L<end>:<segment-sha256>[:session=…][:event=a-b]` 审计串；正式入库的 Resource 不写入本机绝对路径。
- 同一批次重试直接返回原 `resource:` ID，即使源文件已经删除；并发重试由写事务内的收据检查避免重复。
- 限界：单批最多 20 个来源、100 段；单文件 ≤128 MiB 且 ≤200 万行；单批选段总量 ≤32 MiB；每段 ≤16 MiB。超限整批停止。导错可用 `resource-withdraw` 软作废。
- 两个新命令必须显式设置绝对 `SESSIONRECALL_DATA_DIR`，否则拒绝执行，避免误用默认日常库。

## 教程资源（用户要求时主动检索）

教程仍是普通 Resource：同一个项目/任务授权、同一张表、同一条版本与作废链路，不新增库字段，也不改变 SQLite schema。区别只有正文格式和检索开关。

### 正文模板

正文是 UTF-8 Markdown，首行必须精确为：

```markdown
<!-- sessionrecall:tutorial:v1 -->
```

首行标记就是类型判别；正文别处出现同一串不算教程，未标记的旧资源也不会被自动升级。标记之后必须有八个二级节，每节只出现一次且正文非空。围栏代码块里的 `## 标题` 按代码内容处理，不会被当成真实节标题。

| 节 | 要求 |
| --- | --- |
| `## 类型` | 仅一行：`工具问题`、`用户习惯` 或 `项目流程` |
| `## 适用范围` | 项目、任务或环境边界 |
| `## 关键词` | 用户可能用来查教程的词 |
| `## 何时使用` | 触发条件 |
| `## 操作步骤` | 可执行步骤，可以含代码示例 |
| `## 验证方式` | 如何确认有效；写入最后一次验证日期，没复测要明确注明 |
| `## 例外或停止条件` | 何时停止并交回用户 |
| `## 来源` | 工具证据 ID、会话或操作者 |

可直接复制的合成例子（**尚未实机复测**，仅演示格式；日期与结论按实际环境填写）：

```markdown
<!-- sessionrecall:tutorial:v1 -->
# 本地端口占用排查

## 类型
工具问题

## 适用范围
本项目的本地开发服务，不适用于生产环境。

## 关键词
端口占用, EADDRINUSE, 本地服务

## 何时使用
用户明确要求查这个错误的已存解决办法，且启动日志出现 EADDRINUSE。

## 操作步骤
1. 运行 `netstat -ano | findstr :3000` 找到 PID。
2. 核对 PID 对应的进程，先请用户确认，再结束该进程。
3. 重新启动服务。

## 验证方式
示例尚未实机复测；首次使用前请在当前环境确认服务能重新启动且端口可连接，并补写实际验证日期。

## 例外或停止条件
PID 属于其他用户或系统服务时停止，交回用户确认。

## 来源
合成示例；本次会话的工具输出。
```

### 保存、检索与回读

- 保存用 `recall_resource_save`；操作者用 `resource-add`。两条链路共用同一个 Store 写入入口和同一套模板校验。
- 用户明确要求“查教程”或“查这个问题的已存解决办法”时，模型才传 `tutorialOnly:true`。教程内容是参考资料，当前用户指令优先。
- `tutorialOnly:true` 只返回当前任务和项目级的活动教程，不返回普通资源或宿主事件；`sourceType` 只能省略或写 `resource`，与 `sessionId` 组合会报错。
- `recall_resource_list` 的 `tutorialOnly:true` 用同一过滤分页，`total` 与分页结果一致。
- 缺省或 `tutorialOnly:false` 的搜索和清单不返回教程；未标记的原有资源行为不变。
- 已知证据 ID 仍可用 `recall_read` 按 L0/L1/L2 回读；`recall_resume` 的 `hotSlice` 不展开教程正文，引用只用于定位，需要时再按 ID 回读。
- 版本链保持标记一致：教程父版本的后继也必须是教程，普通父版本的后继不能突然加标记。要把普通资料整理成教程，另存一条新的教程资源（不传 `parent`）。
- 教程的作废、被替代和跨任务/跨项目拒绝与普通资源相同。

```javascript
recall_resource_save({ "label": "本地端口占用排查", "body": "<完整教程 Markdown>", "requestId": "tutorial-1" })
recall_search({ "query": "端口占用", "tutorialOnly": true })
recall_resource_list({ "tutorialOnly": true, "limit": 20, "offset": 0 })
recall_read({ "evidenceId": "resource:<uuid>", "layer": "L1" })
```

命令行录入与既有新增/作废一致；项目级把任务参数写 `-`：

```powershell
node .\dist\admin.js resource-add demo-project - "本地端口占用排查" .\tutorial.md
node .\dist\admin.js resource-add demo-project task-1 "任务教程" .\tutorial.md
node .\dist\admin.js resource-withdraw demo-project - 'resource:<uuid>'
```

## 历史数据：v1、v2 与 v3

- **v1** 只有基础资源表；**v2** 增加了写入者、来源会话、来源证据、父版本、作废信息和重复标记，并支持不可变版本链；**v3** 只新增一张 `relations` 表，不改动既有表。
- 当前 `schemaVersion` 为 `6`。首次打开旧库时在单个事务内逐级升级：v1→v2 resource、v2→v3 relations、v3→v4 embeddings、v4→v5 handoff_attempts、v5→v6 task_dispatches；资源 ID、正文、草稿、交接引用和归档水位保持不变，失败整体回滚。语义向量是派生索引，不进入 JSONL 备份。
- v1–v5 JSONL 都可导入；v1/v2 备份不得包含关系行。v3 备份会校验关系摘要，并要求端点与引文在同一任务中存在（允许已撤回或被替代的历史）。升级前请先备份数据库和已有 JSONL。

## 数据目录（默认与覆盖）

- 默认：`%USERPROFILE%\.sessionrecall`（非 Windows 为 `~/.sessionrecall`）。
- 覆盖：`SESSIONRECALL_DATA_DIR`，必须是**绝对路径**，并让启动 DSH 的进程和管理命令使用同一个值。
- 移动或迁移数据库前，先停止所有会访问它的 DSH 进程和查看器。优先用受控位置的 JSONL 导出，再导入到新的空数据目录；也可以停止后复制整个数据目录，或对 SQLite 做一致快照。SQLite 是二进制文件，运行中的 `-wal`/`-shm` 属于活动状态，不要只手工搬主文件。
- Windows 上可以把数据目录放到其他磁盘（示例：`C:\path\to\sessionrecall-data`），移动完成后同步修改环境变量。
- `SESSIONRECALL_HOST_STORE_ID` 用于给不同的 DSH 日志存储指定稳定名称，默认根据 `DSH_HOME` 计算。
- `SESSIONRECALL_SPILL_ROOT` 指定 DSH `spill-local` 的外置根目录，用于归档被宿主外置的超长工具结果。

## 原始事件不是全盘读取

SessionRecall 不直接遍历所有会话日志。它只处理：

- 当前绑定项目和任务下、已归档水位以内的事件；
- 交接时对活会话做一次固定观察，归档到 `cursor + 1` 的排他上界；
- 宿主尚未归档的尾部，通过会话查询接口按任务授权检索，并校验归档摘要。

继承事件必须能对上本任务的已验证归档，否则交接失败。归档之外的数据需要回到原来源核对；附件和宿主从未捕获的内容不在归档范围内。

旧会话只涉及一个任务时，可以在恢复原会话后确认任务、保存草稿，再执行首次交接。当前首次交接会归档宿主可见的连续前缀。混有其他项目内容的旧会话可以从导出文件选取目标片段，用 `resource-add` 存为指定任务的 Resource。`import` 管理命令用于恢复 SessionRecall 自身导出的备份。

## 在线 SQLite 与备份（JSONL 是明文）

数据库使用 WAL 模式与 `synchronous=FULL`，忙等 5 秒。运行中可能同时存在 `memory.sqlite`、`memory.sqlite-wal`、`memory.sqlite-shm`；只复制主文件可能丢最新事务；需要搬动数据库时先停止 DSH 和查看器，或改用下面的导出。

**导出（当前库）：**

```powershell
$backup = 'C:\path\to\backups\sessionrecall-backup.jsonl'   # 仓库外的受控目录
node .\dist\admin.js export $backup
```

**导入（必须指向新的空数据目录）：**

```powershell
# 只对当前 PowerShell 及其子进程生效；换成恢复目录的绝对路径
$env:SESSIONRECALL_DATA_DIR = 'C:\path\to\sessionrecall-restored'
$backup = 'C:\path\to\backups\sessionrecall-backup.jsonl'
node .\dist\admin.js import $backup
```

不要把 `import` 指回原库或任何已有数据的目录：导入要求目标存储为空，否则会直接失败。要让目标 DSH 使用恢复后的库，用同一个绝对路径为该 DSH 进程设置 `SESSIONRECALL_DATA_DIR`（例如在启动脚本、服务配置或会话环境中注入），确保管理命令和 DSH 看到的是同一个目录。

- SQLite 数据库是二进制文件；JSONL 是明文文本，可能包含完整会话内容、任务草稿、资源正文和工具输出。
- 导出文件是 JSONL：首行是格式与 `schemaVersion` 头，中间逐行是表记录（含 handoff_attempts、task_dispatches、dispatch_batches），末行是行数与 SHA-256 清单；语义向量属于派生索引，不导出。
- 导入要求目标存储为空，并会校验每行的证据 ID、摘要、规则提案摘要，以及关系摘要和关系端点/引文的任务作用域。
- 语义向量是派生索引，不写入 JSONL 备份；恢复后按需用 `recall_semantic_index` 重建。v1–v5 备份仍可导入当前 schema。
- 备份 v1 或 v2 库时，先用生成该库的旧版管理命令导出，或在停止 DSH/查看器后做 SQLite 一致快照；不要用新版 CLI 先打开它，否则打开时会升级为 v3。
- 把备份保存在受控的本地目录，不要放在仓库根目录，也不要提交到 Git 或上传到公共位置。

## 工作区与 Git 隐私

- 数据目录必须在登记的项目之外；把数据目录放进项目会被 `project-add` 拒绝。
- 仓库的 `.gitignore` 忽略 `dist/`、`node_modules/`、本机运行痕迹和 Python `__pycache__`；规划、调研与实测材料不在仓库中。
- 归档可能包含完整会话内容。备份、导出的 JSONL 和实验数据都应放在仓库外。
- 公开文档、截图和 issue 中不要写入真实用户目录、私有项目名或会话内容。

## 记忆查看器

源码仓库附带一个离线只读查看器，用于在命令行之外浏览本地数据库：

```powershell
python -B scripts/memory-viewer.py
python -B scripts/memory-viewer.py --db C:\path\to\sessionrecall-data\memory.sqlite
```

- 需要 Python 3.12+ 和 Tk（已在 Python 3.12 上验证）。
- 直接读取 SQLite v1–v6，只读、离线，不启动 DSH；可在 GUI 中选择或切换数据库文件，无效路径不会创建新文件。
- v3+ 库可在「关系」列表查看端点、方向、状态、理由和引用出处；待审关系显示批号并给出 `relation-review` / `relation-approve` 的复制命令。查看器本身不写库，审批仍走 CLI。v4 `embeddings` 与 v5 `handoff_attempts` 会被识别但不渲染向量。
- 可浏览任务草稿、项目规则、资源及其版本历史/作废状态、交接记录、归档证据和关系；列表与正文分页显示，中文与表情正常。
- 已在 Python 3.12 上验收：v1–v5 库、GUI 选库/切库、无效路径、中文/表情、列表/正文分页、资源历史/作废、长外置结果完整分页、16,500,015 字节资源、运行中 WAL 可读，以及只读打开前后主库与 WAL 摘要不变。
- 它是源码仓库附带程序，不随 Bundle 安装到 DSH profile。

## 本地管理 MVP（回环 Web）

源码仓库附带一个手动启动、零依赖的本地管理服务，用于在 Tk 之外浏览同一个数据库，并完成资源的创建、修订与软撤回：

```powershell
node .\dist\management\server.js --database 'C:\path\to\sessionrecall-data\memory.sqlite'
# 或
npm run management -- --database 'C:\path\to\sessionrecall-data\memory.sqlite'
```

- 启动后打印一行 JSON 和带 `#token=…` 的回环 URL。页面读取令牌后立即用 `history.replaceState` 清掉地址栏 hash，并只把令牌放进当前标签页的 `sessionStorage`（同标签页刷新可用，关闭标签页即清除）；令牌不会进入查询参数或 HTML，API 返回 401 时也会清除。
- `--database` 必须显式给出已存在的绝对路径。缺失、文件不存在、文件名不是 `memory.sqlite`、schema 不在 v1–v6 或缺少对应表时进程直接失败；不会创建文件、不会迁移，也没有默认库回退。写入使用共享的 existing-current-only 入口（`MemoryStore.openExistingCurrent`）：以 SQLite URI `mode=rw` 打开现有文件（缺失即失败），在同一写连接上先检查 `user_version`、当前 schema 的表/列和路径身份，之后才设置 WAL；被替换或降级的文件会被拒绝。
- 只绑定 `127.0.0.1`。每个请求都校验 `Host` 必须是本机同端口的 `127.0.0.1`/`localhost`；数据 API 要求启动令牌（常量时间比较）。GET 的 `Origin` 若存在必须是同一个回环源；POST 必须提供与本次 `Host` 完全一致的 `Origin`（同一主机名与端口），缺失或不一致都会被拒绝。
- 请求体、URL 长度、分页大小、正文分页、差异计算与并发数都有硬上限；SQL 全部是参数化常量语句，不拼接用户输入；服务不调用 shell，页面只用 DOM 文本节点渲染，并带 CSP、`nosniff`、`no-referrer`、禁止 iframe。
- 认证前的 HTML 外壳不包含真实的数据库路径、schema、项目或任务，只显示占位符；启动令牌通过 `/api/session` 认证成功后，顶部横幅才填入真实数据库路径、schema 版本、项目与任务。可浏览 scope 内项目/任务、资源列表与完整正文分页（含 writer/来源会话/父版本/后继/作废状态）、草稿完整历史与高亮字段差异、资源与归档证据检索、最新交接、关系（方向、端点、引用原文是否仍可核验）以及 global/project 规则与版本差异。
- 资源写入只针对显式选中的现有 v6 库，且限定在任务范围：创建资源、基于父版本创建不可变修订（提交前显示父版本 ID 与 SHA-256；父版本变化、已有后继或已作废都会拒绝）、软撤回（只写 `withdrawn_at/withdrawn_by`）。写入全部经由现有 `MemoryStore.addResource/saveResource/withdrawResource`，writer 记录为当前 OS 用户名（与 CLI `resource-add` 一致），不再使用共享占位值。
- v1–v5 库可以只读浏览；写入请求返回 409，且不会升级 schema。项目级资源（task 为空）仍可查看，但写入入口只提供任务级资源；项目级资源继续用 CLI `resource-add <project> -`。
- 项目主稿（task 为空的 revision）没有单独的 Web 历史页；它的正文仍可通过证据检索或 Tk 查看器读取。管理服务的草稿历史与差异按任务范围展示。
- 关系与规则审批没有 Web 路由。页面只显示 `relation-review`、`relation-approve`、`rule-show`、`rule-approve` 等现有 CLI 命令与摘要，审批必须复制到命令行执行。
- 测试：`npm test` 已包含 `test/management.test.mjs`；也可单独运行 `npm run test:management`。覆盖 scoping、完整正文分页、资源生命周期与冲突、无效路径、existing-only 入口在缺失/旧 schema 下不创建不迁移、运行中被替换为旧库后的写入拒绝、v1–v5 只读、回环 Host/Origin（含 POST Origin 与 Host 精确匹配）、启动令牌、请求上限、认证前外壳不含数据库元数据以及缺失的 Web 审批路由。
- Tk 查看器（`scripts/memory-viewer.py`）与 Agent 工具不受影响，仍与 Web 管理共用同一个数据库文件。

## 常见排错

| 现象 | 处理 |
| --- | --- |
| `recall_status` 的 `entry` 不是 `dist/dsh-adapter/index.js`，或版本对不上 | 重新构建并替换安装目录中的 `dist/`，重启 Desktop 后再核对 `bundleVersion`、`schemaVersion`、`entry` |
| `Session workspace has no unambiguous SessionRecall project registration` | 当前工作目录不是已登记项目根，或落在多个登记的根之间；用绝对路径重新 `project-add`，并在项目内启动会话 |
| `Project must be a directory and must not contain SessionRecall data` | 工作区路径不存在，或数据目录被放进了项目；把数据目录移到项目外 |
| 首次绑定被拒绝 | 只有一个候选、模型自填 `taskId`、散文或历史消息都不算确认；改用 `confirmSelection: true`，或让用户单独发一行 `继续任务 task-1` |
| `This Session is bound to a different task` | 当前会话已绑定其他任务；当前会话的绑定不能改写，请在同一任务的新会话中操作 |
| `Save the current revision before starting a handoff` | 先保存当前版本，再把返回的 `revisionId` 传给 `recall_handoff` |
| `No durability listener participated; handoff is retryable` | 宿主未完成持久化，沿用原 `requestId` 重试 |
| 交接报告外置原件缺失或 `preview-only` | 配置 DSH 的 `spill-local` 根目录，并给 DSH 进程设置同一个绝对 `SESSIONRECALL_SPILL_ROOT` |
| 版本冲突 | 先 `recall_resume` 读取当前版本，合并后再以新版本保存 |
| 资源 L0/L1 报错 | L0/L1 只适用于资源，且不能与 `offset`/`view` 组合 |
| 备份导入失败 | 目标存储必须为空；JSONL 的行数或摘要校验不通过时不要手工改行 |
| 管理服务启动即退出，提示 database does not exist / must point at memory.sqlite | 传现有数据库文件的绝对路径；管理服务不会创建或迁移数据库 |
| 管理页面提示缺少启动令牌，或 API 返回 401/403 | 使用服务启动时打印的带 `#token=…` 的 URL；Host/Origin 必须是同一个回环端口，跨站页面会被拒绝 |

需要给 Agent 与操作者不同的权限时，在目标 profile 内把 Agent 的文件和终端权限限制到工作区。如果让 Agent 与操作者共用同一个 OS 用户并拥有任意执行权限，规则数据库也处于该权限范围内。

## 测试

```powershell
npm test                       # 构建并运行 Node 测试（包含 Codex 插件与本地管理回归）
npm run test:management        # 只跑本地管理 MVP 的隔离验收测试
node --test test/codex-plugin.test.mjs  # 只跑 Codex 插件回归；会先构建到临时目录
./scripts/test-host.ps1        # 隔离 Headless 三会话接续
./scripts/test-host.ps1 -Spill # 验证外置工具结果的分页与重组
./scripts/test-desktop.ps1 -DesktopExe 'C:\path\to\DeepSeek Harness.exe'   # 隔离 Desktop 三会话接续
```

`npm test` 覆盖接续、任务隔离、资源分层/清单/版本/作废/审计、检索排序与来源过滤、教程模板与显式检索、v1 升级、旧 JSONL 导入、原文分页、失败水位、规则审批和备份恢复。`test/management.test.mjs` 另外覆盖管理服务的 scope 隔离、完整正文分页、资源生命周期/冲突、无效路径、v1–v5 只读、回环鉴权与缺失的 Web 审批路由。宿主脚本使用离线脚本响应，真实模型和桌面 profile 的权限验收需要单独进行。

`test/codex-plugin.test.mjs` 用独立临时 `SESSIONRECALL_DATA_DIR` 与 `CODEX_HOME` 驱动真实 stdio 入口，覆盖首绑→保存→交接→新进程恢复→检索/翻页→继续、跨项目与跨任务隔离、旧 revision/重复请求、教程普通与显式模式、共享库中已有 DSH 证据的检索/回读/引用边界，以及可移动构建与 bootstrap 的版本/`local` 回退。它不会读取或写入个人 DSH/Codex 数据。需要额外验证真实 Codex CLI 的本地安装与 MCP 发现时，把 `SESSIONRECALL_CODEX_BIN` 设为 `codex` 可执行文件的绝对路径（不是 `.cmd` 包装脚本），再运行 `node --test test/codex-plugin.test.mjs`；该用例只使用隔离 `CODEX_HOME` 与本地 marketplace，不调用模型、不访问网络。

本轮在基线提交上确认的脱敏统计、复现方式和限制记录在内部测试材料中，不随仓库发布。

## 文档

需求、分阶段实现方案与调研报告属于内部工作文档，不随仓库发布。

实现与验收依据以仓库内测试脚本和当前源码行为为准。

## 许可证

[MIT](LICENSE)，Copyright (c) 2026 Gece-Upag。
