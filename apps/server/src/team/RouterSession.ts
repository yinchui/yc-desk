import type {
  CommandId,
  MessageId,
  ModelSelection,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  ProjectId,
  Roster,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { expandAll, route } from "./Route.ts";

/** Structured result the router instance must hand back. */
const RouterDecision = Schema.Struct({
  picks: Schema.Array(Schema.String),
  reason: Schema.String,
  ambiguous: Schema.Boolean,
});
type RouterDecision = typeof RouterDecision.Type;
const decodeDecision = Schema.decodeUnknownEffect(RouterDecision);

const RouterOutputSchema: Readonly<Record<string, Schema.Json>> = {
  type: "object",
  additionalProperties: false,
  required: ["picks", "reason", "ambiguous"],
  properties: {
    picks: { type: "array", items: { type: "string" } },
    reason: { type: "string" },
    ambiguous: { type: "boolean" },
  },
};

export type RoutingRequest = {
  /** The confirmed roster; members drive validation and the router's responsibilities payload. */
  readonly roster: Roster;
  /** Structured recipients from the editor; "@all" expands to the member snapshot. */
  readonly to: ReadonlyArray<string>;
  readonly auto: boolean;
  /** The message body, passed to the router as context only; "@" in it never names a target. */
  readonly text: string;
};

export type RouterInvocation = {
  readonly projectId: ProjectId;
  /** The dedicated read-only router thread (plan + approval-required); B8 owns creating it. */
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly modelSelection?: ModelSelection;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly timeoutMs: number;
};

export class RouterSession extends Context.Service<
  RouterSession,
  {
    /** Resolves recipients; null means "wait for the user", never a broadcast. */
    readonly route: (
      request: RoutingRequest,
      invocation: RouterInvocation,
    ) => Effect.Effect<string[] | null, never>;
    /** A reassignment bumps the routing version so an in-flight auto decision is discarded. */
    readonly invalidate: () => Effect.Effect<void>;
  }
>()("t3/team/RouterSession") {}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService;
  const version = yield* Ref.make(0);

  const invalidate = Effect.fn("RouterSession.invalidate")(() =>
    Ref.update(version, (n) => n + 1).pipe(Effect.asVoid),
  );

  const routerPrompt = (text: string, roster: Roster): string => {
    const members = roster.members.map((m) => `${m.id}: ${m.role}, ${m.prompt}`).join("\n");
    return [
      "Choose which team member(s) should receive this message. Read-only, use no tools.",
      "",
      "Request:",
      text,
      "",
      "Members (id: role, responsibilities):",
      members,
    ].join("\n");
  };

  const routeRequest = Effect.fn("RouterSession.route")(function* (
    request: RoutingRequest,
    invocation: RouterInvocation,
  ) {
    const members = request.roster.members.map((m) => m.id);
    const to = expandAll(request.to, members);
    const resolved = route({
      members,
      to,
      leader: request.roster.leader,
      auto: request.auto,
      picks: [],
    });
    if (resolved !== null) return resolved;
    // The model is only a fallback for auto mode with no structured target and no leader.
    // An explicit `to` (even invalid, or "@all" that expanded empty) or a leader that did
    // not resolve never reaches the model: wait for the user instead.
    if (!request.auto || request.to.length > 0 || request.roster.leader !== null) return null;

    // Fail closed: verify the router thread is a dedicated read-only routing thread before
    // dispatching. T3 has no per-send no-tools switch, so plan + approval-required is the
    // enforced read-only contract here; B8 owns creating that thread. `toolOverrides` is not
    // part of the check: a plan-mode thread with approval-required already blocks writes.
    const records = yield* threadManagement
      .getThreadRecords(invocation.threadId, [])
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return null;
    const routerThread = records.thread;
    if (
      routerThread.projectId !== invocation.projectId ||
      routerThread.interactionMode !== "plan" ||
      routerThread.runtimeMode !== "approval-required"
    ) {
      return null;
    }

    const started = yield* Ref.get(version);

    const sent = yield* Effect.gen(function* () {
      const send = yield* threadManagement.sendToThread({
        projectId: invocation.projectId,
        commandId: invocation.commandId,
        threadId: invocation.threadId,
        messageId: invocation.messageId,
        text: routerPrompt(request.text, request.roster),
        attachments: [],
        mode: "queue",
        freshContext: true,
        outputSchema: RouterOutputSchema,
        ...(invocation.modelSelection === undefined
          ? {}
          : { modelSelection: invocation.modelSelection }),
        createdBy: invocation.createdBy,
        creationSource: invocation.creationSource,
      });
      const wait = yield* threadManagement.waitForThread({
        projectId: invocation.projectId,
        threadId: invocation.threadId,
        runId: send.run.id,
        timeoutMs: invocation.timeoutMs,
        untilOutput: true,
      });
      return wait;
    }).pipe(Effect.orElseSucceed(() => null));

    if (sent === null || sent.timedOut) return null;
    const value = sent.run?.output?.value;
    if (value === undefined) return null;
    const decision = yield* decodeDecision(value).pipe(Effect.orElseSucceed(() => null));
    if (decision === null || decision.ambiguous) return null;
    // A reassignment while the router was deciding invalidates this version.
    if ((yield* Ref.get(version)) !== started) return null;
    const picks = route({ members, to: [], leader: null, auto: true, picks: decision.picks });
    if (picks === null) return null;
    yield* Effect.logInfo("team route auto-picked recipients", { reason: decision.reason });
    return picks;
  });

  return RouterSession.of({ route: routeRequest, invalidate });
});

export const layer = Layer.effect(RouterSession, make);
