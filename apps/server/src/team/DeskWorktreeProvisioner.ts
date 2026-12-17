import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { DeskIsolationProvisioner, type IsolationProvision } from "./Scheduler.ts";

/**
 * A deterministic, ref-safe suffix for a task id: only alphanumerics reach the
 * branch name, so ids like "a../b" cannot shape a ref.
 */
const fnv1aHex = (value: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
};

// One isolated git worktree per writing task attempt, from committed HEAD only; any
// failure yields null and the task stays awaiting-isolation (never a shared-tree write).
// The provision metadata is persisted so retries reuse the same branch/worktree.
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitWorkflowService;
  const projects = yield* ProjectStoreV2;

  const provision = Effect.fn("DeskWorktreeProvisioner.provision")(function* (input: {
    readonly projectId: ProjectId;
    readonly workspace: string;
    readonly room: string;
    readonly taskId: string;
    readonly member: string;
    readonly attempt: number;
  }) {
    const existing = yield* sql<{ readonly branch: string; readonly worktreePath: string }>`
      SELECT branch, worktreePath FROM yc_isolation
      WHERE workspace = ${input.workspace} AND room = ${input.room}
        AND taskId = ${input.taskId} AND attempt = ${input.attempt}`.pipe(
      Effect.orElseSucceed(() => []),
    );
    if (existing.length > 0) {
      return {
        branch: existing[0]!.branch,
        worktreePath: existing[0]!.worktreePath,
      } satisfies IsolationProvision;
    }
    const project = yield* projects
      .get(input.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* Effect.succeed(null);
    }
    const branch = `yc-desk/task/${input.attempt}-${fnv1aHex(input.taskId)}`;
    const provisioned = yield* git
      .createWorktree({
        cwd: project.value.workspaceRoot,
        refName: "HEAD",
        newRefName: branch,
        baseRefName: "HEAD",
        path: null,
      })
      .pipe(
        Effect.map(
          (result) =>
            ({
              branch: result.worktree.refName,
              worktreePath: result.worktree.path,
            }) satisfies IsolationProvision,
        ),
        Effect.orElseSucceed(() => null),
      );
    if (provisioned === null) return null;
    yield* sql`
      INSERT INTO yc_isolation (workspace, room, taskId, attempt, branch, worktreePath)
      VALUES (${input.workspace}, ${input.room}, ${input.taskId}, ${input.attempt},
        ${provisioned.branch}, ${provisioned.worktreePath})
      ON CONFLICT(workspace, room, taskId, attempt) DO NOTHING`.pipe(
      Effect.catch(() => Effect.void),
    );
    return provisioned;
  });

  return DeskIsolationProvisioner.of({ provision });
});

export const layer = Layer.effect(DeskIsolationProvisioner, make);
