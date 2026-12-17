import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, test } from "vite-plus/test";

// oxlint-disable effecttsgo/node-builtin-import -- builds real temp trees and junctions to exercise the guard against the filesystem
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { runMigrations } from "../persistence/Migrations.ts";
import { conflict, sortClaims, type Claim } from "./FileClaims.ts";
import * as FileLeaseStore from "./FileLeaseStore.ts";
import * as WorkspaceGuard from "./WorkspaceGuard.ts";

test("B7 写入范围与文件冲突", () => {
  const a = { path: "D:/P/out", write: true };
  expect(conflict(a, { path: "d:/p/out/a.docx", write: false })).toBe(true);
  expect(conflict(a, { path: "D:/P/out2", write: true })).toBe(false);
  expect(conflict({ ...a, write: false }, { ...a, write: false })).toBe(false);
});

test("B7 父子路径与大小写、分隔符与尾斜杠冲突", () => {
  expect(
    conflict({ path: "D:/P/out", write: true }, { path: "d:/p/out/a.docx", write: false }),
  ).toBe(true);
  expect(
    conflict({ path: "D:/P/out/a.docx", write: true }, { path: "d:/p/out", write: false }),
  ).toBe(true);
  expect(conflict({ path: "D:/P/out", write: true }, { path: "D:/P/out2", write: true })).toBe(
    false,
  );
  expect(
    conflict({ path: "D:/P/File.TXT", write: true }, { path: "d:/p/file.txt", write: false }),
  ).toBe(true);
  expect(
    conflict({ path: "D:\\P\\out\\a.docx", write: true }, { path: "D:/P/out/a.docx", write: true }),
  ).toBe(true);
  expect(conflict({ path: "D:/P/out/", write: true }, { path: "D:/P/out", write: true })).toBe(
    true,
  );
});

test("B7 只读并行与独立输出不冲突", () => {
  expect(conflict({ path: "D:/P/a", write: false }, { path: "D:/P/a", write: false })).toBe(false);
  expect(conflict({ path: "D:/P/a", write: true }, { path: "D:/P/b", write: true })).toBe(false);
});

test("B7 未知写范围按整项目处理并阻断写入", () => {
  const whole = { path: "D:/P", write: true };
  expect(conflict(whole, { path: "D:/P/src/a.ts", write: true })).toBe(true);
  expect(conflict(whole, { path: "D:/P/src/a.ts", write: false })).toBe(true);
});

test("B7 租约按规范路径确定性排序", () => {
  const claims: Claim[] = [
    { path: "D:/P/b", write: true },
    { path: "d:/p/A", write: false },
    { path: "D:/P/b", write: false },
  ];
  expect(sortClaims(claims).map((c) => `${c.path}:${c.write}`)).toEqual([
    "d:/p/A:false",
    "D:/P/b:false",
    "D:/P/b:true",
  ]);
});

test("B7 无强制执行时仅允许隔离副本或受控合并", () => {
  expect(FileLeaseStore.UNENFORCED_WRITE_MODES).toEqual(["isolated-copy", "controlled-merge"]);
});

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
const leaseLayer = FileLeaseStore.layer.pipe(Layer.provideMerge(sqlite));

const provideLease = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* runMigrations();
    return yield* effect;
  }).pipe(Effect.provide(leaseLayer));

const key = (taskId: string): FileLeaseStore.LeaseKey => ({
  workspace: "ws",
  room: "r",
  taskId,
});

it.effect("B7 两个任务竞争同一文件仅一个获租约", () =>
  provideLease(
    Effect.gen(function* () {
      const store = yield* FileLeaseStore.FileLeaseStore;
      const file = [{ path: "D:/P/out.docx", write: true }] as const;
      assert.equal(yield* store.acquire(key("a"), file), "active");
      assert.equal(
        yield* store.acquire(key("b"), [{ path: "d:/p/out.docx", write: true }]),
        "queued",
      );
      assert.equal((yield* store.check(key("a")))?.state, "active");
      assert.equal((yield* store.check(key("b")))?.state, "queued");
    }),
  ),
);

it.effect("B7 只读并行读者与独立输出都获租约", () =>
  provideLease(
    Effect.gen(function* () {
      const store = yield* FileLeaseStore.FileLeaseStore;
      assert.equal(yield* store.acquire(key("r1"), [{ path: "D:/P/a", write: false }]), "active");
      assert.equal(yield* store.acquire(key("r2"), [{ path: "D:/P/a", write: false }]), "active");
      assert.equal(yield* store.acquire(key("w1"), [{ path: "D:/P/x", write: true }]), "active");
      assert.equal(yield* store.acquire(key("w2"), [{ path: "D:/P/y", write: true }]), "active");
    }),
  ),
);

it.effect("B7 租约以确定性排序记录进 yc_task.body", () =>
  provideLease(
    Effect.gen(function* () {
      const store = yield* FileLeaseStore.FileLeaseStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.acquire(key("t"), [
        { path: "D:/P/b", write: true },
        { path: "d:/p/A", write: false },
      ]);
      const rows = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_task WHERE workspace = 'ws' AND room = 'r' AND id = 'lease:t'`;
      const parsed = JSON.parse(rows[0]!.body) as { readonly claims: readonly Claim[] };
      assert.deepEqual(
        parsed.claims.map((c) => c.path),
        ["d:/p/A", "D:/P/b"],
      );
    }),
  ),
);

it.effect("B7 停止未确认不释放、终态后释放", () =>
  provideLease(
    Effect.gen(function* () {
      const store = yield* FileLeaseStore.FileLeaseStore;
      yield* store.acquire(key("t"), [{ path: "D:/P/a", write: true }]);

      const refused = yield* Effect.exit(store.release(key("t"), { terminal: false }));
      assert.isTrue(Exit.isFailure(refused));
      assert.equal((yield* store.check(key("t")))?.state, "active");

      yield* store.release(key("t"), { terminal: true });
      assert.equal((yield* store.check(key("t")))?.state, "released");
    }),
  ),
);

it.effect("B7 释放后排队任务可重新获得租约", () =>
  provideLease(
    Effect.gen(function* () {
      const store = yield* FileLeaseStore.FileLeaseStore;
      assert.equal(yield* store.acquire(key("a"), [{ path: "D:/P/x", write: true }]), "active");
      assert.equal(yield* store.acquire(key("b"), [{ path: "D:/P/x", write: true }]), "queued");

      yield* store.release(key("a"), { terminal: true });
      assert.equal(yield* store.acquire(key("b"), [{ path: "D:/P/x", write: true }]), "active");
      assert.equal((yield* store.check(key("b")))?.state, "active");
    }),
  ),
);

it.effect("B7 并发获取事务串行化仅一个 active", () =>
  provideLease(
    Effect.gen(function* () {
      const store = yield* FileLeaseStore.FileLeaseStore;
      const [r1, r2] = yield* Effect.all(
        [
          store.acquire(key("a"), [{ path: "D:/P/x", write: true }]),
          store.acquire(key("b"), [{ path: "D:/P/x", write: true }]),
        ],
        { concurrency: 2 },
      );
      assert.deepEqual([r1, r2].toSorted(), ["active", "queued"]);
      const states = [
        (yield* store.check(key("a")))!.state,
        (yield* store.check(key("b")))!.state,
      ].toSorted();
      assert.deepEqual(states, ["active", "queued"]);
    }),
  ),
);

const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "yc-desk-b7-"));
    return yield* use(dir).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
    );
  });

it.effect("B7 越界、设备路径与备用数据流被拒", () =>
  withTempDir((root) =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard.WorkspaceGuard;
      const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "yc-desk-b7-out-"));
      try {
        expect(
          (yield* guard.resolve(root, [NodePath.join(outside, "x.txt")]).pipe(Effect.flip))._tag,
        ).toBe("WorkspaceGuardEscapeError");
        expect((yield* guard.resolve(root, ["NUL"]).pipe(Effect.flip))._tag).toBe(
          "WorkspaceGuardDevicePathError",
        );
        expect((yield* guard.resolve(root, ["\\\\.\\C:\\x"]).pipe(Effect.flip))._tag).toBe(
          "WorkspaceGuardDevicePathError",
        );
        expect(
          (yield* guard.resolve(root, [NodePath.join(root, "a.txt:stream")]).pipe(Effect.flip))
            ._tag,
        ).toBe("WorkspaceGuardAdsPathError");
      } finally {
        NodeFS.rmSync(outside, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(WorkspaceGuard.layer)),
  ),
);

it.effect("B7 目录联接指向外部被拒", () =>
  withTempDir((root) =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard.WorkspaceGuard;
      const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "yc-desk-b7-junc-"));
      const link = NodePath.join(root, "link");
      NodeFS.symlinkSync(outside, link, "junction");
      try {
        expect(
          (yield* guard.resolve(root, [NodePath.join(link, "file.txt")]).pipe(Effect.flip))._tag,
        ).toBe("WorkspaceGuardEscapeError");
      } finally {
        NodeFS.rmSync(outside, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(WorkspaceGuard.layer)),
  ),
);

it.effect("B7 快照后文件被替换（不同文件 ID）被拒", () =>
  withTempDir((root) =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard.WorkspaceGuard;
      const file = NodePath.join(root, "out.txt");
      const other = NodePath.join(root, "other.txt");
      NodeFS.writeFileSync(file, "v1");
      const snapshots = yield* guard.snapshot(root, [file]);
      assert.equal(snapshots.length, 1);

      // Replace by renaming a distinct file over the path: a fresh inode, not a rewrite.
      NodeFS.writeFileSync(other, "v2");
      NodeFS.rmSync(file);
      NodeFS.renameSync(other, file);

      expect((yield* guard.verifyBeforeWrite(root, snapshots).pipe(Effect.flip))._tag).toBe(
        "WorkspaceGuardFileReplacedError",
      );
    }).pipe(Effect.provide(WorkspaceGuard.layer)),
  ),
);

it.effect("B7 快照后祖先目录被换成指向外部的联接被拒", () =>
  withTempDir((root) =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard.WorkspaceGuard;
      const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "yc-desk-b7-move-"));
      const sub = NodePath.join(root, "sub");
      const file = NodePath.join(sub, "file.txt");
      NodeFS.mkdirSync(sub);
      NodeFS.writeFileSync(file, "v1");
      const snapshots = yield* guard.snapshot(root, [file]);
      assert.equal(snapshots.length, 1);

      try {
        // Move the whole directory outside root, then re-point the original path at it.
        NodeFS.renameSync(sub, NodePath.join(outside, "sub"));
        NodeFS.symlinkSync(NodePath.join(outside, "sub"), sub, "junction");

        expect((yield* guard.verifyBeforeWrite(root, snapshots).pipe(Effect.flip))._tag).toBe(
          "WorkspaceGuardEscapeError",
        );
      } finally {
        NodeFS.rmSync(outside, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(WorkspaceGuard.layer)),
  ),
);

it.effect("B7 快照后外部改写阻断覆盖并保留备份", () =>
  withTempDir((root) =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard.WorkspaceGuard;
      const file = NodePath.join(root, "out.txt");
      NodeFS.writeFileSync(file, "v1");
      const snapshots = yield* guard.snapshot(root, [file]);

      NodeFS.writeFileSync(file, "v2");
      const error = yield* guard.verifyBeforeWrite(root, snapshots).pipe(Effect.flip);
      expect(error._tag).toBe("WorkspaceGuardExternalChangeError");
      // The external rewrite is preserved in the backup and left in place, not clobbered.
      assert.equal(NodeFS.readFileSync(`${file}.yc-backup`, "utf8"), "v2");
      assert.equal(NodeFS.readFileSync(file, "utf8"), "v2");
    }).pipe(Effect.provide(WorkspaceGuard.layer)),
  ),
);

it.effect("B7 快照后未变化时校验通过", () =>
  withTempDir((root) =>
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard.WorkspaceGuard;
      const file = NodePath.join(root, "out.txt");
      NodeFS.writeFileSync(file, "v1");
      const snapshots = yield* guard.snapshot(root, [file]);
      yield* guard.verifyBeforeWrite(root, snapshots);
      assert.equal(NodeFS.readFileSync(file, "utf8"), "v1");
    }).pipe(Effect.provide(WorkspaceGuard.layer)),
  ),
);
