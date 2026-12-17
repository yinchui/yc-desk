import {
  CommandId,
  MessageId,
  type DeskAdvisorTurn,
  type DeskDiscussResult,
  type DeskError,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type Roster,
  validRoster,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { workspaceKey } from "./Delivery.ts";
import { listLocalCandidates, type LocalProviderCandidate } from "./LocalProvider.ts";
import { ThreadBridge } from "./ThreadBridge.ts";

const ADVISOR_TIMEOUT_MS = 120_000;
const ADVISOR_HISTORY_LIMIT = 12;
const ADVISOR_TEXT_LIMIT = 4_000;

export type AdvisorRequest = {
  readonly environmentId: EnvironmentId;
  readonly workspace: string;
  readonly projectId: ProjectId;
  readonly room: string;
  readonly requestId: string;
  readonly advisor: ModelSelection;
  readonly goal: string;
  readonly message: string;
  readonly history: ReadonlyArray<DeskAdvisorTurn>;
  readonly draft: Roster | null;
};

export class AdvisorSession extends Context.Service<
  AdvisorSession,
  {
    /** Read-only team-design discussion; proposes a roster draft, never runs the task. */
    readonly discuss: (input: AdvisorRequest) => Effect.Effect<DeskDiscussResult, DeskError>;
  }
>()("t3/team/AdvisorSession") {}

const AdvisorMemberProposal = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  role: Schema.String,
  prompt: Schema.String,
  instance: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  tools: Schema.Array(Schema.String),
  level: Schema.Int,
});

const AdvisorProposal = Schema.Struct({
  reply: Schema.String,
  leader: Schema.String,
  members: Schema.Array(AdvisorMemberProposal),
});
type AdvisorProposal = typeof AdvisorProposal.Type;
const decodeAdvisorProposal = Schema.decodeUnknownEffect(AdvisorProposal);

const fail = (code: string, message: string): Effect.Effect<never, DeskError> =>
  Effect.fail({ code, message } satisfies DeskError);

const clip = (value: string): string =>
  value.length > ADVISOR_TEXT_LIMIT ? value.slice(0, ADVISOR_TEXT_LIMIT) : value;

const advisorPrompt = (input: {
  readonly goal: string;
  readonly message: string;
  readonly history: ReadonlyArray<DeskAdvisorTurn>;
  readonly draft: Roster | null;
  readonly ready: ReadonlyArray<LocalProviderCandidate>;
}): string => {
  const candidates =
    input.ready.length === 0
      ? "(none)"
      : input.ready
          .map((candidate) => {
            const name = candidate.name ?? candidate.instanceId;
            const models = candidate.models.map((model) => model.slug).join(", ");
            return `- instance ${candidate.instanceId} (${name}); models: ${models}`;
          })
          .join("\n");
  const history =
    input.history.length === 0
      ? "(none)"
      : input.history
          .slice(-ADVISOR_HISTORY_LIMIT)
          .map((turn) => `${turn.role === "user" ? "User" : "Advisor"}: ${clip(turn.text.trim())}`)
          .join("\n");
  return [
    "You are YC Desk's read-only team-design advisor. Help the user design the team members,",
    "roles, responsibilities, leader and permission levels for their pending task.",
    "You must not execute the task, use tools, or read or modify project files.",
    "Reply in the same language as the user's latest message.",
    "",
    "Pending task/goal (context only; do not execute it):",
    clip(input.goal.trim()) || "(not provided)",
    "",
    "Ready local candidates (members may only use these exact instance ids and model slugs):",
    candidates,
    "",
    "Current roster draft (the user may edit it; return a complete updated roster):",
    JSON.stringify(input.draft ?? { members: [], leader: null }),
    "",
    "Conversation so far:",
    history,
    "",
    "Latest user message:",
    clip(input.message.trim()),
    "",
    "Return ONLY one JSON object in your final answer (no markdown fences, no extra prose)",
    "with this shape:",
    '{"reply":"...","leader":"member-id-or-empty","members":[{"id":"...","name":"...",',
    '"role":"...","prompt":"...","instance":"candidate-instance","model":"candidate-model",',
    '"effort":"...or empty","tools":["..."],"level":0}]}',
    "reply: concise advice, explanation, or follow-up questions for the user. members: the",
    "complete proposed roster, each with unique id, name, role, prompt",
    "(responsibilities/instructions), instance, model, effort (empty string if none), tools",
    "(array of strings), level (0 read-only, 1 approve every write, 2 approve the plan first,",
    "3 plan and execute, 4 work until done). leader: a member id or empty string for none. The",
    "same agent instance may be used for multiple members with different roles. If you need",
    "more information, return an empty members array and ask in reply. Do not call tools.",
  ].join("\n");
};

const parseJsonObject = (text: string): unknown | null => {
  const trimmed = text.trim();
  const tryParse = (candidate: string): unknown | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? parsed
        : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(trimmed);
  if (direct !== null) return direct;
  if (trimmed.startsWith("```")) {
    const stripped = trimmed.replace(/^```[a-zA-Z0-9_-]*\s*/, "").replace(/\s*```$/, "");
    const fenced = tryParse(stripped);
    if (fenced !== null) return fenced;
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  return start >= 0 && end > start ? tryParse(trimmed.slice(start, end + 1)) : null;
};

const normalizeRoster = (
  proposal: AdvisorProposal,
  ready: ReadonlyArray<LocalProviderCandidate>,
): Roster | null => {
  const readyById = new Map(ready.map((candidate) => [String(candidate.instanceId), candidate]));
  const usedIds = new Set<string>();
  const members: Roster["members"][number][] = [];
  for (const raw of proposal.members) {
    const instance = raw.instance.trim();
    const candidate = readyById.get(instance);
    if (candidate === undefined || candidate.models.length === 0) continue;
    const requestedModel = raw.model.trim();
    const model = candidate.models.some((entry) => entry.slug === requestedModel)
      ? requestedModel
      : candidate.models[0]!.slug;
    const role = raw.role.trim();
    if (role === "") continue;
    const prompt = raw.prompt.trim() || "Complete the assigned task as a team member.";
    const baseId = raw.id.trim() || `member-${members.length + 1}`;
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    const name = raw.name.trim() || candidate.name || instance;
    const level = Number.isInteger(raw.level) && raw.level >= 0 && raw.level <= 4 ? raw.level : 1;
    const tools = [...new Set(raw.tools.map((tool) => tool.trim()).filter((tool) => tool !== ""))];
    const effort = raw.effort.trim();
    members.push({
      id,
      name,
      role,
      prompt,
      instance,
      model,
      ...(effort === "" ? {} : { effort }),
      tools,
      level,
    });
  }
  if (members.length === 0) return null;
  const leaderId = proposal.leader.trim();
  const leader = leaderId !== "" && usedIds.has(leaderId) ? leaderId : null;
  const roster: Roster = { members, leader };
  return validRoster(roster, new Set(readyById.keys())) ? roster : null;
};

const make = Effect.gen(function* () {
  const identity = yield* ServerEnvironmentIdentity;
  const providers = yield* ProviderRegistry;
  const bridge = yield* ThreadBridge;
  const tm = yield* ThreadManagementService;

  const discuss = Effect.fn("AdvisorSession.discuss")(function* (input: AdvisorRequest) {
    const environmentId = yield* identity.getEnvironmentId;
    if (
      environmentId !== input.environmentId ||
      input.workspace !== workspaceKey(environmentId, input.projectId)
    ) {
      return yield* fail(
        "scope",
        "The advisor request is not scoped to the authenticated workspace.",
      );
    }
    const message = input.message.trim();
    if (message === "") {
      return yield* fail("body", "Enter a message for the local advisor.");
    }

    const listed = yield* listLocalCandidates(providers.getProviders);
    const ready = listed.filter(
      (candidate) => candidate.availability === "ready" && candidate.models.length > 0,
    );
    const advisor = ready.find(
      (candidate) => String(candidate.instanceId) === String(input.advisor.instanceId),
    );
    if (
      advisor === undefined ||
      !advisor.models.some((model) => model.slug === input.advisor.model)
    ) {
      return yield* fail(
        "advisor",
        "Select a ready local advisor and one of its available models.",
      );
    }
    if (ready.length === 0) {
      return yield* fail("advisor", "No ready local agent is available for discussion.");
    }

    const ensured = yield* bridge
      .ensureAdvisorThread({
        environmentId,
        workspace: input.workspace,
        room: input.room,
        projectId: input.projectId,
        modelSelection: input.advisor,
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Team advisor thread setup failed.", { cause: error });
            return { ok: false as const };
          }),
        ),
      );
    if (!ensured.ok) {
      return yield* fail(
        "advisor",
        "Could not open a read-only local advisor thread for the selected advisor.",
      );
    }

    const requestKey = encodeURIComponent(input.requestId);
    const scopeKey = `${encodeURIComponent(input.workspace)}:${encodeURIComponent(input.room)}`;
    const commandId = CommandId.make(
      ["command", "desk", "advisor", scopeKey, requestKey].join(":"),
    );
    const messageId = MessageId.make(
      ["message", "desk", "advisor", scopeKey, requestKey].join(":"),
    );

    const sent = yield* tm
      .sendToThread({
        projectId: input.projectId,
        commandId,
        threadId: ensured.value.threadId,
        messageId,
        text: advisorPrompt({
          goal: input.goal,
          message,
          history: input.history,
          draft: input.draft,
          ready,
        }),
        attachments: [],
        mode: "queue",
        freshContext: true,
        modelSelection: input.advisor,
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Team advisor send failed.", { cause: error });
            return { ok: false as const };
          }),
        ),
      );
    if (!sent.ok) {
      return yield* fail(
        "advisor",
        "The local advisor could not be reached. Try again or continue with manual setup.",
      );
    }

    const waited = yield* tm
      .waitForThread({
        projectId: input.projectId,
        threadId: ensured.value.threadId,
        runId: sent.value.run.id,
        timeoutMs: ADVISOR_TIMEOUT_MS,
      })
      .pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Team advisor wait failed.", { cause: error });
            return { ok: false as const };
          }),
        ),
      );
    if (!waited.ok) {
      return yield* fail(
        "advisor",
        "The local advisor did not answer. Try again or continue with manual setup.",
      );
    }
    if (waited.value.timedOut) {
      return yield* fail(
        "advisor",
        "The local advisor timed out. Try again or continue with manual setup.",
      );
    }
    const runId = waited.value.run?.id ?? sent.value.run.id;
    // Plan + approval-required threads cannot reliably call the submit-output tool, so the
    // advisor prompt asks for a JSON final answer. Prefer an explicit structured output if one
    // exists, otherwise read the final assistant_message turn item for this run. This keeps
    // the read-only contract: no tools or project writes are needed to produce the draft.
    const records = yield* tm
      .getThreadRecords(ensured.value.threadId, ["turnItems"], {
        turnItemRunIds: [runId],
        turnItemTypes: ["assistant_message"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    let assistantText: string | null = null;
    if (records !== null) {
      for (const item of [...records.turnItems].reverse()) {
        if (item.type === "assistant_message" && item.text.trim() !== "") {
          assistantText = item.text;
          break;
        }
      }
    }
    const outputValue = waited.value.run?.output?.value;
    const rawProposal =
      outputValue !== undefined
        ? typeof outputValue === "string"
          ? parseJsonObject(outputValue)
          : outputValue
        : assistantText === null
          ? null
          : parseJsonObject(assistantText);
    if (rawProposal === null) {
      return yield* fail(
        "advisor",
        "The local advisor returned no usable proposal. Ask it again or continue with manual setup.",
      );
    }
    const proposal = yield* decodeAdvisorProposal(rawProposal).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (proposal === null) {
      return yield* fail(
        "advisor",
        "The local advisor returned an invalid proposal. Ask it to try again or continue with manual setup.",
      );
    }
    const reply = proposal.reply.trim();
    if (reply === "") {
      return yield* fail(
        "advisor",
        "The local advisor returned an empty reply. Ask it again or continue with manual setup.",
      );
    }
    return {
      reply,
      roster: normalizeRoster(proposal, ready),
    } satisfies DeskDiscussResult;
  });

  return AdvisorSession.of({ discuss });
});

export const layer = Layer.effect(AdvisorSession, make);
