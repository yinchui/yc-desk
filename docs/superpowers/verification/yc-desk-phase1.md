# YC Desk Phase 1 — C16 双成员并行、停机与恢复验收记录

日期 2026-12-17 · 分支 `feat/phase1-team-workspace` · 设计基线 `ae52dcc9`

## 1. 版本与基线

- 仓库：yc-desk 隔离检出（工作目录见运行环境；不使用原版 T3 Code 安装目录）。
- 分支：`feat/phase1-team-workspace`；C16 前基线 HEAD `91489090`（YC Desk C15 接入看板审批并修复停止恢复收据与快照刷新）。
- 设计提交：`ae52dcc9`（`docs/superpowers/specs/2026-12-17-yc-desk-design.md`，§8 为验收依据）。
- C16 实现提交：`cbf2b01e09e8a620ca39353a79565b4167608ea3`（YC Desk C16 双成员并行、停机与恢复验收）；本验收记录随其后提交写入。
- 测试环境：Windows 11 家庭版 中文版（NT 10.0.26200）；Node v24.12.0；vp v1.9.0；Playwright chromium headless shell 1248（本地安装）。

## 2. 通过/失败计数（命令与退出码）

在基线 91489090 之上、提交前运行：

| 命令                                                                               | 结果                                                                                                                                      | 退出码 |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `vp.cmd test run apps/server/src/team/TeamFlow.test.ts`                            | 13/13 通过                                                                                                                                | 0      |
| `vp.cmd test run apps/server/src/ws.test.ts`                                       | 89/90 通过（1 例为 §3 基线 symlink EPERM，不计通过）                                                                                      | 1      |
| `vp.cmd test run apps/server/src/team/TeamFlow.test.ts apps/server/src/ws.test.ts` | 102/103（唯一失败为同一基线）                                                                                                             | 1      |
| `vp.cmd test run apps/web/src/components/ChatView.browser.test.tsx`                | 50/50 通过（连续两次全量均 50/50；早期一次全量运行有 1 例瞬态超时、复跑通过且未再复现）                                                   | 0      |
| `vp.cmd run check <C16 全部变更文件>`                                              | 0 错误（TeamFlow.test.ts、ws.test.ts、TeamShell.tsx、TeamWorkspace.tsx、ChatView.tsx、ChatView.browser.test.tsx、index.css 逐文件 clean） | 0      |

RED→GREEN 证据：`vp.cmd test run apps/server/src/team/TeamFlow.test.ts -t "C16 "` 首次运行 exit 1（`ReferenceError: overlap is not defined`，overlap 尚未定义）；写入最小半开区间实现后同一命令 exit 0，测试全部通过。

## 3. 已知基线失败（不计为通过，独立记录）

1. **Windows 符号链接 EPERM（getWorktreeThreadIds）**：ws.test.ts 1 例，`EPERM: operation not permitted, symlink … feature -> feature-alias`。设计文档 §8 已声明“首次导入的全量变更检查未全绿，Windows 创建符号链接曾返回 EPERM”；C12–C15 各任务均以此作为基线，本任务延续同一口径，不将失败算通过。
2. **`vp.cmd run check:changed ae52dcc9` → exit 1**（C16 提交时；其中 format/check/knip 三项已在终审前清理，见 §12），四项失败均为 A1–C15 既有基线，C16 变更文件全部单独检查通过：
   - `vp format` FAIL：gt 生成的 11 个 i18n 目录与 prettier 输出不一致（对基线提交中的 en.json 单独运行 `vp fmt --check` 亦失败，证明该差异在 C16 之前已存在；C16 只新增 2 个键并翻译 zh，未引入新格式问题）。
   - `vp check` FAIL：`apps/server/src/observability/RpcInstrumentation.ts` 2 个 WS_METHODS 映射类型错误（C12 引入；C16 未触碰该文件）。
   - `vp knip` FAIL：14 个 unused exports（teamRelayFailure、conflictsAny、defaultRuntime、isolationProvisionerUnavailable、bindSession、TASK_PREFIX、sendQueued、isOriginalT3BaseDir 等，均为 A1–C12 各任务遗留；C16 新增文件不在其中）。
   - `vp test (60 files)` FAIL：桌面套件 Windows 环境失败——DesktopCliCommand symlink EPERM（与 §3.1 同源）、DesktopClerk bridge 3 例、DesktopBackendConfiguration WSL 探测、DesktopHomeOwner EBUSY 临时目录清理；均不在 C16 变更文件内。
3. A1 桌面套件复跑（作为原版路径核查证据）：`DesktopEnvironment.test.ts` 7/7、`DesktopEarlyElectronStartup.test.ts` 6/6 通过；`DesktopHomeOwner.test.ts` 2/3，2 例为 Windows 临时目录 sqlite 文件 EBUSY 清理失败（环境问题，两次运行稳定复现，与 C16 无关）。

## 4. 提供方与额度限制

- 全部使用模拟提供方：TeamFlow.test.ts 用可控线程适配器（fake ThreadManagementService，sendToThread 为可拦截的模拟提供方事件）+ 一个 ready 的模拟本地 codex 实例；未调用任何真实模型或 CLI。
- 真实 CLI 额度验证 **未运行**（用户未授权消耗额度）。本记录不把模拟并发写成实测并发。
- 并行重叠由共享单调事件计数器上的半开区间证明（`overlap({start,end})`，`max(a.start,b.start) < min(a.end,b.end)`）；全程无墙钟、无 sleep。串行实现会使 `entered` 永不解析、测试因超时失败。

## 5. 两次启动与结束事件证据

- **启动/结束事件对 1（真实 TeamService 路径）**：TeamFlow.test.ts `C16 两成员同实例任务真实并行：区间相交、双终态、无墙钟`。模拟提供方事件映射为 `start("a")`/`start("b")`，两个同实例成员的 sendToThread 都进入适配器（`probe.entered` 解析），释放闸门后两条 span 相交，两条投递终态 `sent`、两个任务 `running`——一次启动、两次终态都有断言。
- **启动/结束事件对 2（重启对账）**：TeamFlow.test.ts `C16 停止运行任务进入 stopping；重启后只重放确证未发送的投递`。同一内存 SQLite 连接上先后构建两个独立 TeamService/Scheduler/Recovery 栈模拟服务重启：第一次启动→`pause` 中断（任务 `stopping` 结束事件）；第二次启动→`Recovery.recover` 只重放确证 `neverSent` 的投递（新 run 启动事件），`uncertain` 与已投递收据不重放。
- **桌面 GUI 启动/停止：NOT RUN**。本会话为无头 agent 环境，启动 Electron 桌面窗口会打扰用户桌面且超出安全本地冒烟范围；未伪造任何 GUI 证据。以 A1 隔离身份/路径测试与两个服务实例/线程的测试证据代替（见 §6）。

## 6. 原版路径写入检查

- 本任务未写入原版 T3 Code 安装目录及其用户数据目录；TeamFlow 全部使用内存 SQLite（`:memory:`），测试唯一接触的文件系统是框架自身临时目录。
- A1 身份/路径套件复跑（见 §3.3）：拒绝解析到原版 `.t3` 目录的 baseDir/junction 的断言全部通过。
- 未安装原版更新、未复制凭据、未迁移旧会话。

## 7. 单人回归

- ChatView.browser.test.tsx 全量 50/50：单人路径用例（草稿、附件、终端、右侧面板、听写、iPad 触摸等 17 例）全部通过，TeamShell 组件边界重构未改变单人体验。

## 8. 未覆盖项与限制

- 真实模型/CLI 提供方执行（未授权额度，仅模拟提供方）。
- 真实桌面 GUI 冒烟与对 D1vI7.png 第二版视觉基准的人工核对（模型无法检视 .pen/PNG，未核对，如实记录）。
- Worktree 合并回主干（merge-back）与工作树清理。
- 基于模型的规划器（Scheduler 当前 `plannerUnavailable`，manualBreakdown 兜底）。
- 讨论顾问端点（discussion advisor 未实现，TeamSetup 讨论入口保持禁用）。
- 跨提供方并发与工具隔离未验证（spec §8 同口径）。
- 窄屏抽屉仅做组件级浏览器测试（可访问性名称 + 焦点返回），未在真实 GUI 验证。

## 9. 证据映射表

| 设计节          | 任务                | 证据                                                                                                                                                                                                              |
| --------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §1 产品边界     | A1、C16             | DesktopEnvironment 7/7 + DesktopEarlyElectronStartup 6/6；TeamFlow 双栈重启对账；单人回归 50/50；原版目录零写入                                                                                                   |
| §2 工作区       | A2–A4、C13          | ChatView.browser C13 四例（首条暂存、取消不投递、确认仅一次、跳过后单人投递）                                                                                                                                     |
| §3 执行边界     | B8、C12             | ws.test C12/C16（无活动父运行投递、两项目事件隔离且各一次、双成员并行投递事件各一次）                                                                                                                             |
| §4 并行与交接   | B5、B8–B11、C14–C16 | TeamFlow：两成员区间相交（探针）、一次交接+回放幂等+接力封顶、依赖验收门控、汇总唯一；ws.test C16 双投递事件                                                                                                      |
| §5 权限与故障   | B6、B7、B11         | TeamFlow：C/L1 写任务待批→快照批准后运行、同文件租约排队、隔离供给元数据、stop→stopping、重启只重放 neverSent、ACP 两类错误零替代线程（中断用例保留原线程 createCalls=1，恢复用例 createCalls=0）、重复收据不重发 |
| §6 记忆与工具   | A3、B6、B10         | TeamFlow handoff 深度封顶与用户回合 reset；policy B/C 切换流                                                                                                                                                      |
| §7–8 界面与验收 | C13–C16             | ChatView.browser 50/50；TeamShell 边界回归（setup 不落入 solo、solo 无团队外框、窄屏抽屉可关闭+焦点返回）；视觉基准未检视（§8 如实记录）；真实与模拟分开声明                                                      |

## 10. 结束检查命令与退出码

| 命令                                | 退出码 | 说明                                                                                                                                                                                                                                            |
| ----------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vp.cmd run i18n:check`             | 0      | 11 个 web 目录与源码一致（新增 Close team panel / Board 键，zh 已翻译）                                                                                                                                                                         |
| `vp.cmd run check:changed ae52dcc9` | 1      | 在提交前（实现树，本记录文件加入前）运行；四项失败均为 §3 既有基线（format/i18n 目录、RpcInstrumentation 2 类型错误、knip 14 项、桌面套件环境失败），本记录文件单独通过 `vp fmt --check`，不改变四项基线的性质；C16 变更文件单独 check 全部通过 |
| `git diff --check ae52dcc9 HEAD`    | 0      | 提交后运行（无空白错误）                                                                                                                                                                                                                        |
| `git status -sb`                    | clean  | 提交后工作树干净                                                                                                                                                                                                                                |

暂存审计：仅含本任务文件；无 local-runtime、个人记忆、运行日志、令牌、本机数据库、安装包。

## 11. 变更文件

- 新增：`apps/server/src/team/TeamFlow.test.ts`、`apps/web/src/components/team/TeamWorkspace.tsx`（连接容器，持有草稿与订阅，向展示层传节点）、`docs/superpowers/verification/yc-desk-phase1.md`（本文件）。
- 修改：`apps/server/src/ws.test.ts`（C16 双成员并行投递事件测试）；`apps/web/src/components/team/TeamShell.tsx`（改为展示层 `ShellProps`/`TeamShell`）；`apps/web/src/components/ChatView.tsx`（改用 TeamWorkspace，deskSurface 收缩为单容器）；`apps/web/src/components/ChatView.browser.test.tsx`（setup 回归 + solo + 窄屏抽屉 3 例）；`apps/web/src/index.css`（desk-shell/desk-panel 两个主题色，满足 shadcn 无任意值规则）；`apps/web/src/i18n/translations/*.json`（11 个目录经 gt generate 重排，新增 2 键，zh 翻译）。

超出简报文件清单的额外改动（如实报告）：`apps/web/src/index.css`（主题色 token）、`apps/web/src/components/team/TeamWorkspace.tsx`（简报允许的连接容器重命名）、`apps/web/src/i18n/translations/*.json`（新增 UI 文案所必需的目录更新）。

## 12. 终审前静态清理与复跑

- 提交：`504d7aff`（YC Desk 终审前静态清理与审批上限加固）、`098948f0`（YC Desk 清理未使用死代码并格式化计划文档）。
- 修复：`RpcInstrumentation.ts` 补齐 `desk.command`/`desk.setup`/`desk.subscribe` 的 RPC_AGGREGATES 映射（消除 C12 遗留的 2 个类型错误）；`TeamService` 审批拒绝客户端提交超过服务端实时投影窗口的 `expiresAt`；删除 knip 报出的本分支未使用函数/导出与默认层；按仓库 prettier 格式化 11 个 web i18n 目录与计划文档。
- 复跑 `vp.cmd run check:changed ae52dcc9`（HEAD `098948f0`，实现树）→ exit 1：`format`、`check`、`knip`、`graphql`、`i18n`、`astro check`、`react compiler` 全部 pass；仅 `test (60 files)` 失败：807 passed / 9 failed，分布 5 个文件均为 Windows 环境/既有基线（DesktopBackendConfiguration WSL 探测 1、DesktopHomeOwner EBUSY 临时目录清理 2、DesktopClerk bridge 事件循环 3、DesktopCliCommand symlink EPERM 2、ws getWorktreeThreadIds symlink EPERM 1），不计为通过。
- 关键套件复验：TeamFlow 13/13、ws.test C12 19/19 与 C15 3/3（含审批测试）、ChatView.browser 50/50；单人路径未改动。
