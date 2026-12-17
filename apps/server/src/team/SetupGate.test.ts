import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, test } from "vite-plus/test";

import { runMigrations } from "../persistence/Migrations.ts";
import { gate } from "./SetupGate.ts";
import * as TeamStore from "./TeamStore.ts";

test("A4 持久化组队状态与待发消息", () => {
  expect(gate("new", "cancel", false)).toBe("new");
  expect(gate("new", "confirm", false)).toBe("new");
  expect(gate("new", "skip", false)).toBe("solo");
  expect(gate("solo", "confirm", true)).toBe("team");
});

const YC_TABLES = [
  "yc_binding",
  "yc_delivery",
  "yc_event",
  "yc_request",
  "yc_task",
  "yc_workspace",
];
const ALL_YC_TABLES = [
  "yc_binding",
  "yc_delivery",
  "yc_event",
  "yc_isolation",
  "yc_relay",
  "yc_request",
  "yc_task",
  "yc_workspace",
];

it.effect("A4 迁移在空库建出团队表与重放索引", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'yc_%' ORDER BY name`;
    assert.deepEqual(
      tables.map((row) => row.name),
      ALL_YC_TABLES,
    );
    const indexes = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'yc_replay'`;
    assert.equal(indexes.length, 1);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("A4 迁移在 135 库追加 136", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 135 });
    const before = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'yc_workspace'`;
    assert.equal(before.length, 0);

    yield* runMigrations({ toMigrationInclusive: 136 });
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'yc_%' ORDER BY name`;
    assert.deepEqual(
      tables.map((row) => row.name),
      YC_TABLES,
    );
    const recorded = yield* sql<{ readonly migration_id: number }>`
      SELECT migration_id FROM effect_sql_migrations WHERE migration_id = 136`;
    assert.equal(recorded.length, 1);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
// Exposes the store and the one in-memory SqlClient, so both share a single connection.
const storeLayer = TeamStore.layer.pipe(Layer.provideMerge(sqlite));

const provideStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* runMigrations();
    return yield* effect;
  }).pipe(Effect.provide(storeLayer));

it.effect("A4 post 同 ID 同正文重放、异正文冲突", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      const scope = { workspace: "ws", room: "room" };
      assert.equal(yield* store.post(scope, "req-1", '{"text":"hi"}'), "pending");
      assert.equal(yield* store.post(scope, "req-1", '{"text":"hi"}'), "replayed");

      const conflict = yield* Effect.exit(store.post(scope, "req-1", '{"text":"bye"}'));
      assert.isTrue(Exit.isFailure(conflict));

      const rows = yield* sql<{ readonly body: string; readonly state: string }>`
        SELECT body, state FROM yc_request WHERE workspace = 'ws' AND id = 'req-1'`;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.body, '{"text":"hi"}');
      assert.equal(rows[0]!.state, "pending");
    }),
  ),
);

it.effect("A4 旧 revision 更新零行报冲突且不落盘", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.post({ workspace: "ws", room: "r" }, "req", "{}");

      const draft = yield* Effect.exit(store.saveDraft("ws", 5, "draft"));
      assert.isTrue(Exit.isFailure(draft));

      const decide = yield* Effect.exit(store.decide("ws", 9, "confirm"));
      assert.isTrue(Exit.isFailure(decide));

      // Nothing was partially applied: the workspace keeps revision 0 and the request stays pending.
      const [ws] = yield* sql<TeamStore.WorkspaceRecord>`
        SELECT workspace, revision, mode, draft, roster, policy FROM yc_workspace WHERE workspace = 'ws'`;
      assert.equal(ws!.revision, 0);
      assert.isNull(ws!.draft);
      const [req] = yield* sql<{ readonly state: string }>`
        SELECT state FROM yc_request WHERE workspace = 'ws'`;
      assert.equal(req!.state, "pending");
    }),
  ),
);

it.effect("A4 两个并发确认与一次重启只产生一个 ready", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.post({ workspace: "ws", room: "r" }, "req", "{}");

      const [a, b] = yield* Effect.all(
        [
          Effect.exit(store.decide("ws", 0, "confirm")),
          Effect.exit(store.decide("ws", 0, "confirm")),
        ],
        { concurrency: 2 },
      );
      const settled = [a, b].map((result) => (Exit.isSuccess(result) ? "ok" : "conflict"));
      assert.deepEqual(settled.toSorted(), ["conflict", "ok"]);

      const ready = yield* sql<{ readonly state: string }>`
        SELECT state FROM yc_request WHERE workspace = 'ws' AND state = 'team-ready'`;
      assert.equal(ready.length, 1);

      // A restart replaying the stale revision must not mint a second ready request.
      const replay = yield* Effect.exit(store.decide("ws", 0, "confirm"));
      assert.isTrue(Exit.isFailure(replay));
      const after = yield* sql<{ readonly state: string }>`
        SELECT state FROM yc_request WHERE workspace = 'ws' AND state = 'team-ready'`;
      assert.equal(after.length, 1);
    }),
  ),
);

it.effect("A4 cancel 保留原文且不投递", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.post({ workspace: "ws", room: "r" }, "req", '{"text":"hi"}');

      assert.equal(yield* store.decide("ws", 0, "cancel"), "new");

      const [ws] = yield* sql<{
        readonly mode: string;
      }>`SELECT mode FROM yc_workspace WHERE workspace = 'ws'`;
      assert.equal(ws!.mode, "new");
      const [req] = yield* sql<{ readonly body: string; readonly state: string }>`
        SELECT body, state FROM yc_request WHERE workspace = 'ws'`;
      assert.equal(req!.body, '{"text":"hi"}');
      assert.equal(req!.state, "pending");
      const deliveries = yield* sql`SELECT command FROM yc_delivery`;
      assert.equal(deliveries.length, 0);
    }),
  ),
);

it.effect("A4 skip 将待发转为 solo-ready", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.post({ workspace: "ws", room: "r" }, "req", "{}");

      assert.equal(yield* store.decide("ws", 0, "skip"), "solo");

      const [ws] = yield* sql<{
        readonly mode: string;
      }>`SELECT mode FROM yc_workspace WHERE workspace = 'ws'`;
      assert.equal(ws!.mode, "solo");
      const [req] = yield* sql<{
        readonly state: string;
      }>`SELECT state FROM yc_request WHERE workspace = 'ws'`;
      assert.equal(req!.state, "solo-ready");
    }),
  ),
);

it.effect("A4 重新组队不重放已消费消息", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.post({ workspace: "ws", room: "r" }, "req-1", '{"n":1}');
      assert.equal(yield* store.decide("ws", 0, "confirm"), "team");

      // Re-form: a new message arrives after the team is formed, then confirm again.
      yield* store.post({ workspace: "ws", room: "r" }, "req-2", '{"n":2}');
      assert.equal(yield* store.decide("ws", 1, "confirm"), "team");

      const rows = yield* sql<{ readonly id: string; readonly state: string }>`
        SELECT id, state FROM yc_request WHERE workspace = 'ws' ORDER BY id`;
      assert.deepEqual(rows, [
        { id: "req-1", state: "team-ready" },
        { id: "req-2", state: "team-ready" },
      ]);
      const pending = yield* sql`
        SELECT id FROM yc_request WHERE workspace = 'ws' AND state = 'pending'`;
      assert.equal(pending.length, 0);
    }),
  ),
);
