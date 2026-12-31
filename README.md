# dsh-purge-delete

[![npm version](https://img.shields.io/npm/v/dsh-purge-delete?color=cb3837&label=npm)](https://www.npmjs.com/package/dsh-purge-delete)
[![GitHub release](https://img.shields.io/github/v/release/nineone-spirits/dsh-purge-delete?color=3b82f6&label=release)](https://github.com/nineone-spirits/dsh-purge-delete/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-3ecf8e.svg)](./LICENSE)
[![DSH 0.3 / 0.4](https://img.shields.io/badge/DSH-0.3%20%2F%200.4-8b5cf6.svg)](https://github.com/nineone-spirits/dsh-purge-delete)

![dsh-purge-delete：DSH 彻底删除插件](./docs/banner.svg)

DeepSeek Harness（DSH 0.3.x / 0.4.x）插件：**彻底删除**会话或工作区（可恢复版：会话数据进插件暂存区，默认保留 7 天、可配置 1–30 天；工作区文件夹进 Windows 系统回收站）。

## v0.5.0 更新亮点（P0 四项）

1. **清理中心 2.0 · 一键体检 + 智能清理**：扫描过期暂存条目、DSH 数据目录内的空会话/项目目录、超过 24 小时且无对应会话的无主投影缓存，以及未完成清理台账（台账需显式勾选）；按分类勾选后一键清理并显示释放空间报告。空目录只用 `rmdir` 删除空目录，不递归、不触碰用户工作区文件夹、其他工作区或共享附件。
2. **暂存区设置增强**：面板可设置保留天数（1–30 天，保存后同步更新已有暂存条目的到期时间）、容量上限（MB，`0` = 不限，超出时从最旧条目开始清理）、启动 DSH 时自动清理过期条目；显示当前占用、累计已释放空间与清理次数；提供「打开暂存区文件夹」「打开系统回收站」按钮。命令行同步支持 `/purge-delete config days|max|auto`。
3. **恢复可靠性升级**：移入暂存区时为每个文件/目录记录 SHA-256 清单，恢复前校验，缺失或损坏直接报错不覆盖原路径（兼容旧条目无清单）；原路径存在同名项时默认保持安全失败，面板弹出三种处理方式——**自动重命名恢复**、**恢复到备份目录**、**跳过冲突项**。
4. **工作区删除前 Git 安全检查**：确认框检测工作区是否为 Git 仓库，并警告未提交/未跟踪改动数量与领先远端的提交数；读取失败时提示自行确认，不阻塞删除流程。

### v0.5.0 图文更新速览

<table>
  <tr>
    <td><img src="./docs/screenshots/01.jpg" width="260" alt="v0.5.0 更新总览"></td>
    <td><img src="./docs/screenshots/02.jpg" width="260" alt="清理中心 2.0 一键体检"></td>
    <td><img src="./docs/screenshots/03.jpg" width="260" alt="暂存区设置增强"></td>
  </tr>
  <tr>
    <td><img src="./docs/screenshots/04.jpg" width="260" alt="恢复可靠性升级"></td>
    <td><img src="./docs/screenshots/05.jpg" width="260" alt="Git 安全检查"></td>
    <td><img src="./docs/screenshots/06.jpg" width="260" alt="核心优势与安装"></td>
  </tr>
</table>

> 非官方社区插件，与 DeepSeek 官方无关；与市场上的 `dsh-purge`（破甲/提示词类或同名删除类）插件**完全隔离**：使用独立的插件 id `dsh-purge-delete` 与命令 `/purge-delete`，不改写任何官方文件，也不会覆盖 `/purge` 命令。

![使用流程示意](./docs/workflow.svg)

## 功能

| 入口 | 位置 | 作用范围 |
|---|---|---|
| 彻底删除会话 | 侧栏会话行 `…`（及右键）菜单末尾，分隔线后红色项 | 仅该会话：停止活动 → 日志目录与投影缓存**移入插件暂存区**（`<DSH_HOME>/purge-delete-trash/`，默认保留 7 天、可配置 1–30 天，可恢复）→ 移除工作区注册表中的会话记录 |
| 彻底删除工作区 | 侧栏工作区行 `…` 菜单末尾，分隔线后红色项 | 整个工作区及其**全部会话**：停止活动 → 经宿主注册表移除工作区 → 日志与投影缓存移入插件暂存区（默认 7 天、可配置，可恢复）；**可选勾选**「同时删除工作区文件夹及其中的所有文件」把工作区实体文件夹**移入 Windows 系统回收站**（默认不勾选，可在回收站还原）；删除前显示 Git 安全检查警告 |
| 清理中心与暂存区设置 | 会话/工作区菜单 `…` → 「彻底删除：暂存区与清理中心…」 | 一键体检 + 分类清理、暂存记录查看与恢复、保留天数/容量上限/启动自动清理设置、占用与累计释放统计、打开暂存区文件夹/系统回收站 |
| `/purge-delete` | 会话输入框斜杠命令 | 与界面共用同一宿主实现：`session` / `workspace` / `restore [entryId\|last]` / `trash` / `config`（删除需 `--confirm`；工作区可追加 `--delete-folder`；恢复可加 `--rename` / `--backup` / `--skip`） |

**默认不会删除**：工作区实体文件夹中的文件、其他工作区、共享附件库（`<DSH_HOME>/attachments`）。只有显式勾选「同时删除工作区文件夹」或使用 `--delete-folder` 时才会把该工作区文件夹移入系统回收站。

**如何找回**：删除成功的 toast 带「恢复」按钮（会话/工作区会话数据）；也可在会话/工作区菜单的「彻底删除：暂存区与清理中心…」面板查看暂存条目、占用空间、剩余保留时间并一键恢复；命令 `/purge-delete trash` 与 `/purge-delete restore last` 同样可用。恢复前会做 SHA-256 完整性校验；恢复后会尝试自动重新挂回工作区并刷新会话列表，无需重启 DSH（若宿主环境不支持自动刷新，仍会提示重启）。若原路径已存在同名文件/目录，面板会提示选择：自动重命名恢复、恢复到备份目录或跳过冲突项。暂存区超过保留天数后自动清除、清空回收站后无法找回；若删除工作区时同时把文件夹移入了系统回收站，请先从回收站还原文件夹，再恢复该工作区的会话数据。

## 确认与失败反馈

- 自绘应用内确认框：标题、目标名称 + 短 ID、影响摘要（日志大小 / 子代理数 / 归档状态 / 运行中任务；工作区显示会话数、归档数、运行中数、Git 安全状态，以及是否「不会删除工作区文件夹」或「同时移入回收站」）。
- 工作区删除前 Git 安全检查：检测工作区是否包含 `.git` 并用只读 `git status` 读取分支/未提交与未跟踪改动/领先远端提交数；有风险时确认框显示红色警告，读取失败时提示自行确认，不阻塞删除。
- 工作区删除额外提供可选复选框「同时删除工作区文件夹及其中的所有文件（<路径>，移入系统回收站，可还原）」，默认不勾选；勾选后摘要显示红色「同时删除：工作区文件夹 … → 移入系统回收站，可在回收站中还原」与「释放空间：…」，确认按钮变为「彻底删除（含文件夹）」。
- 警示语说明当前暂存区保留天数（默认 7 天，可在清理中心修改）、回收站清空后不可恢复；必须勾选「我已知晓，暂存区 N 天后或清空回收站后不可恢复」后确认按钮才可用；默认焦点在「取消」；`Esc` / 点遮罩取消；防双击。
- 失败给出原因 + 错误码 + 涉及路径，不误报成功；可「重试」。工作区批量删除逐项汇总，部分失败不视为整体成功。
- 每次操作写一行审计日志：`<DSH_HOME>/purge-delete.log`（JSONL，不含会话正文；含 `trashEntryId`、`folderRecycled`）。

## 防误删 / 防残留

- 当前正在对话的会话：菜单项置灰并显示「彻底删除会话（当前会话不可删除）」，宿主与 `/purge-delete` 同样拒绝（`refused-self-delete`）。
- 活动会话（回合 / 子代理 / 后台任务 / 定时任务）先停后删；停止失败则中止，文件与注册表均不触碰。
- 会话数据路径必须位于 `<DSH_HOME>/sessions` 或 `<DSH_HOME>/storages/session_projcache/sessions` 之下，拒绝 `..`、路径分隔符与符号链接逃逸；移动失败（`trash-failed`）会回滚已移动项、保留原文件、不动注册表。
- **工作区文件夹删除守卫**（仅 `deleteFolder` 生效时）：拒绝文件系统根目录、用户主目录及其上级目录、`$DSH_HOME`（含内部与上级目录）、符号链接/目录联接、非目录路径；守卫不通过时整体中止（不删注册表、不删会话），确认框里该项置灰并显示原因。
- **回收站可用性 / 容量校验**（删除注册表之前执行，不通过则整体中止，不会静默退化为永久删除）：
  - 回收站被关闭（`NukeOnDelete=1`）、组策略关闭回收站（`NoRecycleFiles=1`）、非 Windows、读不到配置 → `folder-recycle-unavailable`。
  - 文件夹大小超过磁盘回收站上限（`MaxCapacity`，未设置时按磁盘容量 5%）或超过「上限 − 当前已占用」的剩余可用容量 → `folder-too-large-for-bin`（提示清空回收站后重试）；有界统计超时 → `folder-size-unknown`。
  - 确认框中对应用项置灰并显示具体原因。
- 工作区移除只调用宿主 `workspaceRegistry` 公开接口（`delete` / `unarchiveSession` / `unpinSession` / `detachSession`），不直接改写 `workspace.json`。
- 工作区删除覆盖：注册表登记的会话、同 `cwd` 的会话、以及 `sessions/<projectKey(path)>/` 下实际存在的全部会话目录（含归档、子代理、未登记孤儿目录）；随后清理空的会话目录。
- 移动后复查是否被宿主写回（`resurrected`），写回即判定失败。
- 暂存完整性：每个暂存项记录 SHA-256 清单，恢复前校验；损坏或缺失（`restore-corrupt` / `trash-missing`）时拒绝移回原路径；原路径冲突默认安全失败（`restore-conflict`），用户可选择自动重命名、恢复到备份目录或跳过；恢复成功后删除暂存条目，跳过项保留在暂存区。
- 清理中心安全：空目录清理只对 DSH 数据目录内空目录调用 `rmdir`，不递归删除非空目录，也不触碰用户工作区文件夹；无主缓存只清理超过 24 小时且无快照/日志/活动会话对应关系的 `.json` 投影缓存；未完成清理台账默认不勾选。
- 暂存区容量上限：设置 `maxBytes > 0` 时每次删除后按时间从旧到新清理超出容量的暂存条目；启动自动清理可通过设置关闭。
- 未完成的工作区清理（含 `deleteFolder` 标记）登记在 `<DSH_HOME>/purge-delete-pending.json`：界面重试或宿主重启后自动补删残留（包括上次失败的文件夹回收站操作）。
- 客户端删除请求走宿主本地回环路由：要求自定义请求头 `x-dsh-purge-delete: 1` + 每次启动随机令牌 `x-dsh-purge-delete-token`，并做同源/跨站检查、不提供 CORS；所有路由同时显式声明 `auth: 'required'`，接入 DSH 官方路由准入（`webServer` 要求已认证 Peer）。

## 安装

### 从 npm 安装（推荐）

```powershell
dsh plugin --profile web add dsh-purge-delete
```

也可以在 DSH 插件市场搜索 `dsh-purge-delete` 一键安装。安装或更新后需要**完全退出并重启 DSH**（客户端 bundle 不会热加载）。

### 本地目录安装（开发 / 调试）

方式一：DSH 插件设置里选择「从本地目录安装」，指向本目录（若当前版本支持）。

方式二：运行安装脚本（会备份 profile 的 `package.json`，修改依赖与 `dsh.profile.bundles`，并把插件复制到 profile 的 `node_modules`）：

```powershell
node .\scripts\install.mjs            # 安装到 desktop profile
node .\scripts\install.mjs --dry-run  # 只预览将做的改动
node .\scripts\install.mjs --uninstall
```

安装或更新后需要**完全退出并重启 DSH**（客户端 bundle 不会热加载）。

## 使用

- 会话菜单 `…` → 红色「彻底删除会话」→ 核对目标 → 勾选「我已知晓，暂存区 7 天后或清空回收站后不可恢复」→「彻底删除」；成功后 toast 可点「恢复」。
- 工作区菜单 `…` → 红色「彻底删除工作区」→ 核对目标 → 如需连同工作区文件夹一起处理掉，再勾选「同时删除工作区文件夹及其中的所有文件」（移入系统回收站，可还原）→ 勾选「我已知晓…」→「彻底删除」/「彻底删除（含文件夹）」。
- 清理中心：会话/工作区菜单 `…` → 「彻底删除：暂存区与清理中心…」→ 顶部「一键体检」扫描可清理项并勾选清理；查看暂存条目、占用空间与剩余保留时间 → 点「恢复」即可从暂存区找回（冲突时可自动重命名/备份/跳过）；还可设置保留天数、容量上限、启动自动清理，以及打开暂存区文件夹/系统回收站。恢复后会话会自动刷新到列表（无需重启 DSH）。
- 命令（需显式 `--confirm`，且不能在属于目标工作区的会话里删除该工作区）：

```
/purge-delete                                                       查看用法
/purge-delete session <sessionId> --confirm                         彻底删除指定会话（数据进暂存区，默认 7 天）
/purge-delete workspace <workspaceId> --confirm                     彻底删除指定工作区及其全部会话（保留工作区文件夹）
/purge-delete workspace <workspaceId> --confirm --delete-folder     同时把工作区实体文件夹移入系统回收站
/purge-delete trash                                                 列出暂存区删除记录与占用/累计释放统计
/purge-delete restore [entryId|last] [--rename|--backup|--skip]      从暂存区恢复；冲突时可自动重命名/备份/跳过
/purge-delete config                                                查看当前暂存区位置、保留天数、容量上限与自动清理开关
/purge-delete config trash <绝对路径>                                设置自定义暂存区（如 D:\dsh-purge-delete-trash），旧条目自动迁移
/purge-delete config trash default                                  恢复默认暂存区（<DSH_HOME>\purge-delete-trash）
/purge-delete config days <1-30>                                    设置暂存区保留天数（同步更新已有条目的到期时间）
/purge-delete config max <MB>                                       设置暂存区容量上限（0 = 不限；超出时从旧到新清理）
/purge-delete config auto <on|off>                                  设置启动时是否自动清理过期暂存条目
```

## 目录结构

```
dsh-purge-delete/
├─ package.json          DSH bundle 声明（dsh.bundle.patch / dsh.client）
├─ cordis.patch.yml      只插入本插件自己的行（id: purge-delete）
├─ lib/
│  ├─ core.js            宿主删除核心（路径守卫 / 停止活动 / 暂存区 / 系统回收站 / 注册表清理 / 审计 / 台账）
│  ├─ index.js           宿主入口：私有 HTTP 路由 + /purge-delete 命令 + 启动补删与暂存区过期清理
│  └─ client.js          客户端 bundle（__ModuleLoader__ 格式：菜单贡献 + 确认框 + 恢复 toast 动作）
├─ test/                 node:test 测试（核心、路由/命令、客户端 bundle）
└─ scripts/install.mjs   本地安装 / 卸载脚本
```

## 数据位置

- 插件暂存区：默认 `<DSH_HOME>/purge-delete-trash/trash-<时间>-<随机>/`（`meta.json` 含 SHA-256 清单 + `log-*` 会话日志目录 / `cache-*.json` 投影缓存），默认保留 7 天，可在清理中心或命令修改为 1–30 天；启动时按 `autoCleanOnStartup` 自动清理过期条目，设置容量上限后超出部分从最旧条目清理。
  - **自定义暂存区位置**（可放到 C 盘以外的磁盘，不占 C 盘空间）有三种入口：
    1. **界面按钮**：删除确认框底部显示「插件暂存区：<路径>」+「更改位置…」按钮，点开可直接输入新路径并保存（或「恢复默认」）。
    2. **清理中心入口**：会话行 `…` 菜单 / 工作区行 `…` 菜单里的「彻底删除：暂存区与清理中心…」，无需触发删除即可打开独立面板，查看暂存条目并单条恢复，以及查看/修改/恢复默认暂存区位置。
    3. **命令 / 配置文件**：`/purge-delete config trash D:\dsh-purge-delete-trash`；或直接编辑 `<DSH_HOME>/purge-delete-config.json` 的 `{ "trashDir": "D:\\dsh-purge-delete-trash" }`；环境变量 `DSH_PURGE_DELETE_TRASH_DIR` 优先级最高。命令行用 `/purge-delete config` 或 `/purge-delete trash` 查看当前生效位置。
  - 修改位置时旧暂存条目会自动迁移（同盘 rename；跨盘复制后删除，不占双份空间）；`config trash default` 恢复默认。暂存区路径校验：必须是绝对路径，不能是盘符根，不能位于 `<DSH_HOME>/sessions` 或 `<DSH_HOME>/storages` 内部。
- 审计日志：`<DSH_HOME>/purge-delete.log`；未完成台账：`<DSH_HOME>/purge-delete-pending.json`；插件配置（含 `trashDir`、`retentionDays`、`maxBytes`、`autoCleanOnStartup`）：`<DSH_HOME>/purge-delete-config.json`；清理统计（累计释放空间/清理条目数/最近清理时间）：`<DSH_HOME>/purge-delete-stats.json`；恢复到备份目录时的目标：`<DSH_HOME>/purge-delete-restore-backup/<entryId>-<时间>/...`。
- 工作区实体文件夹（勾选时）：进入 Windows 系统回收站，由系统管理。

## 开发与测试

```powershell
cd dsh-purge-delete
npm run check
npm test
```

测试全部在临时目录的隔离假 `DSH_HOME` 上运行，不接触真实会话数据；系统回收站在测试中用假实现替代，避免污染真实回收站。

## 兼容性

- 目标：DSH `>=0.3.0-rc.3 <0.4.0 || >=0.4.0-rc.1 <0.5.0`（已核对 `workspaceRegistry`、`workspace/session-activity`、`workspace/session-stop`、`api-session/removed`/`api-session/added`、`webServer.register`、`commands.register`、`ctx.contextMenus` 的 `session`/`workspace` 目标、`shell.overlay` 插槽）。
- DSH 0.4 适配：工作区目录改为通过 `defaultEnvironmentId` 与 `registry.environments.mainDirectory()` 解析，同时兼容 0.3 的 `workspace.path`；恢复会话后会尝试通过 `workspace.attachSession` 与 `sessionController.list` 自动刷新前端列表。
- 若后续宿主版本改动菜单目标或服务名，需要按新版本复核。
- Windows 回收站功能仅在 Windows 生效（非 Windows 会拒绝 `deleteFolder` 并提示原因）。

## 许可证

[MIT](./LICENSE)