# YC Desk 第一期 · 团队工作区 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 Windows 桌面用同一个已安装的 Agent 建立两个独立成员，无负责人时也能同时接单、定向交接、停止和汇总，同时保留单人模式。

**Architecture:** 组队状态属于工作区，每个群聊中的每位成员绑定独立 T3 线程。服务端持久化公共事件、任务和投递记录，通过现有线程执行层发起工作，对话和看板消费同一份状态。保留原有父运行校验，团队入口单独鉴权。

**Tech Stack:** Windows、Electron、TypeScript、Effect、SQLite、Effect RPC、React、Vite+、Vitest。基准环境 Node 24.12.0、pnpm 12.26.0。

**Spec:** [已确认的产品与架构设计](../specs/2026-12-17-yc-desk-design.md)（ae52dcc9）。执行者同时阅读设计、本文、[仓库规范](../../../AGENTS.md)、[测试约定](../../internals/15_testing.md)和[国际化约定](../../internals/14_i18n.md)。

## Global Constraints

- 基线为 T3 Code v0.1.16 和 YC Desk 提交 ce271cc5。保留 AcpRequestError 与 ProviderAdapterResumeThreadError 恢复保护。
- 首版面向 Windows 本地桌面。禁止写入原版用户数据目录或安装原版更新。初次启动不自动迁移旧会话。
- 仅按需使用本机 Agent 已有的登录状态，不复制凭据。不得为检测消耗模型额度。选择只限本机已安装且有适配器的工具。
- 负责人可选。取消引导保持未配置。用户确认或明确跳过前不得投递正式任务。
- 默认 C 分级自主。切换至 B 仍受授权边界约束。用户明确禁令永远优先。中断状态不明时禁止重复提交副作用。
- 第一阶段即执行最小文件保护和工具授权。长期记忆专用写入服务上线前沿用现有主库规则，不新增并发自动写入路径。
- 视觉基准为已确认的 Pencil 第二版 TeamDesk-v2.pen，正式名称 YC Desk。原稿在本机 D:/Tools/T3Code/TeamDesk-v2.pen，使用 Pencil MCP 查看。保留单人体验，未实现功能不展示可操作的空入口。

---

## 执行地图

建议分成三个可单独审阅的增量，使用同一份类型契约。A 交付可共存的桌面与可恢复的组队配置服务。B 交付可由服务端集成测试驱动的团队执行器。C 接入本地桌面，完成双成员场景。阶段二至四的工作流编辑器、长期记忆自动写入、全局工具安装及完整持续自动化另立计划。

**交付规则**　每个勾选项只做一个动作，目标 2–5 分钟。代码块给出应保留的判定逻辑与调用形状。接线项和验收项同样必做，不能只提交示例函数。先用真实入口写回归用例，纯函数断言在同一测试文件中运行。测试优先扩展现有套件，不复制生产逻辑。路径相对仓库根，行号指基线，移动后用符号定位。修改既有测试时保留原断言意图。

**开发准备**　在隔离工作区执行，确认不在 D:/Tools/T3Code。每个命令块在 PowerShell 仓库根运行。先检查工具，不自动运行未知安装脚本。若 vp 缺失，使用锁定版本恢复依赖。若缺少 @effect/tsgo-win32-x64，核对锁文件 0.76.2 和官方源完整性，禁止跳过类型检查。禁止把 ~/.t3/userdata 当测试库。

```powershell
git status -sb
git rev-parse --show-toplevel
node --version
$env:Path = "$PWD\node_modules\.bin;$env:Path"
Get-Command vp.cmd
git rev-parse HEAD
```

**测试顺序**　每个任务的第一条测试在下方明确给出。后续每个接线步骤都先把该步骤描述的拒绝条件写入对应测试套件，运行记录红灯，再接真实服务和组件。跨任务的 SQL、RPC、UI 和并行探针见本计划的公共代码块。

**接口约定**　内部字符串是稳定 ID，进入 T3 边界时用仓库已有 Schema 解码品牌类型，禁止强制转换。工作区键为本地环境 ID 与 projectId 的组合。成员键不使用名称或模型。客户端只传期望的动作，服务端从认证连接或 MCP scope 还原身份、项目与环境。示例中的局部变量来自所在函数的参数。各任务的测试代码置于所列测试文件中，引用相邻实现的具名导出。新单测统一使用下述导入，已有 Effect 测试保留仓库的 it.effect。

```ts
import { expect, test } from "vite-plus/test";
```

**模块的落点**　A4 新增 TeamStore，B8、B9、B11 继续使用。B8 新增 ThreadBridge，B9 新增 Scheduler，B11 对两者加恢复控制。C13 新增 TeamShell，C14 和 C15 扩展它。读到一个尚未存在的修改路径时先核对这些先决任务。纯函数示例在测试里直接导入。涉及生产边界的集成断言必须覆盖下面的收据、范围和权限条件。

**建议共用的端口**　下列类型放到 apps/server/src/team/TeamStore.ts，使用 Effect 和 ThreadManagementSendInput 的类型导入。将用户选择、交接目标和运行标识分开，不能把显示名称用于投递。A4 定义存储方法，B8 的桥接接收已从存储中确认的输入，B9 在领取成功后才允许执行，B11 使用同一份记录对账。

```ts
import type * as Effect from "effect/Effect";
import type { ThreadManagementSendInput } from "../orchestration-v2/ThreadManagementService.ts";
import type { Choice, Setup } from "./SetupGate.ts";
export type TeamScope = { workspace: string; room: string };
export type Attempt = TeamScope & {
  message: string;
  member: string;
  attempt: number;
  revision: number;
};
export type Ticket = Attempt & { input: ThreadManagementSendInput };
export type TeamStore = {
  decide: (workspace: string, revision: number, choice: Choice) => Effect.Effect<Setup, Error>;
  claim: (key: Attempt) => Effect.Effect<Ticket | null, Error>;
  record: (key: Attempt, runId: string, state: string) => Effect.Effect<void, Error>;
  recover: (scope: TeamScope) => Effect.Effect<readonly Ticket[], Error>;
};
```

**提交纪律**　对每项先执行红灯命令，若失败原因是环境异常先修环境。绿灯后只暂存该项文件，检查 git diff --cached，按任务提交。任何未满足的集成验收都阻止勾选该任务。计划中的预期结果不代表已运行过应用。

## 文件职责与交付顺序

下表列核心文件，逐项清单中的新增、修改和测试路径构成完整变更边界。新模块不得在导入时产生 I/O。

| 编号 | 独立交付                         | 核心文件                                    |
| ---- | -------------------------------- | ------------------------------------------- |
| A1   | 隔离桌面身份和启动目录           | `apps/desktop/src/app/DeskIdentity.ts`      |
| A2   | 从本机注册表筛选成员候选         | `apps/server/src/team/LocalProvider.ts`     |
| A3   | 定义可验证的团队配置与成员身份   | `packages/contracts/src/DeskTeam.ts`        |
| A4   | 持久化组队状态与待发消息         | `apps/server/src/team/SetupGate.ts`         |
| B5   | 显式提及与无负责人智能路由       | `apps/server/src/team/Route.ts`             |
| B6   | 分级授权与模式切换               | `apps/server/src/team/Authority.ts`         |
| B7   | 写入范围与文件冲突               | `apps/server/src/team/FileClaims.ts`        |
| B8   | 独立线程绑定和去重投递           | `apps/server/src/team/Delivery.ts`          |
| B9   | 任务图、并行领取与验收           | `apps/server/src/team/ReadyTasks.ts`        |
| B10  | 成员定向交接与循环保护           | `apps/server/src/team/Handoff.ts`           |
| B11  | 停止、改派和重启对账             | `apps/server/src/team/Recovery.ts`          |
| C12  | 接通本地 RPC、团队服务和事件重放 | `packages/contracts/src/DeskWire.ts`        |
| C13  | 第二版桌面外壳与首次组队         | `apps/web/src/components/team/SetupView.ts` |
| C14  | 群聊时间线、路由和权限控制       | `apps/web/src/components/team/Timeline.ts`  |
| C15  | 看板和对话共用一份任务状态       | `apps/web/src/components/team/Board.ts`     |
| C16  | 双成员并行、停机与恢复验收       | `apps/server/src/team/TeamFlow.test.ts`     |

## 跨模块接线契约

**顺序**　先做 A1–A4，再做 B5–B11，最后 C12–C16。团队服务在 A4 建立存储边界，B 组用仓库真实线程服务注入测试层，C12 统一注册桌面入口。B10 把发送逻辑放在服务端团队模块，MCP 只调用该模块，不反向依赖 WS。新增表号若已占用，按清单末号顺延并同步测试。避免修改现有编排事件历史。

| 动作          | body 必填内容                                 | 成功与失败边界                                                       |
| ------------- | --------------------------------------------- | -------------------------------------------------------------------- |
| draft         | 目标、候选实例 ID、草案、是否请求讨论         | 只更新草案，讨论会话不接收原任务执行权                               |
| choose        | confirm、skip 或 cancel，确认时附 roster      | 使用旧 revision 保护，成功后消费唯一待发请求                         |
| post          | text、to、自动路由开关，可附 replyTo          | 先记录请求。new 状态只暂存，solo 沿用单人路径，team 由服务端核对目标 |
| assign        | taskId、memberId、deps、files、验收人         | 同房间校验、图校验、旧尝试停写后改派                                 |
| policy        | mode、scope、level、限制条件                  | 用户专属，写入版本后重新判定队列                                     |
| approve       | taskId、attempt、动作摘要、策略版本、到期时间 | 版本或参数变化后旧批准无效                                           |
| stop / resume | 范围、目标 ID、attempt                        | 先关闭领取，终态前不归还占用，已取消任务恢复须创建新尝试             |
| review        | taskId、attempt、accepted、意见               | 拒绝过期结果，验收与生成后继事件同事务                               |

**存储与投递**　每个命令用服务端校验的 workspace 和 requestId 查原收据。相同 ID、不同正文报冲突。首次提交先落事件再确认客户端，投递失败由原记录恢复。数据库写事务内不请求模型。以下为 TeamStore 的真实 SQL 形状，使用 Effect SQL 标签参数，禁止拼接用户输入。令牌、原生登录信息和私有工具日志不进入公共事件。

```ts
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const reserveDelivery = (
  workspace: string,
  room: string,
  msg: string,
  member: string,
  attempt: number,
  command: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ command: string }>`
    INSERT INTO yc_delivery(workspace,room,msg,member,attempt,command,state)
    VALUES (${workspace},${room},${msg},${member},${attempt},${command},'pending')
    ON CONFLICT(workspace,room,msg,member,attempt) DO NOTHING RETURNING command`;
    return rows.length === 1;
  });
```

**线程与执行**　用 ThreadManagementService.ts:163–191 的 ThreadManagementSendInput/Result 和 219–233 的中断参数。服务端生成品牌 ID 并持久化，先获取 getThreadRecords(threadId, []) 核对 projectId。已有运行返回 queued 时保持排队。对已领取的批次使用下方 Effect 组合子，子项失败分别记账。Effect 并发只保证投递并行，仍须用真实运行事件判定模型是否重叠。

```ts
import * as Effect from "effect/Effect";
export const runBatch = <A, B, E, R>(
  jobs: readonly A[],
  send: (job: A) => Effect.Effect<B, E, R>,
  slots: number,
) =>
  Effect.forEach(jobs.slice(0, Math.max(0, slots)), (job) => Effect.result(send(job)), {
    concurrency: Math.max(1, slots),
  });
```

**公共与私有**　路由、讨论与正式执行三种会话分离。每回合只带角色、工作区目标、必要结论、授权引用和当前任务。跨项目记忆遵循现有 applies_to。公共结果按运行 ID 映射回成员与尝试，不能让线程详情绕过权限。聊天与看板使用同一事件投影。新增能力仅对已识别的本地桌面开放，移动端、远程、relay、隧道和旧客户端继续使用现有单人路径。隐藏功能入口不能代替服务端拒绝。

**接线位置**　RPC 名称写入 WS_METHODS，定义对象后还要加入现有 RPC 组。以下片段分别放入 packages/contracts/src/rpc.ts、apps/server/src/ws.ts 的已鉴权 handler 对象及 packages/client-runtime/src/state/server.ts 的查询与命令对象。desk 为已按认证会话绑定范围的 TeamService 实例，传入参数必须先完成上表的判定。

```ts
const WsDeskCommandRpc = Rpc.make(WS_METHODS.deskCommand, {
  payload: DeskCommand,
  success: DeskReceipt,
  error: Schema.Union([DeskError, EnvironmentAuthorizationError]),
});
const WsDeskSubscribeRpc = Rpc.make(WS_METHODS.deskSubscribe, {
  payload: DeskCursor,
  success: DeskEvent,
  stream: true,
  error: Schema.Union([DeskError, EnvironmentAuthorizationError]),
});
```

```ts
[WS_METHODS.deskCommand]: input => desk.command(input),
[WS_METHODS.deskSubscribe]: input => desk.subscribe(input),
```

```ts
deskEvents: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
  label:"environment-data:desk:events", tag:WS_METHODS.deskSubscribe,
}),
deskCommand: createEnvironmentRpcCommand(runtime, {
  label:"environment-data:desk:command", tag:WS_METHODS.deskCommand,
}),
```

## A · 桌面隔离与组队配置

### Task 1 · A1 隔离桌面身份和启动目录

**Files**

- 新增 `apps/desktop/src/app/DeskIdentity.ts`
- 修改 `apps/desktop/src/app/DesktopConfig.ts:40-60`、`apps/desktop/src/app/DesktopStatePaths.ts:13-31`、`apps/desktop/src/app/DesktopEarlyElectronStartup.ts:56`、`apps/desktop/src/app/DesktopEnvironment.ts:89-233`、`apps/desktop/src/app/DesktopUserData.ts:34-70`、`apps/desktop/src/app/DesktopUserData.test.ts`、`apps/desktop/src/app/DesktopEarlyElectronStartup.test.ts`、`scripts/build-desktop-artifact.ts:66,2832-3003`、`scripts/build-desktop-artifact.test.ts`、`apps/desktop/src/app/DesktopCliCommand.ts`
- 测试 扩展 `apps/desktop/src/app/DesktopAppIdentity.test.ts`

**Interfaces**

- 输入 resolveDesktopBaseDir({homeDirectory,joinPath,t3Home}): string，DesktopAppIdentity.configure，Electron appDataDirectory
- 输出 deskIdentity(dev: boolean) → {name:string, id:string, dir:string}

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { deskIdentity } from "./DeskIdentity.ts";
test("A1 隔离桌面身份和启动目录", () => {
  expect(deskIdentity(false)).toEqual({ name: "YC Desk", id: "com.yc.desk", dir: "yc-desk" });
  expect(deskIdentity(true).dir).not.toBe(deskIdentity(false).dir);
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/desktop/src/app/DesktopAppIdentity.test.ts apps/desktop/src/app/DesktopUserData.test.ts apps/desktop/src/app/DesktopEarlyElectronStartup.test.ts scripts/build-desktop-artifact.test.ts -t "A1 "`。预期因 deskIdentity 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
export function deskIdentity(dev: boolean) {
  return dev
    ? { name: "YC Desk Dev", id: "com.yc.desk.dev", dir: "yc-desk-dev" }
    : { name: "YC Desk", id: "com.yc.desk", dir: "yc-desk" };
}
```

- [ ] **4.** 在 DesktopUserData.test.ts 构造旧版 Local State 存在的测试目录，断言结果仍为新目录且不复制旧文件。
- [ ] **5.** 早期与常规配置入口一起改读 YC_DESK_HOME，空值回落到 home/.yc-desk，拒绝解析到原版 .t3 的路径或联接，后端子进程只接收解析后的专用目录。
- [ ] **6.** DesktopUserData 使用 path.join(input.appDataDirectory, deskIdentity(input.isDevelopment).dir)，去掉旧版回退。检查 Electron 锁在新 userData 设置后获取。
- [ ] **7.** 用新名称与 ID 替换 DesktopEnvironment 的覆盖默认值和构建脚本的 Windows 产品标识。移除 t3code 协议注册，关闭原更新源和原版 CLI 自动安装，保留协议内部包名。
- [ ] **8.** 检查开发版与发行版互不抢锁，日志和数据库均在专用根。预置 T3CODE_HOME 指向哨兵目录后该目录零写入。
- [ ] **9.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/desktop/src/app/DesktopAppIdentity.test.ts apps/desktop/src/app/DesktopUserData.test.ts apps/desktop/src/app/DesktopEarlyElectronStartup.test.ts scripts/build-desktop-artifact.test.ts
vp.cmd run check apps/desktop/src/app/DeskIdentity.ts apps/desktop/src/app/DesktopAppIdentity.test.ts apps/desktop/src/app/DesktopConfig.ts apps/desktop/src/app/DesktopStatePaths.ts apps/desktop/src/app/DesktopEarlyElectronStartup.ts apps/desktop/src/app/DesktopEnvironment.ts apps/desktop/src/app/DesktopUserData.ts apps/desktop/src/app/DesktopUserData.test.ts apps/desktop/src/app/DesktopEarlyElectronStartup.test.ts scripts/build-desktop-artifact.ts scripts/build-desktop-artifact.test.ts apps/desktop/src/app/DesktopCliCommand.ts
```

- [ ] **10.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/desktop/src/app/DeskIdentity.ts apps/desktop/src/app/DesktopAppIdentity.test.ts apps/desktop/src/app/DesktopConfig.ts apps/desktop/src/app/DesktopStatePaths.ts apps/desktop/src/app/DesktopEarlyElectronStartup.ts apps/desktop/src/app/DesktopEnvironment.ts apps/desktop/src/app/DesktopUserData.ts apps/desktop/src/app/DesktopUserData.test.ts apps/desktop/src/app/DesktopEarlyElectronStartup.test.ts scripts/build-desktop-artifact.ts scripts/build-desktop-artifact.test.ts apps/desktop/src/app/DesktopCliCommand.ts
git diff --cached --check
git commit -m "YC Desk A1 隔离桌面身份和启动目录"
```

### Task 2 · A2 从本机注册表筛选成员候选

**Files**

- 新增 `apps/server/src/team/LocalProvider.ts`
- 测试 新建 `apps/server/src/team/LocalProvider.test.ts`

**Interfaces**

- 输入 ProviderRegistry.getProviders，Effect.Effect<ReadonlyArray<ServerProvider>>。两个所列文件只读。只读 apps/server/src/provider/ProviderRegistry.ts:65 与 packages/contracts/src/server.ts:65-76,271-315
- 输出 availability(p: Probe, localCli: boolean) → 'unavailable' | 'login' | 'unknown' | 'ready'

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { availability } from "./LocalProvider.ts";
test("A2 从本机注册表筛选成员候选", () => {
  const p = { installed: true, enabled: true, status: "ready", auth: { status: "authenticated" } };
  expect(availability(p, true)).toBe("ready");
  expect(availability(p, false)).toBe("unavailable");
  expect(availability({ ...p, auth: { status: "unauthenticated" } }, true)).toBe("login");
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/server/src/team/LocalProvider.test.ts -t "A2 "`。预期因 availability 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
type Probe = { installed: boolean; enabled: boolean; status: string; auth: { status: string } };
export function availability(p: Probe, localCli: boolean) {
  if (!localCli || !p.installed || !p.enabled || ["error", "disabled"].includes(p.status))
    return "unavailable";
  if (p.auth.status === "unauthenticated") return "login";
  return p.auth.status === "authenticated" && p.status === "ready" ? "ready" : "unknown";
}
```

- [ ] **4.** 在同一模块导出本机候选投影，读取 registry.getProviders，以 instanceId 关联项目启用状态及本地可执行文件解析结果。远端、代理、模拟驱动不可因 installed 为真直接入选。
- [ ] **5.** 只输出实例 ID、名称、模型选项、支持的模式和状态。未知时展示诊断并可重新检测。不得回传 auth.email、钥匙或完整命令行。
- [ ] **6.** 用注册表桩断言只读取一次快照，零次 sendToThread。关闭和卸载后保留成员 ID，阻止新尝试。
- [ ] **7.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/server/src/team/LocalProvider.test.ts
vp.cmd run check apps/server/src/team/LocalProvider.ts apps/server/src/team/LocalProvider.test.ts
```

- [ ] **8.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/server/src/team/LocalProvider.ts apps/server/src/team/LocalProvider.test.ts
git diff --cached --check
git commit -m "YC Desk A2 从本机注册表筛选成员候选"
```

### Task 3 · A3 定义可验证的团队配置与成员身份

**Files**

- 新增 `packages/contracts/src/DeskTeam.ts`
- 修改 `packages/contracts/src/index.ts`
- 测试 新建 `packages/contracts/src/DeskTeam.test.ts`

**Interfaces**

- 输入 工作区内的 ready 实例 ID 集合 ReadonlySet<string> 和用户确认的成员草案
- 输出 Member、Roster、validRoster(r: Roster, ready: ReadonlySet<string>): boolean

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { validRoster } from "./DeskTeam.ts";
test("A3 定义可验证的团队配置与成员身份", () => {
  const m = {
    id: "a",
    name: "科研",
    role: "核对",
    prompt: "核对单位",
    instance: "i",
    model: "m",
    tools: [],
    level: 0,
  };
  const r = { members: [m, { ...m, id: "b", name: "数据" }], leader: null };
  expect(validRoster(r, new Set(["i"]))).toBe(true);
  expect(validRoster({ ...r, leader: "ghost" }, new Set(["i"]))).toBe(false);
  expect(validRoster({ ...r, members: [m, m] }, new Set(["i"]))).toBe(false);
});
```

- [ ] **2.** 运行 `vp.cmd test run packages/contracts/src/DeskTeam.test.ts -t "A3 "`。预期因 validRoster 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
export type Member = {
  id: string;
  name: string;
  role: string;
  prompt: string;
  instance: string;
  model: string;
  effort?: string;
  tools: readonly string[];
  level: number;
};
export type Roster = { members: readonly Member[]; leader: string | null };
export function validRoster(r: Roster, ready: ReadonlySet<string>) {
  const ids = new Set(r.members.map((m) => m.id));
  return (
    ids.size > 0 &&
    ids.size === r.members.length &&
    (r.leader === null || ids.has(r.leader)) &&
    r.members.every(
      (m) =>
        [m.id, m.name, m.role, m.model, m.prompt].every((s) => s.trim() !== "") &&
        ready.has(m.instance) &&
        Number.isInteger(m.level) &&
        m.level >= 0 &&
        m.level <= 4,
    )
  );
}
```

- [ ] **4.** 用 DeskMember 和 DeskRoster 命名运行时 schema，保留 Member 与 Roster 为导出类型。在 DeskTeam.ts 为每个字段定义 Effect Schema.Struct，最终类型取 typeof schema.Type。tools 用 Schema.Array，leader 用 Schema.NullOr，effort 用 Schema.optionalKey。导出到 contracts 入口。
- [ ] **5.** 在确认端校验模型、推理选项和工具是否在实例实际能力内。未登录可存草稿。成员重名在选择器展示角色和短 ID，结构化引用总用 ID。
- [ ] **6.** 补序列化回环用例，越级 5、空角色、未知实例均拒绝。两个成员共用同一实例和模型应通过。
- [ ] **7.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run packages/contracts/src/DeskTeam.test.ts
vp.cmd run check packages/contracts/src/DeskTeam.ts packages/contracts/src/DeskTeam.test.ts packages/contracts/src/index.ts
```

- [ ] **8.** 检查仅含本任务的变更后提交。

```powershell
git add -- packages/contracts/src/DeskTeam.ts packages/contracts/src/DeskTeam.test.ts packages/contracts/src/index.ts
git diff --cached --check
git commit -m "YC Desk A3 定义可验证的团队配置与成员身份"
```

### Task 4 · A4 持久化组队状态与待发消息

**Files**

- 新增 `apps/server/src/team/SetupGate.ts`、`apps/server/src/persistence/Migrations/136_DeskTeam.ts`、`apps/server/src/team/TeamStore.ts`
- 修改 `apps/server/src/persistence/Migrations.ts:148,286`
- 测试 新建 `apps/server/src/team/SetupGate.test.ts`

**Interfaces**

- 输入 validRoster(r,ready): boolean，SQLite SqlClient.SqlClient
- 输出 gate(state: Setup, action: Choice, valid: boolean): Setup，TeamStore.decide(workspace:string, revision:number, choice:Choice): Effect.Effect<Setup, Error>

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { gate } from "./SetupGate.ts";
test("A4 持久化组队状态与待发消息", () => {
  expect(gate("new", "cancel", false)).toBe("new");
  expect(gate("new", "confirm", false)).toBe("new");
  expect(gate("new", "skip", false)).toBe("solo");
  expect(gate("solo", "confirm", true)).toBe("team");
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/server/src/team/SetupGate.test.ts -t "A4 "`。预期因 gate 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
export type Setup = "new" | "solo" | "team";
export type Choice = "confirm" | "skip" | "cancel";
export function gate(state: Setup, action: Choice, valid: boolean): Setup {
  if (action === "skip") return "solo";
  return action === "confirm" && valid ? "team" : state;
}
```

- [ ] **4.** 将以下 DDL 分别放进迁移。

```sql
CREATE TABLE yc_workspace(workspace TEXT PRIMARY KEY, revision INTEGER NOT NULL, mode TEXT NOT NULL, draft TEXT, roster TEXT, policy TEXT NOT NULL);
CREATE TABLE yc_request(workspace TEXT, room TEXT, id TEXT, body TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(workspace,id));
CREATE TABLE yc_binding(workspace TEXT, room TEXT, member TEXT, thread TEXT NOT NULL UNIQUE, PRIMARY KEY(workspace,room,member));
CREATE TABLE yc_event(seq INTEGER PRIMARY KEY AUTOINCREMENT,workspace TEXT NOT NULL,room TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(workspace,room,id));
CREATE TABLE yc_delivery(workspace TEXT,room TEXT,msg TEXT,member TEXT,attempt INTEGER,command TEXT NOT NULL UNIQUE,state TEXT NOT NULL,run TEXT,PRIMARY KEY(workspace,room,msg,member,attempt));
CREATE TABLE yc_task(workspace TEXT,room TEXT,id TEXT,revision INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(workspace,room,id));
CREATE INDEX yc_replay ON yc_event(workspace,room,seq);
```

- [ ] **5.** 新增迁移并登记清单（基线最后为 135）。每条建表语句用一次 yield* sql，迁移由框架统一执行，先在空库和已有 135 的测试库验证。
- [ ] **6.** TeamStore 保存草案、已确认配置、版本和待发原文。用 sql.withTransaction 以 workspace 和 revision 作条件更新。零行返回版本冲突并要求刷新。
- [ ] **7.** 确认或跳过时同事务将 pending 转为 team-ready 或 solo-ready。重放使用原 request ID，cancel 不清除原文也不触发投递。单人交给原会话入口。
- [ ] **8.** 用两个并发确认和一次重启验证只有一个 ready 请求。重新组队不重放已消费的消息。
- [ ] **9.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/server/src/team/SetupGate.test.ts
vp.cmd run check apps/server/src/team/SetupGate.ts apps/server/src/team/SetupGate.test.ts apps/server/src/persistence/Migrations.ts apps/server/src/persistence/Migrations/136_DeskTeam.ts apps/server/src/team/TeamStore.ts
```

- [ ] **10.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/server/src/team/SetupGate.ts apps/server/src/team/SetupGate.test.ts apps/server/src/persistence/Migrations.ts apps/server/src/persistence/Migrations/136_DeskTeam.ts apps/server/src/team/TeamStore.ts
git diff --cached --check
git commit -m "YC Desk A4 持久化组队状态与待发消息"
```

## B · 团队执行器

### Task 5 · B5 显式提及与无负责人智能路由

**Files**

- 新增 `apps/server/src/team/Route.ts`、`apps/server/src/team/RouterSession.ts`
- 测试 新建 `apps/server/src/team/Route.test.ts`

**Interfaces**

- 输入 已确认 Roster，收件人 ID 来自编辑器选择或经校验的模型结构化输出
- 输出 route(x: Route): string[] | null，null 表示等待用户指定

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { route } from "./Route.ts";
test("B5 显式提及与无负责人智能路由", () => {
  const x = { members: ["a", "b"], to: [], leader: null, auto: true, picks: ["b", "a", "b"] };
  expect(route(x)).toEqual(["b", "a"]);
  expect(route({ ...x, auto: false })).toBeNull();
  expect(route({ ...x, to: ["b"], leader: "a" })).toEqual(["b"]);
  expect(route({ ...x, to: ["ghost"] })).toBeNull();
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/server/src/team/Route.test.ts -t "B5 "`。预期因 route 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
type Route = {
  members: string[];
  to: string[];
  leader: string | null;
  auto: boolean;
  picks: string[];
};
export function route(x: Route): string[] | null {
  const ids = x.to.length ? x.to : !x.auto ? [] : x.leader ? [x.leader] : x.picks;
  return ids.length && ids.every((id) => x.members.includes(id)) ? [...new Set(ids)] : null;
}
```

- [ ] **4.** @所有人 先展开当前成员快照。手动模式未点名时不调用模型。正文、代码、附件中的 @ 不生成目标。任一无效目标都提示用户，不降级成广播。
- [ ] **5.** 仅自动模式且无显式目标、无负责人时，调用用户选定的本机路由实例。以只读、无工具、独立上下文提交需求和成员职责负载，要求输出 {picks:string[],reason:string,ambiguous:boolean}，验证后记录理由。
- [ ] **6.** 复用 ThreadManagementService.sendToThread 的 outputSchema 与 freshContext，队列模式等待受验证结果。若无安全只读能力、超时、歧义或无效输出，返回 null。用户改派将旧路由版本作废。
- [ ] **7.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/server/src/team/Route.test.ts
vp.cmd run check apps/server/src/team/Route.ts apps/server/src/team/Route.test.ts apps/server/src/team/RouterSession.ts
```

- [ ] **8.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/server/src/team/Route.ts apps/server/src/team/Route.test.ts apps/server/src/team/RouterSession.ts
git diff --cached --check
git commit -m "YC Desk B5 显式提及与无负责人智能路由"
```

### Task 6 · B6 分级授权与模式切换

**Files**

- 新增 `apps/server/src/team/Authority.ts`、`apps/server/src/team/PolicyStore.ts`
- 测试 新建 `apps/server/src/team/Authority.test.ts`

**Interfaces**

- 输入 工作区、成员、任务授权的交集和服务端确认的审批记录
- 输出 authorize(p: Policy): 'deny'|'ask'|'run'，策略版本变更须重新判定

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { authorize } from "./Authority.ts";
test("B6 分级授权与模式切换", () => {
  const p = {
    mode: "C",
    level: 2,
    allowed: true,
    write: true,
    sensitive: false,
    approved: false,
    planned: false,
    inWindow: true,
  } as const;
  expect(authorize(p)).toBe("ask");
  expect(authorize({ ...p, mode: "B" })).toBe("run");
  expect(authorize({ ...p, mode: "B", allowed: false })).toBe("deny");
  expect(authorize({ ...p, level: 0, approved: true })).toBe("deny");
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/server/src/team/Authority.test.ts -t "B6 "`。预期因 authorize 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
type Policy = {
  mode: "B" | "C";
  level: number;
  allowed: boolean;
  write: boolean;
  sensitive: boolean;
  approved: boolean;
  planned: boolean;
  inWindow: boolean;
};
export function authorize(p: Policy) {
  if (!p.allowed || !p.inWindow || (p.mode === "C" && p.level === 0 && p.write)) return "deny";
  if (p.sensitive && !p.approved) return "ask";
  if (p.mode === "B" || !p.write || p.approved) return "run";
  return p.level === 1 || (p.level === 2 && !p.planned) ? "ask" : "run";
}
```

- [ ] **4.** 策略默认 C。B 仅撤去可选的逐步确认，保留 C 等级和用户禁令。L3 限当前目标，L4 必须带截止时间或可观测完成条件。到期停止新动作。
- [ ] **5.** PolicyStore 只接受认证用户的按钮操作或明确的用户命令，拒绝转述与成员输入。审批绑定任务、动作摘要、计划版本和有效期，改变参数即失效。
- [ ] **6.** 把 allowed 绑定提供方可强制执行的运行模式、工具白名单与资源边界。无强制能力时拒绝写入。分派前、工具执行前和队列恢复时都核验，已在执行的动作请求停止并说明无法撤销。
- [ ] **7.** 覆盖 C→B→C、L1 单次、L2 计划变更、成员伪造授权和 B 模式敏感操作。
- [ ] **8.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/server/src/team/Authority.test.ts
vp.cmd run check apps/server/src/team/Authority.ts apps/server/src/team/Authority.test.ts apps/server/src/team/PolicyStore.ts
```

- [ ] **9.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/server/src/team/Authority.ts apps/server/src/team/Authority.test.ts apps/server/src/team/PolicyStore.ts
git diff --cached --check
git commit -m "YC Desk B6 分级授权与模式切换"
```

### Task 7 · B7 写入范围与文件冲突

**Files**

- 新增 `apps/server/src/team/FileClaims.ts`、`apps/server/src/team/FileLeaseStore.ts`、`apps/server/src/team/WorkspaceGuard.ts`
- 测试 新建 `apps/server/src/team/FileClaims.test.ts`

**Interfaces**

- 输入 authorize(p:Policy)，已解析为真实 Windows 路径的资源列表
- 输出 conflict(a: Claim,b: Claim): boolean，只有无冲突才可原子取得全部租约

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { conflict } from "./FileClaims.ts";
test("B7 写入范围与文件冲突", () => {
  const a = { path: "D:/P/out", write: true };
  expect(conflict(a, { path: "d:/p/out/a.docx", write: false })).toBe(true);
  expect(conflict(a, { path: "D:/P/out2", write: true })).toBe(false);
  expect(conflict({ ...a, write: false }, { ...a, write: false })).toBe(false);
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/server/src/team/FileClaims.test.ts -t "B7 "`。预期因 conflict 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
type Claim = { path: string; write: boolean };
export function conflict(a: Claim, b: Claim) {
  const norm = (s: string) => s.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase() + "/";
  const x = norm(a.path),
    y = norm(b.path);
  return (a.write || b.write) && (x.startsWith(y) || y.startsWith(x));
}
```

- [ ] **4.** WorkspaceGuard 对存在的文件及最近存在的父目录 realpath，验证项目边界，拒绝越界联接、设备路径和备用数据流，已有文件也比较卷与文件 ID。写前重验。
- [ ] **5.** 将按路径排序的全部租约记录进 yc_task.body，单一调度写事务内检查并获取，冲突排队。未知范围按整项目处理。无强制隔离时只用隔离副本或受控合并。
- [ ] **6.** 写前保留哈希与快照，提交时发现外部变化则保留副本并阻塞。新工作树只含提交版本，向用户明确说明。停止未确认时不可释放。
- [ ] **7.** 两个任务竞争同一文件只能有一个获租约。覆盖只读并行、两个独立输出及外部改写后拒绝覆盖。
- [ ] **8.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/server/src/team/FileClaims.test.ts
vp.cmd run check apps/server/src/team/FileClaims.ts apps/server/src/team/FileClaims.test.ts apps/server/src/team/FileLeaseStore.ts apps/server/src/team/WorkspaceGuard.ts
```

- [ ] **9.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/server/src/team/FileClaims.ts apps/server/src/team/FileClaims.test.ts apps/server/src/team/FileLeaseStore.ts apps/server/src/team/WorkspaceGuard.ts
git diff --cached --check
git commit -m "YC Desk B7 写入范围与文件冲突"
```

### Task 8 · B8 独立线程绑定和去重投递

**Files**

- 新增 `apps/server/src/team/Delivery.ts`、`apps/server/src/team/ThreadBridge.ts`
- 修改 `apps/server/src/team/TeamStore.ts`
- 测试 新建 `apps/server/src/team/Delivery.test.ts`

**Interfaces**

- 输入 ThreadManagementService.dispatch(command)，sendToThread(input:ThreadManagementSendInput)，hasReceipt(commandId)
- 输出 deliveryKey(room:string,message:string,member:string,attempt:number):string，数据库按 workspace 分区

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { deliveryKey } from "./Delivery.ts";
test("B8 独立线程绑定和去重投递", () => {
  expect(deliveryKey("r", "m", "a", 1)).not.toBe(deliveryKey("r", "m", "b", 1));
  expect(deliveryKey("r", "m", "a", 1)).not.toBe(deliveryKey("r", "m", "a", 2));
  expect(deliveryKey("r", "m", "a", 1)).toBe(deliveryKey("r", "m", "a", 1));
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/server/src/team/Delivery.test.ts -t "B8 "`。预期因 deliveryKey 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
export const deliveryKey = (room: string, message: string, member: string, attempt: number) =>
  JSON.stringify([room, message, member, attempt]);
```

- [ ] **4.** 在 ThreadBridge.ts 加入队列入口。

```ts
import type { ThreadManagementSendInput } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
export const sendQueued = (
  tm: ThreadManagementService["Service"],
  input: ThreadManagementSendInput,
) => tm.sendToThread({ ...input, mode: "queue" });
```

- [ ] **5.** 新增 ThreadBridge，先将 threadId、创建 commandId 和发送 commandId 在事务中预留，使用不同命名空间，重放读取相同值。成员替换须先关闭旧绑定并归档历史。
- [ ] **6.** 参考 apps/server/src/mcp/OrchestratorMcpService.ts:3712-3735 创建空线程，沿用项目、模型、工作树和工具策略。调用前复核环境、项目、成员及线程四者归属。不要调用依赖活动父运行的 delegateTask。
- [ ] **7.** 用以下桥接片段发送。input 由服务端构建，messageId 每个收件人唯一，createdBy 和 creationSource 来自真实来源。公共事件与待投递行同事务落库，提交后才执行 I/O。
- [ ] **8.** 故障注入在创建后和发送后分别中断。按 hasReceipt、线程记录和 run.id 对账，不明确则阻塞。断言重复请求只启动一次，同成员跨群聊获得不同线程。
- [ ] **9.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/server/src/team/Delivery.test.ts
vp.cmd run check apps/server/src/team/Delivery.ts apps/server/src/team/Delivery.test.ts apps/server/src/team/ThreadBridge.ts apps/server/src/team/TeamStore.ts
```

- [ ] **10.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/server/src/team/Delivery.ts apps/server/src/team/Delivery.test.ts apps/server/src/team/ThreadBridge.ts apps/server/src/team/TeamStore.ts
git diff --cached --check
git commit -m "YC Desk B8 独立线程绑定和去重投递"
```

### Task 9 · B9 任务图、并行领取与验收

**Files**

- 新增 `apps/server/src/team/ReadyTasks.ts`、`apps/server/src/team/Scheduler.ts`
- 修改 `apps/server/src/team/TeamStore.ts`
- 测试 新建 `apps/server/src/team/ReadyTasks.test.ts`

**Interfaces**

- 输入 任务输入为已授权成员 ID 与同群聊依赖 ID，投递由 ThreadBridge 处理
- 输出 ready(rows: readonly Job[],limit:number): string[]，返回可启动任务 ID

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { ready } from "./ReadyTasks.ts";
test("B9 任务图、并行领取与验收", () => {
  const a = { id: "a", member: "1", deps: [], state: "queued" };
  const b = { ...a, id: "b", member: "2" };
  const c = { ...a, id: "c", deps: ["a", "b"] };
  expect(ready([a, b, c], 2)).toEqual(["a", "b"]);
  expect(ready([{ ...a, state: "accepted" }, { ...b, state: "accepted" }, c], 2)).toEqual(["c"]);
  expect(() => ready([{ ...a, deps: ["a"] }], 1)).toThrow("cycle");
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/server/src/team/ReadyTasks.test.ts -t "B9 "`。预期因 ready 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
type Job = { id: string; member: string; deps: string[]; state: string };
export function ready(rows: readonly Job[], limit: number) {
  const map = new Map(rows.map((j) => [j.id, j] as const)),
    done = new Set<string>(),
    path = new Set<string>();
  if (map.size !== rows.length) throw Error("duplicate");
  function visit(id: string) {
    if (path.has(id)) throw Error("cycle");
    if (done.has(id)) return;
    const j = map.get(id);
    if (!j) throw Error("missing");
    path.add(id);
    j.deps.forEach(visit);
    path.delete(id);
    done.add(id);
  }
  rows.forEach((j) => visit(j.id));
  const busy = new Set(
    rows
      .filter((j) => ["claimed", "running", "stopping", "uncertain"].includes(j.state))
      .map((j) => j.member),
  );
  const out: string[] = [];
  for (const j of rows)
    if (
      out.length < limit &&
      j.state === "queued" &&
      !busy.has(j.member) &&
      j.deps.every((id) => map.get(id)?.state === "accepted")
    ) {
      busy.add(j.member);
      out.push(j.id);
    }
  return out;
}
```

- [ ] **4.** 简单问题直接投递。复杂任务让负责人或本机规划实例通过结构化输出返回任务标题、成员、依赖、验收人和文件范围。无可用实例则提供可编辑的手工拆解。
- [ ] **5.** 在同一事务读取图、校验版本，计算全机剩余容量 limit。按实例再检查并发、权限和文件租约，条件更新 queued→claimed，落入投递表。事务外并行启动，队列按成员公平轮转。
- [ ] **6.** 实际开始才显示 running。完成先到 review，验收通过才 accepted，退回时递增尝试。失败只阻塞后继，所有必要任务验收后创建唯一汇总事件。
- [ ] **7.** 两名同源成员用可控屏障证明第二个启动早于第一个结束。验证反序完成、重复验收、同成员串行、额满等待、失败分支互不影响。
- [ ] **8.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/server/src/team/ReadyTasks.test.ts
vp.cmd run check apps/server/src/team/ReadyTasks.ts apps/server/src/team/ReadyTasks.test.ts apps/server/src/team/Scheduler.ts apps/server/src/team/TeamStore.ts
```

- [ ] **9.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/server/src/team/ReadyTasks.ts apps/server/src/team/ReadyTasks.test.ts apps/server/src/team/Scheduler.ts apps/server/src/team/TeamStore.ts
git diff --cached --check
git commit -m "YC Desk B9 任务图、并行领取与验收"
```

### Task 10 · B10 成员定向交接与循环保护

**Files**

- 新增 `apps/server/src/team/Handoff.ts`、`apps/server/src/team/TeamRelay.ts`
- 修改 `apps/server/src/mcp/toolkits/orchestrator/tools.ts:94`、`apps/server/src/mcp/toolkits/orchestrator/handlers.ts:37`、`apps/server/src/mcp/McpToolExposure.ts`、`apps/server/src/mcp/OrchestratorMcpService.ts:217,3220`、`apps/server/src/mcp/toolkits/orchestrator/tools.test.ts`
- 测试 新建 `apps/server/src/team/Handoff.test.ts`

**Interfaces**

- 输入 服务端绑定的当前运行、上游链深度和已接收动作 ID
- 输出 wake(kind:string,depth:number,cap:number,seen:boolean):boolean

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { wake } from "./Handoff.ts";
test("B10 成员定向交接与循环保护", () => {
  expect(wake("progress", 0, 4, false)).toBe(false);
  expect(wake("mention", 4, 4, false)).toBe(false);
  expect(wake("mention", 1, 4, true)).toBe(false);
  expect(wake("review", 2, 4, false)).toBe(true);
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/server/src/team/Handoff.test.ts apps/server/src/mcp/toolkits/orchestrator/tools.test.ts -t "B10 "`。预期因 wake 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
export function wake(kind: string, depth: number, cap: number, seen: boolean) {
  return !seen && depth >= 0 && depth < cap && ["mention", "ready", "review"].includes(kind);
}
```

- [ ] **4.** 注册 yc_team_send，输入只允许 targetMemberId、text、replyTo、clientRequestId。用 McpToolAccess.actsAsCaller 从已认证 scope 找到活动线程与群聊，禁止自报发送人或跨群聊。
- [ ] **5.** 通过团队服务写入结构化事件，角色上下文仅附任务、相关结论及批准的文件引用。不广播私有线程全文。进度仅展示，普通文本里的 @ 不执行。
- [ ] **6.** 服务端累计自动接力深度，建议初值 4，可配置。循环或达到上限暂停链条并请求用户介入。重复动作只返回原收据，不提供 MCP 的适配器显示手工转交。
- [ ] **7.** 模拟两个同源成员互相点名、伪造身份、重复发送以及普通日志带 @，检查只新增合法投递。
- [ ] **8.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/server/src/team/Handoff.test.ts apps/server/src/mcp/toolkits/orchestrator/tools.test.ts
vp.cmd run check apps/server/src/team/Handoff.ts apps/server/src/team/Handoff.test.ts apps/server/src/mcp/toolkits/orchestrator/tools.ts apps/server/src/mcp/toolkits/orchestrator/handlers.ts apps/server/src/mcp/McpToolExposure.ts apps/server/src/mcp/OrchestratorMcpService.ts apps/server/src/mcp/toolkits/orchestrator/tools.test.ts apps/server/src/team/TeamRelay.ts
```

- [ ] **9.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/server/src/team/Handoff.ts apps/server/src/team/Handoff.test.ts apps/server/src/mcp/toolkits/orchestrator/tools.ts apps/server/src/mcp/toolkits/orchestrator/handlers.ts apps/server/src/mcp/McpToolExposure.ts apps/server/src/mcp/OrchestratorMcpService.ts apps/server/src/mcp/toolkits/orchestrator/tools.test.ts apps/server/src/team/TeamRelay.ts
git diff --cached --check
git commit -m "YC Desk B10 成员定向交接与循环保护"
```

### Task 11 · B11 停止、改派和重启对账

**Files**

- 新增 `apps/server/src/team/Recovery.ts`
- 修改 `apps/server/src/team/Scheduler.ts`、`apps/server/src/team/ThreadBridge.ts`、`apps/server/src/team/TeamStore.ts`
- 测试 新建 `apps/server/src/team/Recovery.test.ts`

**Interfaces**

- 输入 interruptThread(input:ThreadManagementInterruptInput)，已记录的 runId 与命令收据
- 输出 reconcile(status:string,receipt:boolean): 'active'|'terminal'|'uncertain'|'dispatch'

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { reconcile } from "./Recovery.ts";
test("B11 停止、改派和重启对账", () => {
  expect(reconcile("stopping", true)).toBe("active");
  expect(reconcile("missing", true)).toBe("uncertain");
  expect(reconcile("neverSent", false)).toBe("dispatch");
  expect(reconcile("cancelled", true)).toBe("terminal");
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/server/src/team/Recovery.test.ts -t "B11 "`。预期因 reconcile 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
export function reconcile(status: string, receipt: boolean) {
  if (["running", "stopping", "queued"].includes(status)) return "active";
  if (["completed", "failed", "cancelled"].includes(status)) return "terminal";
  return !receipt && status === "neverSent" ? "dispatch" : "uncertain";
}
```

- [ ] **4.** 把真实提供方状态映射到本模块词汇。neverSent 仅限持久化的未出队记录。丢失收据或处于调用窗口的记录进入 uncertain，不自动重试。
- [ ] **5.** 暂停团队先关闭新领取，对每个已启动任务按 projectId、threadId、commandId、runId 调 interruptThread。请求发出后显示停止中，确认终态才释放租约。
- [ ] **6.** 重新分配要版本匹配且旧写者停止，旧尝试的迟到事件只归档。恢复前重新授权。ACP 两类错误提示用户在同一会话重试。
- [ ] **7.** 回放在途重启、重复取消、无暂停能力、恢复报错及旧运行迟到。核对没有新建替代会话。
- [ ] **8.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/server/src/team/Recovery.test.ts
vp.cmd run check apps/server/src/team/Recovery.ts apps/server/src/team/Recovery.test.ts apps/server/src/team/Scheduler.ts apps/server/src/team/ThreadBridge.ts apps/server/src/team/TeamStore.ts
```

- [ ] **9.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/server/src/team/Recovery.ts apps/server/src/team/Recovery.test.ts apps/server/src/team/Scheduler.ts apps/server/src/team/ThreadBridge.ts apps/server/src/team/TeamStore.ts
git diff --cached --check
git commit -m "YC Desk B11 停止、改派和重启对账"
```

## C · 桌面接入和验收

### Task 12 · C12 接通本地 RPC、团队服务和事件重放

**Files**

- 新增 `packages/contracts/src/DeskWire.ts`、`apps/server/src/team/TeamService.ts`
- 修改 `apps/server/src/orchestration-v2/runtimeLayer.ts:318-433`、`packages/contracts/src/rpc.ts:695,2605,2797`、`packages/contracts/src/index.ts`、`packages/contracts/src/clientRpcPermissions.ts:90`、`apps/server/src/auth/RpcAuthorization.ts:146`、`apps/server/src/ws.ts:2070,3199`、`apps/server/src/ws.test.ts:1676`、`packages/client-runtime/src/state/server.ts:2218,2590`
- 测试 新建 `packages/contracts/src/DeskWire.test.ts`

**Interfaces**

- 输入 workspace、room、requestId、revision、经当前连接验证的本地项目权限
- 输出 acceptScope(local:boolean,allowed:boolean,actual:string,requested:string):boolean。TeamService.command(DeskCommand) → Effect.Effect<DeskReceipt,DeskError>，subscribe(DeskCursor) → Stream.Stream<DeskEvent,DeskError>

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { acceptScope } from "./DeskWire.ts";
test("C12 接通本地 RPC、团队服务和事件重放", () => {
  expect(acceptScope(true, true, "p", "p")).toBe(true);
  expect(acceptScope(false, true, "p", "p")).toBe(false);
  expect(acceptScope(true, true, "p", "q")).toBe(false);
  expect(acceptScope(true, false, "p", "p")).toBe(false);
});
```

- [ ] **2.** 运行 `vp.cmd test run packages/contracts/src/DeskWire.test.ts apps/server/src/ws.test.ts -t "C12 "`。预期因 acceptScope 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
export function acceptScope(local: boolean, allowed: boolean, actual: string, requested: string) {
  return local && allowed && actual === requested;
}
```

- [ ] **4.** 在 DeskWire.ts 加入 RPC 契约。

```ts
import * as Schema from "effect/Schema";
const scope = { projectId: Schema.String, room: Schema.String };
export const DeskCursor = Schema.Struct({ ...scope, after: Schema.Number });
export const DeskCommand = Schema.Struct({
  ...scope,
  requestId: Schema.String,
  revision: Schema.Number,
  action: Schema.Literals([
    "draft",
    "choose",
    "post",
    "assign",
    "approve",
    "policy",
    "stop",
    "resume",
    "review",
  ]),
  body: Schema.Json,
});
export const DeskReceipt = Schema.Struct({ id: Schema.String, revision: Schema.Number });
export const DeskEvent = Schema.Struct({
  ...scope,
  seq: Schema.Number,
  id: Schema.String,
  kind: Schema.String,
  body: Schema.Json,
});
export const DeskError = Schema.Struct({ code: Schema.String, message: Schema.String });
export type DeskCursor = typeof DeskCursor.Type;
export type DeskCommand = typeof DeskCommand.Type;
export type DeskReceipt = typeof DeskReceipt.Type;
export type DeskEvent = typeof DeskEvent.Type;
export type DeskError = typeof DeskError.Type;
```

- [ ] **5.** 将下方线格式定义在 DeskWire。action 必须再按动作 Schema 解码，禁止原样执行 JSON。注册 WS_METHODS.deskCommand 与 deskSubscribe、Rpc.make 和 RPC 组，错误联合包含 EnvironmentAuthorizationError。
- [ ] **6.** 在 runtimeLayer 注入 TeamStore、线程管理、提供方注册和认证后的本机项目范围，使用单一调度实例。WS 入口用已认证上下文验证权限和房间归属，禁止从客户端字段判断 local。写用 AuthOrchestrationOperateScope，读用 AuthOrchestrationReadScope，远端两者都拒绝。
- [ ] **7.** command 先校验幂等键与 revision，再按下表执行已有模块。订阅按 seq 回放，先注册实时缓冲再补历史并按序去重，断线从最后已应用的 seq 恢复。
- [ ] **8.** 客户端在 server.ts 注册 createEnvironmentRpcCommand 与 createEnvironmentRpcSubscriptionAtomFamily，分区键包括 environmentId、projectId 和 room，切换时取消旧订阅。
- [ ] **9.** 扩展 ws.test.ts 模拟两项目、无权限、重复命令和首次订阅期间新增事件。检查其他项目不可见且只出现一次。
- [ ] **10.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run packages/contracts/src/DeskWire.test.ts apps/server/src/ws.test.ts
vp.cmd run check packages/contracts/src/DeskWire.ts packages/contracts/src/DeskWire.test.ts apps/server/src/team/TeamService.ts apps/server/src/orchestration-v2/runtimeLayer.ts packages/contracts/src/rpc.ts packages/contracts/src/index.ts packages/contracts/src/clientRpcPermissions.ts apps/server/src/auth/RpcAuthorization.ts apps/server/src/ws.ts apps/server/src/ws.test.ts packages/client-runtime/src/state/server.ts
```

- [ ] **11.** 检查仅含本任务的变更后提交。

```powershell
git add -- packages/contracts/src/DeskWire.ts packages/contracts/src/DeskWire.test.ts apps/server/src/team/TeamService.ts apps/server/src/orchestration-v2/runtimeLayer.ts packages/contracts/src/rpc.ts packages/contracts/src/index.ts packages/contracts/src/clientRpcPermissions.ts apps/server/src/auth/RpcAuthorization.ts apps/server/src/ws.ts apps/server/src/ws.test.ts packages/client-runtime/src/state/server.ts
git diff --cached --check
git commit -m "YC Desk C12 接通本地 RPC、团队服务和事件重放"
```

### Task 13 · C13 第二版桌面外壳与首次组队

**Files**

- 新增 `apps/web/src/components/team/SetupView.ts`、`apps/web/src/components/team/TeamSetup.tsx`、`apps/web/src/components/team/TeamShell.tsx`
- 修改 `apps/web/src/components/Sidebar.tsx:969`、`apps/web/src/components/ChatView.tsx:4110,4321`、`apps/web/src/components/ChatView.browser.test.tsx`、`apps/web/src/i18n/translations/en.json`、`apps/web/src/i18n/translations/zh.json`
- 测试 新建 `apps/web/src/components/team/SetupView.test.ts`

**Interfaces**

- 输入 DeskEvent，工作区组队状态和候选列表，单人路径保持原组件
- 输出 setupView(mode:string,editing:boolean): 'setup'|'solo'|'team'，TeamSetup 与 TeamShell 接受已解码快照和命令回调

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { setupView } from "./SetupView.ts";
test("C13 第二版桌面外壳与首次组队", () => {
  expect(setupView("new", false)).toBe("setup");
  expect(setupView("solo", false)).toBe("solo");
  expect(setupView("team", true)).toBe("setup");
  expect(setupView("team", false)).toBe("team");
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/web/src/components/team/SetupView.test.ts apps/web/src/components/ChatView.browser.test.tsx -t "C13 "`。预期因 setupView 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
export function setupView(mode: string, editing: boolean) {
  return editing || (mode !== "solo" && mode !== "team") ? "setup" : mode;
}
```

- [ ] **4.** 在 ChatView.browser.test.tsx 以本地新工作区夹具提交首条输入，确认组队、手动、跳过三入口可用，取消后没有正式投递。
- [ ] **5.** 只在已识别的本地 YC Desk 容器渲染新外壳。加载中禁用提交，单人模式沿用原组件。项目菜单提供重新配置、切回单人以及待处理原文入口。
- [ ] **6.** TeamSetup 用受控表单编辑成员和可选负责人。讨论模式显式挑选本地顾问，用独立只读线程基于目标和候选生成 Roster 草案，用户可继续讨论。禁止工具和项目写入，缺少保障时只开放手动与跳过。
- [ ] **7.** 按 1440×900 参考图设置深色画布、328px 悬浮左栏、约 900px 居中对话、圆角输入区。窄屏折叠左栏，保持键盘可达和焦点返回，状态不能只靠颜色。角色和模型不得硬编码。
- [ ] **8.** 所有标签经现有 i18n 流程生成并核对中文英文。验证首次确认、空候选、取消、重开、成员掉线、终端和历史会话。
- [ ] **9.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/web/src/components/team/SetupView.test.ts apps/web/src/components/ChatView.browser.test.tsx
vp.cmd run check apps/web/src/components/team/SetupView.ts apps/web/src/components/team/SetupView.test.ts apps/web/src/components/team/TeamSetup.tsx apps/web/src/components/team/TeamShell.tsx apps/web/src/components/Sidebar.tsx apps/web/src/components/ChatView.tsx apps/web/src/components/ChatView.browser.test.tsx
```

- [ ] **10.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/web/src/components/team/SetupView.ts apps/web/src/components/team/SetupView.test.ts apps/web/src/components/team/TeamSetup.tsx apps/web/src/components/team/TeamShell.tsx apps/web/src/components/Sidebar.tsx apps/web/src/components/ChatView.tsx apps/web/src/components/ChatView.browser.test.tsx apps/web/src/i18n/translations/en.json apps/web/src/i18n/translations/zh.json
git diff --cached --check
git commit -m "YC Desk C13 第二版桌面外壳与首次组队"
```

### Task 14 · C14 群聊时间线、路由和权限控制

**Files**

- 新增 `apps/web/src/components/team/Timeline.ts`、`apps/web/src/components/team/TeamConversation.tsx`
- 修改 `apps/web/src/components/team/TeamShell.tsx`、`apps/web/src/components/chat/ChatComposer.tsx:685,4447`、`apps/web/src/components/chat/ThreadTimeline.tsx:20`、`apps/web/src/components/ChatView.browser.test.tsx`、`apps/web/src/i18n/translations/en.json`、`apps/web/src/i18n/translations/zh.json`
- 测试 新建 `apps/web/src/components/team/Timeline.test.ts`

**Interfaces**

- 输入 DeskEvent 按 (environmentId,projectId,room) 隔离，post 传结构化 to 和正文
- 输出 mergeEvents<T extends {seq:number;id:string}>(a:readonly T[],b:readonly T[]):T[]

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { mergeEvents } from "./Timeline.ts";
test("C14 群聊时间线、路由和权限控制", () => {
  const a = { id: "a", seq: 3 },
    b = { id: "b", seq: 7 };
  expect(mergeEvents([b], [a, b])).toEqual([a, b]);
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/web/src/components/team/Timeline.test.ts apps/web/src/components/ChatView.browser.test.tsx -t "C14 "`。预期因 mergeEvents 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
export function mergeEvents<T extends { seq: number; id: string }>(
  a: readonly T[],
  b: readonly T[],
): T[] {
  return [...new Map([...a, ...b].map((x) => [x.id, x] as const)).values()].sort(
    (x, y) => x.seq - y.seq,
  );
}
```

- [ ] **4.** 在团队输入区复用原输入控件，选择成员生成可删除的 ID 标签。粘贴同样文字时不得生成目标。只让一种提交回调生效，Enter 与按钮使用同一请求 ID。
- [ ] **5.** 按事件序号展示姓名、职责、回复、路由原因、状态和成果。相同 runId 的增量合并到同一消息，原始事件 ID 保持独立。成员私有工具日志默认不展示。
- [ ] **6.** 加入手动和智能切换、B/C 当前作用范围、单成员停止和暂停全队。成员消息不允许触发切换。团队权限变更待收据后更新，失败恢复旧值。
- [ ] **7.** 对话底部保留 @、模式和停止入口。验证双成员流式交错、滚动回看、断线重复事件、点击定位成员和切回单人。
- [ ] **8.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/web/src/components/team/Timeline.test.ts apps/web/src/components/ChatView.browser.test.tsx
vp.cmd run check apps/web/src/components/team/Timeline.ts apps/web/src/components/team/Timeline.test.ts apps/web/src/components/team/TeamConversation.tsx apps/web/src/components/team/TeamShell.tsx apps/web/src/components/chat/ChatComposer.tsx apps/web/src/components/chat/ThreadTimeline.tsx apps/web/src/components/ChatView.browser.test.tsx
```

- [ ] **9.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/web/src/components/team/Timeline.ts apps/web/src/components/team/Timeline.test.ts apps/web/src/components/team/TeamConversation.tsx apps/web/src/components/team/TeamShell.tsx apps/web/src/components/chat/ChatComposer.tsx apps/web/src/components/chat/ThreadTimeline.tsx apps/web/src/components/ChatView.browser.test.tsx apps/web/src/i18n/translations/en.json apps/web/src/i18n/translations/zh.json
git diff --cached --check
git commit -m "YC Desk C14 群聊时间线、路由和权限控制"
```

### Task 15 · C15 看板和对话共用一份任务状态

**Files**

- 新增 `apps/web/src/components/team/Board.ts`、`apps/web/src/components/team/TaskBoard.tsx`
- 修改 `apps/web/src/components/team/TeamShell.tsx`、`apps/web/src/components/ChatView.browser.test.tsx`、`apps/web/src/i18n/translations/en.json`、`apps/web/src/i18n/translations/zh.json`
- 测试 新建 `apps/web/src/components/team/Board.test.ts`

**Interfaces**

- 输入 团队事件中的任务 ID、revision、state、owner、deps、attempt、artifact、error
- 输出 column(state:string) → 'waiting'|'running'|'review'|'done'|'attention'

- [ ] **1.** 在测试文件加入下列断言。使用文件头约定的 Vitest 导入。

```ts
import { column } from "./Board.ts";
test("C15 看板和对话共用一份任务状态", () => {
  expect(column("stopping")).toBe("running");
  expect(column("accepted")).toBe("done");
  expect(column("uncertain")).toBe("attention");
  expect(column("review")).toBe("review");
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/web/src/components/team/Board.test.ts apps/web/src/components/ChatView.browser.test.tsx -t "C15 "`。预期因 column 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
export function column(state: string) {
  if (state === "accepted") return "done";
  if (state === "review") return "review";
  if (["running", "stopping", "claimed"].includes(state)) return "running";
  return ["queued", "blocked"].includes(state) ? "waiting" : "attention";
}
```

- [ ] **4.** 在 TeamShell 顶部切换对话和看板，保留输入草稿和订阅。只更新更高 revision 的任务，块内保留具体状态、依赖、错误及负责成员。
- [ ] **5.** 将修改分工、等待审批、暂停、恢复、验收、退回与重试关联到相同任务和当前尝试。版本冲突重新读取，禁用不合法动作。
- [ ] **6.** 在浏览器测试中从对话切到看板改派再返回，确认归属一致、重复验收不启动两次，失败分支仍能查看成果。工作流编辑入口留到第二阶段。
- [ ] **7.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/web/src/components/team/Board.test.ts apps/web/src/components/ChatView.browser.test.tsx
vp.cmd run check apps/web/src/components/team/Board.ts apps/web/src/components/team/Board.test.ts apps/web/src/components/team/TaskBoard.tsx apps/web/src/components/team/TeamShell.tsx apps/web/src/components/ChatView.browser.test.tsx
```

- [ ] **8.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/web/src/components/team/Board.ts apps/web/src/components/team/Board.test.ts apps/web/src/components/team/TaskBoard.tsx apps/web/src/components/team/TeamShell.tsx apps/web/src/components/ChatView.browser.test.tsx apps/web/src/i18n/translations/en.json apps/web/src/i18n/translations/zh.json
git diff --cached --check
git commit -m "YC Desk C15 看板和对话共用一份任务状态"
```

### Task 16 · C16 双成员并行、停机与恢复验收

**Files**

- 新增 `apps/server/src/team/TeamFlow.test.ts`、`docs/superpowers/verification/yc-desk-phase1.md`
- 修改 `apps/server/src/ws.test.ts`、`apps/web/src/components/ChatView.browser.test.tsx`
- 测试 新建 `apps/server/src/team/TeamFlow.test.ts`

**Interfaces**

- 输入 真实 TeamService + 可控线程适配器，事件顺序用单调计数器，不用墙钟
- 输出 仅测试使用 overlap(a:Span,b:Span):boolean 与可复核的桌面验收记录

- [ ] **1.** 在测试文件加入下列断言。先在同文件调用尚未定义的 overlap。

```ts
test("C16 双成员并行、停机与恢复验收", () => {
  expect(overlap({ start: 1, end: 4 }, { start: 2, end: 3 })).toBe(true);
  expect(overlap({ start: 1, end: 2 }, { start: 2, end: 3 })).toBe(false);
});
```

- [ ] **2.** 运行 `vp.cmd test run apps/server/src/team/TeamFlow.test.ts apps/server/src/ws.test.ts apps/web/src/components/ChatView.browser.test.tsx -t "C16 "`。预期因 overlap 未定义或缺少导出而失败。
- [ ] **3.** 在核心文件写入以下最小实现。

```ts
type Span = { start: number; end: number };
function overlap(a: Span, b: Span) {
  return Math.max(a.start, b.start) < Math.min(a.end, b.end);
}
```

- [ ] **4.** 将 overlap 写在 TeamFlow.test.ts 内，不增加生产导出。用两个 Deferred 作为进入和释放信号，两个进入信号都收到后才释放执行。断言实际记录区间重叠，串行实现应在测试超时失败。
- [ ] **5.** 复跑无负责人固定点名、智能路由歧义、一次交接、汇总门控、停止后重启及重复收据场景。对原会话补丁复跑两类错误，确认无替代线程。
- [ ] **6.** 使用隔离测试目录和模拟提供方先完成整条链。真实 CLI 仅在明确允许使用额度时做最小只读验证，报告不能把模拟并发写成实测并发。
- [ ] **7.** 在验收记录填写版本、测试环境、通过数、失败用例、提供方限制、两次启动与结束事件、原版路径写入检查、单人回归和未覆盖项。不得提交私人路径、提示词或令牌。
- [ ] **8.** 运行下列命令。预期用例通过、变更文件无格式与类型错误。若上游套件有独立失败，记录基线对照，不将失败算通过。

```powershell
vp.cmd test run apps/server/src/team/TeamFlow.test.ts apps/server/src/ws.test.ts apps/web/src/components/ChatView.browser.test.tsx
vp.cmd run check apps/server/src/team/TeamFlow.test.ts apps/server/src/ws.test.ts apps/web/src/components/ChatView.browser.test.tsx
```

- [ ] **9.** 检查仅含本任务的变更后提交。

```powershell
git add -- apps/server/src/team/TeamFlow.test.ts docs/superpowers/verification/yc-desk-phase1.md apps/server/src/ws.test.ts apps/web/src/components/ChatView.browser.test.tsx
git diff --cached --check
git commit -m "YC Desk C16 双成员并行、停机与恢复验收"
```

## 组件边界和真实并行判定

C13–C15 的组件接收投影和回调，避免在渲染函数内创建线程。把以下类型放入 TeamShell.tsx。props 的 setup、conversation 和 board 分别由 TeamSetup、TeamConversation 和 TaskBoard 渲染。父容器持有草稿与订阅。未配置时仍可从编辑区返回引导页，不能落入单人分支。取自 i18n 的标签按 props 注入。

```tsx
import type { ReactNode } from "react";
export type ShellProps = {
  mode: "setup" | "solo" | "team";
  tab: "conversation" | "board";
  setup: ReactNode;
  solo: ReactNode;
  conversation: ReactNode;
  board: ReactNode;
  sidebar: ReactNode;
  labels: { conversation: string; board: string };
  select: (tab: "conversation" | "board") => void;
};
export function TeamShell(p: ShellProps) {
  if (p.mode === "solo") return <>{p.solo}</>;
  if (p.mode === "setup") return <>{p.setup}</>;
  return (
    <div className="flex h-full min-w-0 bg-[#101113]">
      <aside className="m-4 hidden w-[328px] shrink-0 rounded-2xl border border-white/10 bg-[#151618] lg:block">
        {p.sidebar}
      </aside>
      <section className="mx-auto flex min-w-0 max-w-[900px] flex-1 flex-col">
        <nav>
          {(["conversation", "board"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              aria-pressed={tab === p.tab}
              onClick={() => p.select(tab)}
            >
              {p.labels[tab]}
            </button>
          ))}
        </nav>
        {p.tab === "conversation" ? p.conversation : p.board}
      </section>
    </div>
  );
}
```

桌面窄屏将 sidebar 移至现有可关闭的抽屉，不能靠 hidden 令项目入口消失。集成用例在 ChatView.browser.test.tsx 使用现有 render 夹具和可访问名称。TeamShell 的最小浏览器回归可在同一套件直接执行，组件从 ./team/TeamShell 导入，render 沿用该文件导入。

```tsx
it("keeps an unconfigured workspace behind setup", async () => {
  await using _app = await render(
    <TeamShell
      mode="setup"
      tab="conversation"
      setup={<button>组队</button>}
      solo={<button>发送</button>}
      conversation={null}
      board={null}
      sidebar={null}
      labels={{ conversation: "对话", board: "看板" }}
      select={() => {}}
    />,
  );
  await expect.element(page.getByRole("button", { name: "组队" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "发送" })).not.toBeInTheDocument();
});
```

B9 与 C16 共享下列可控探针。将 start 作为线程适配器实际开始处理请求时的回调，而非发出 RPC 时的回调。集成测试启动两个同实例的不同成员，依次等待 entered、释放、两条终态。把测试层的 Provider 事件映射为 start("a") 和 start("b")。只有一个成员获调度时测试应因自身超时失败，清理时必须解除闸门。禁止睡眠猜测并发。

```ts
function makeProbe() {
  const both = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const starts = new Map<string, number>();
  const spans = new Map<string, { start: number; end: number }>();
  let seq = 0;
  return {
    entered: both.promise,
    release: () => release.resolve(),
    spans,
    async start(id: string) {
      if (starts.has(id)) throw Error("duplicate run");
      const start = ++seq;
      starts.set(id, start);
      if (starts.size === 2) both.resolve();
      await release.promise;
      spans.set(id, { start, end: ++seq });
    },
  };
}
```

## 结束检查与追溯

| 设计节          | 任务                | 必须能出示的证据                               |
| --------------- | ------------------- | ---------------------------------------------- |
| §1 产品边界     | A1、C16             | 双开、锁、数据库目录、原更新源关闭、单人回归   |
| §2 工作区       | A2–A4、C13          | 无候选、可跳过、重新组队、首条只发一次         |
| §3 执行边界     | B8、C12             | 无活动父线程也能投递，原委派校验未放宽         |
| §4 并行与交接   | B5、B8–B11、C14–C16 | 两个相交运行区间、一次交接、依赖验收、汇总唯一 |
| §5 权限与故障   | B6、B7、B11         | 降权拦截、冲突保护、恢复错误不重放             |
| §6 记忆与工具   | A3、B6、B10         | 最小上下文、工具白名单、无新长期自动写入       |
| §7–8 界面与验收 | C13–C16             | 第二版视觉基准、失败证据、真实与模拟分开       |

- [ ] 运行以下检查，在验收文件记录各自退出码。只比较本轮相对设计提交的改动，另在推送前运行仓库要求的默认检查。不要为消除已知 Windows EPERM 跳过断言。
- [ ] 在原版仍在运行时只启动隔离的 YC Desk 实例，确认旧应用协议和用户数据不变。只有完成桌面场景才能称为可用。
- [ ] 检查暂存文件没有 local-runtime、个人记忆、运行日志、令牌和本机数据库。阶段提交不自动发布安装包。

```powershell
vp.cmd run i18n:check
vp.cmd run check:changed ae52dcc9
git diff --check ae52dcc9 HEAD
git status -sb
```
