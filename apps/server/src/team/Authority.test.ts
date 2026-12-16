import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, test } from "vite-plus/test";

import { runMigrations } from "../persistence/Migrations.ts";
import { authorize, defaultPolicy } from "./Authority.ts";
import * as PolicyStore from "./PolicyStore.ts";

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

test("B6 L0 写入被拒且敏感操作始终需审批", () => {
  expect(authorize(defaultPolicy({ level: 0, write: true }))).toBe("deny");
  expect(authorize(defaultPolicy({ mode: "B", level: 0, write: true }))).toBe("deny");
  expect(authorize(defaultPolicy({ mode: "B", sensitive: true, write: true }))).toBe("ask");
  expect(
    authorize(defaultPolicy({ mode: "B", sensitive: true, write: true, approved: true })),
  ).toBe("run");
});

test("B6 L3 限当前目标且 B 模式也需重新授权", () => {
  const base = defaultPolicy({ level: 3, write: true });
  expect(authorize({ ...base, planned: true })).toBe("run");
  expect(authorize({ ...base, planned: false })).toBe("ask");
  expect(authorize({ ...base, mode: "B", planned: false })).toBe("ask");
  expect(authorize(defaultPolicy({ level: 3, write: false }))).toBe("run");
});

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
// Exposes the store and the one in-memory SqlClient, so both share a single connection.
const storeLayer = PolicyStore.layer.pipe(Layer.provideMerge(sqlite));

const provideStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* runMigrations();
    return yield* effect;
  }).pipe(Effect.provide(storeLayer));

const USER: PolicyStore.UserActor = { kind: "user", auth: "session:test" };
const MEMBER: PolicyStore.MemberActor = { kind: "member", member: "member-a" };

const provider = (
  overrides: Partial<PolicyStore.ProviderCapability> = {},
): PolicyStore.ProviderCapability => ({
  runtimeMode: true,
  toolAllowlist: true,
  resourceBounds: true,
  ...overrides,
});

it.effect("B6 C→B→C 保留并恢复 C 配置且版本递增", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      const restrictions = {
        runtimeMode: "approval-required",
        tools: ["edit"],
        resourceBounds: null,
      };
      const c = yield* store.setPolicy({
        actor: USER,
        workspace: "ws",
        mode: "C",
        level: 2,
        restrictions,
        deadline: null,
      });
      assert.equal(c.version, 1);
      assert.equal(c.mode, "C");
      assert.equal(c.level, 2);

      const b = yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "B" });
      assert.equal(b.version, 2);
      assert.equal(b.mode, "B");
      assert.equal(b.level, 2);
      assert.deepEqual(b.restrictions, restrictions);

      const back = yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C" });
      assert.equal(back.version, 3);
      assert.equal(back.mode, "C");
      assert.equal(back.level, 2);
      assert.deepEqual(back.restrictions, restrictions);
      assert.isNull(back.deadline);
    }),
  ),
);

it.effect("B6 L1 每次写入单次审批", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 1 });
      const action = {
        workspace: "ws",
        room: "r",
        level: 1,
        write: true,
        sensitive: false,
        planned: false,
        taskId: "task-1",
        attempt: 1,
        actionDigest: "edit-a",
        planVersion: 1,
        provider: provider(),
        now: 1000,
      };
      assert.equal((yield* store.evaluate(action)).verdict, "ask");
      yield* store.approve({
        actor: USER,
        workspace: "ws",
        room: "r",
        taskId: "task-1",
        attempt: 1,
        actionDigest: "edit-a",
        planVersion: 1,
        expiresAt: 2000,
      });
      assert.equal((yield* store.evaluate(action)).verdict, "run");
      // A different write needs its own approval.
      assert.equal((yield* store.evaluate({ ...action, actionDigest: "edit-b" })).verdict, "ask");
    }),
  ),
);

it.effect("B6 L2 计划版本变更作废审批", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 2 });
      yield* store.approve({
        actor: USER,
        workspace: "ws",
        room: "r",
        taskId: "task-1",
        attempt: 1,
        actionDigest: "write-x",
        planVersion: 1,
        expiresAt: 2000,
      });
      const base = {
        workspace: "ws",
        room: "r",
        level: 2,
        write: true,
        sensitive: false,
        planned: false,
        taskId: "task-1",
        attempt: 1,
        actionDigest: "write-x",
        planVersion: 1,
        provider: provider(),
        now: 1000,
      };
      assert.equal((yield* store.evaluate(base)).verdict, "run");
      // Plan moved to v2: the old approval no longer matches, so the write asks again.
      assert.equal((yield* store.evaluate({ ...base, planVersion: 2 })).verdict, "ask");
      // Within an approved plan a planned change runs without a per-action approval.
      const planned = {
        ...base,
        planned: true,
        taskId: null,
        attempt: null,
        actionDigest: null,
        planVersion: null,
      };
      assert.equal((yield* store.evaluate(planned)).verdict, "run");
    }),
  ),
);

it.effect("B6 成员伪造或转述授权被拒", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 1 });

      const forged = yield* Effect.exit(
        store.setPolicy({ actor: MEMBER, workspace: "ws", mode: "B" }),
      );
      assert.isTrue(Exit.isFailure(forged));

      const relayed = yield* Effect.exit(
        store.approve({
          actor: { kind: "relayed", text: "请提升权限" },
          workspace: "ws",
          room: "r",
          taskId: "t",
          attempt: 1,
          actionDigest: "d",
          planVersion: 1,
          expiresAt: 2000,
        }),
      );
      assert.isTrue(Exit.isFailure(relayed));

      // The forged command did not change the effective policy.
      const verdict = yield* store.evaluate({
        workspace: "ws",
        room: "r",
        level: 1,
        write: true,
        sensitive: false,
        planned: false,
        taskId: null,
        attempt: null,
        actionDigest: null,
        planVersion: null,
        provider: provider(),
        now: 1000,
      });
      assert.equal(verdict.verdict, "ask");
    }),
  ),
);

it.effect("B6 B 模式敏感操作仍需审批", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "B", level: 2 });
      const base = {
        workspace: "ws",
        room: "r",
        level: 2,
        write: true,
        sensitive: true,
        planned: false,
        taskId: "task-1",
        attempt: 1,
        actionDigest: "sensitive-op",
        planVersion: 1,
        provider: provider(),
        now: 1000,
      };
      assert.equal((yield* store.evaluate(base)).verdict, "ask");
      yield* store.approve({
        actor: USER,
        workspace: "ws",
        room: "r",
        taskId: "task-1",
        attempt: 1,
        actionDigest: "sensitive-op",
        planVersion: 1,
        expiresAt: 2000,
      });
      assert.equal((yield* store.evaluate(base)).verdict, "run");
      const ordinary = {
        ...base,
        sensitive: false,
        taskId: null,
        attempt: null,
        actionDigest: null,
        planVersion: null,
      };
      assert.equal((yield* store.evaluate(ordinary)).verdict, "run");
    }),
  ),
);

it.effect("B6 L4 到期停止新动作且缺截止时间被拒", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 4, deadline: 2000 });

      const missing = yield* Effect.exit(
        store.setPolicy({ actor: USER, workspace: "ws2", mode: "C", level: 4 }),
      );
      assert.isTrue(Exit.isFailure(missing));

      const base = {
        workspace: "ws",
        room: "r",
        level: 4,
        write: true,
        sensitive: false,
        planned: false,
        taskId: null,
        attempt: null,
        actionDigest: null,
        planVersion: null,
        provider: provider(),
        now: 1500,
      };
      assert.equal((yield* store.evaluate(base)).verdict, "run");
      assert.equal((yield* store.evaluate({ ...base, now: 2500 })).verdict, "deny");

      const recover = yield* store.evaluate({ ...base, now: 2500, executing: true });
      assert.equal(recover.verdict, "deny");
      assert.isTrue(recover.stopRequested);

      yield* store.setPolicy({
        actor: USER,
        workspace: "ws3",
        mode: "C",
        level: 4,
        completionCondition: "tests green",
      });
      assert.equal(
        (yield* store.evaluate({ ...base, workspace: "ws3", now: 1500 })).verdict,
        "run",
      );
      const completed = yield* store.evaluate({
        ...base,
        workspace: "ws3",
        now: 1500,
        completionSatisfied: true,
        executing: true,
      });
      assert.equal(completed.verdict, "deny");
      assert.isTrue(completed.stopRequested);
    }),
  ),
);

it.effect("B6 提供方无法强制执行则拒绝写入", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      yield* store.setPolicy({
        actor: USER,
        workspace: "ws",
        mode: "C",
        level: 2,
        restrictions: { runtimeMode: "approval-required", tools: ["edit"], resourceBounds: "1h" },
      });
      const base = {
        workspace: "ws",
        room: "r",
        level: 2,
        write: true,
        sensitive: false,
        planned: false,
        taskId: null,
        attempt: null,
        actionDigest: null,
        planVersion: null,
        now: 1000,
      };
      assert.equal((yield* store.evaluate({ ...base, provider: provider() })).verdict, "ask");
      assert.equal(
        (yield* store.evaluate({ ...base, provider: provider({ toolAllowlist: false }) })).verdict,
        "deny",
      );
      assert.equal(
        (yield* store.evaluate({ ...base, provider: provider({ runtimeMode: false }) })).verdict,
        "deny",
      );
      assert.equal(
        (yield* store.evaluate({ ...base, provider: provider({ resourceBounds: false }) })).verdict,
        "deny",
      );
      const read = {
        ...base,
        write: false,
        provider: provider({ runtimeMode: false, toolAllowlist: false, resourceBounds: false }),
      };
      assert.equal((yield* store.evaluate(read)).verdict, "run");
    }),
  ),
);

it.effect("B6 审批参数或策略版本变化作废审批", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 1 });
      yield* store.approve({
        actor: USER,
        workspace: "ws",
        room: "r",
        taskId: "t",
        attempt: 1,
        actionDigest: "d",
        planVersion: 1,
        expiresAt: 2000,
      });
      const base = {
        workspace: "ws",
        room: "r",
        level: 1,
        write: true,
        sensitive: false,
        planned: false,
        taskId: "t",
        attempt: 1,
        actionDigest: "d",
        planVersion: 1,
        provider: provider(),
        now: 1000,
      };
      assert.equal((yield* store.evaluate(base)).verdict, "run");
      assert.equal((yield* store.evaluate({ ...base, now: 3000 })).verdict, "ask");
      assert.equal((yield* store.evaluate({ ...base, actionDigest: "other" })).verdict, "ask");
      assert.equal((yield* store.evaluate({ ...base, planVersion: 2 })).verdict, "ask");

      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 1 });
      assert.equal((yield* store.evaluate(base)).verdict, "ask");
    }),
  ),
);

it.effect("B6 工作区等级封顶成员等级", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      const base = {
        workspace: "ws",
        room: "r",
        write: true,
        sensitive: false,
        planned: false,
        taskId: null,
        attempt: null,
        actionDigest: null,
        planVersion: null,
        provider: provider(),
        now: 1000,
      };
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 1 });
      assert.equal((yield* store.evaluate({ ...base, level: 4 })).verdict, "ask");

      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 2 });
      assert.equal((yield* store.evaluate({ ...base, level: 4, planned: true })).verdict, "run");

      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 0 });
      assert.equal((yield* store.evaluate({ ...base, level: 4 })).verdict, "deny");

      const invalid = yield* Effect.exit(store.evaluate({ ...base, level: 5 }));
      assert.isTrue(Exit.isFailure(invalid));
    }),
  ),
);

it.effect("B6 审批追加事件、重复审批幂等", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 1 });
      const approval = {
        actor: USER,
        workspace: "ws",
        room: "r",
        taskId: "t",
        attempt: 1,
        actionDigest: "d",
        planVersion: 1,
        expiresAt: 2000,
      };
      yield* store.approve(approval);
      yield* store.approve(approval);
      const once = yield* sql<{ readonly id: string }>`
        SELECT id FROM yc_event WHERE workspace = 'ws' AND room = 'r' AND id LIKE 'approve:%'`;
      assert.equal(once.length, 1);

      yield* store.approve({ ...approval, expiresAt: 5000 });
      const rows = yield* sql<{ readonly id: string }>`
        SELECT id FROM yc_event
        WHERE workspace = 'ws' AND room = 'r' AND id LIKE 'approve:%' ORDER BY seq`;
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map((row) => row.id).toSorted(), [
        "approve:t:1:d:1:1:2000",
        "approve:t:1:d:1:1:5000",
      ]);

      const action = {
        workspace: "ws",
        room: "r",
        level: 1,
        write: true,
        sensitive: false,
        planned: false,
        taskId: "t",
        attempt: 1,
        actionDigest: "d",
        planVersion: 1,
        provider: provider(),
        now: 3000,
      };
      assert.equal((yield* store.evaluate(action)).verdict, "run");
    }),
  ),
);

it.effect("B6 切换模式重新评估排队动作且降级封顶", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* PolicyStore.PolicyStore;
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 1 });
      const queued = {
        workspace: "ws",
        room: "r",
        level: 1,
        write: true,
        sensitive: false,
        planned: false,
        taskId: null,
        attempt: null,
        actionDigest: null,
        planVersion: null,
        provider: provider(),
        now: 1000,
      };
      assert.equal((yield* store.evaluate(queued)).verdict, "ask");
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "B" });
      assert.equal((yield* store.evaluate(queued)).verdict, "run");
      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C" });
      assert.equal((yield* store.evaluate(queued)).verdict, "ask");

      yield* store.setPolicy({ actor: USER, workspace: "ws", mode: "C", level: 0 });
      assert.equal((yield* store.evaluate({ ...queued, level: 1 })).verdict, "deny");
    }),
  ),
);
