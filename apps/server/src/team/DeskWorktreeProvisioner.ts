import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { DeskIsolationProvisioner, type IsolationProvision } from "./Scheduler.ts";

// One isolated git worktree per writing task attempt, from committed HEAD only; a
// missing project or any git failure yields null and the task stays awaiting-isolation
// (a writing task never touches the shared tree directly).
const make = Effect.gen(function* () {
  const git = yield* GitWorkflowService;
  const projects = yield* ProjectStoreV2;

  const provision = Effect.fn("DeskWorktreeProvisioner.provision")(function* (input: {
    readonly projectId: ProjectId;
    readonly taskId: string;
    readonly member: string;
    readonly attempt: number;
  }) {
    const project = yield* projects
      .get(input.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* Effect.succeed(null);
    }
    const branch = `yc-desk/task/${encodeURIComponent(input.taskId)}-${input.attempt}`;
    return yield* git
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
  });

  return DeskIsolationProvisioner.of({ provision });
});

export const layer = Layer.effect(DeskIsolationProvisioner, make);
