import type {
  DeskAdvisorTurn,
  DeskPolicySnapshot,
  DeskSetupSnapshot,
  DeskTaskSnapshot,
  ModelSelection,
  Roster,
  ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { create } from "zustand";
import { randomUUID } from "~/lib/utils";

/** C13: the view an unconfigured/editing workspace shows, and the two confirmed modes. */
export function setupView(mode: string, editing: boolean) {
  return editing || (mode !== "solo" && mode !== "team") ? "setup" : mode;
}

// Local YC Desk container detection

// The desktop preload injects `desktopBridge` before web code runs, and only the YC Desk
// desktop app brands itself this way. The bridge object is the cache key, so a test that
// swaps the bridge re-detects, and the app reads the sync IPC once per bridge lifetime.
const deskContainerByBridge = new WeakMap<object, boolean>();

/** True only inside the recognized YC Desk desktop container. */
export function isDeskContainer(): boolean {
  if (typeof window === "undefined") return false;
  const bridge = window.desktopBridge;
  if (bridge === undefined) return false;
  const cached = deskContainerByBridge.get(bridge);
  if (cached !== undefined) return cached;
  const branding = bridge.getAppBranding?.();
  const value = branding?.baseName === "YC Desk";
  deskContainerByBridge.set(bridge, value);
  return value;
}

const subscribeNever = () => () => {};

export function useDeskContainer(): boolean {
  return useSyncExternalStore(subscribeNever, isDeskContainer, () => false);
}

// Local provider candidates (mirrors apps/server/src/team/LocalProvider.ts)

/** Drivers that run a local CLI on this machine; remote/proxy/mock drivers never admit a member. */
const DESK_LOCAL_CLI_DRIVERS: ReadonlySet<string> = new Set([
  "antigravity",
  "claudeAgent",
  "codex",
  "cursor",
  "fx",
  "kiro",
  "muse",
  "opencode",
  "pi",
]);

export type DeskCandidateAvailability = "unavailable" | "login" | "unknown" | "ready";

/** Why a candidate is not ready; the UI maps each kind to translated copy. */
export type DeskCandidateDiagnostic =
  | "not-installed"
  | "disabled"
  | "unavailable"
  | "login"
  | "unknown";

export type DeskCandidate = {
  readonly instanceId: string;
  /** Absent for providers that publish no display name. */
  readonly name: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly availability: DeskCandidateAvailability;
  readonly diagnostic: DeskCandidateDiagnostic | null;
};

/** Reads already-fetched provider state; never probes or consumes model quota. */
export function deskCandidateAvailability(
  provider: Pick<ServerProvider, "driver" | "installed" | "enabled" | "status" | "auth">,
): DeskCandidateAvailability {
  if (
    !DESK_LOCAL_CLI_DRIVERS.has(provider.driver) ||
    !provider.installed ||
    !provider.enabled ||
    provider.status === "error" ||
    provider.status === "disabled"
  ) {
    return "unavailable";
  }
  if (provider.auth.status === "unauthenticated") return "login";
  return provider.auth.status === "authenticated" && provider.status === "ready"
    ? "ready"
    : "unknown";
}

const deskCandidateDiagnostic = (
  provider: Pick<ServerProvider, "installed" | "enabled">,
  availability: DeskCandidateAvailability,
): DeskCandidateDiagnostic | null => {
  switch (availability) {
    case "ready":
      return null;
    case "login":
      return "login";
    case "unavailable":
      if (!provider.installed) return "not-installed";
      if (!provider.enabled) return "disabled";
      return "unavailable";
    case "unknown":
      return "unknown";
  }
};

export function projectDeskCandidates(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<DeskCandidate> {
  return providers
    .filter((provider) => DESK_LOCAL_CLI_DRIVERS.has(provider.driver))
    .map((provider) => {
      const availability = deskCandidateAvailability(provider);
      return {
        instanceId: provider.instanceId,
        name: provider.displayName,
        models: provider.models,
        availability,
        diagnostic: deskCandidateDiagnostic(provider, availability),
      };
    });
}

export type DeskEffortOption = { readonly id: string; readonly label: string };

/**
 * The reasoning-effort choices a model advertises (the agent's own reasoning control, or a
 * capability descriptor named effort/reasoningEffort). Empty when the model has no such control.
 */
export function modelEffortOptions(model: ServerProviderModel): ReadonlyArray<DeskEffortOption> {
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const effort = descriptors.find(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" ||
        descriptor.id === "reasoningEffort" ||
        descriptor.id === "effort"),
  );
  return effort?.type === "select" ? effort.options : [];
}

// Roster draft validation (mirrors DeskTeam.validRoster against live readiness)

export type DeskRosterDraftMember = {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly prompt: string;
  readonly instance: string;
  readonly model: string;
  readonly effort: string;
  readonly tools: ReadonlyArray<string>;
  readonly level: number;
};

export type DeskRosterDraft = {
  readonly members: ReadonlyArray<DeskRosterDraftMember>;
  readonly leader: string | null;
};

/** Why a draft cannot confirm; the UI maps each kind to translated copy. */
export type RosterDraftProblem =
  | "empty"
  | "duplicate-ids"
  | "leader-not-member"
  | "missing-fields"
  | "agent-not-ready"
  | "level-out-of-range";

/** The problem that blocks confirm, or null when the draft is a valid roster. */
export function rosterDraftProblem(
  draft: DeskRosterDraft,
  readyInstances: ReadonlySet<string>,
): RosterDraftProblem | null {
  const ids = new Set(draft.members.map((member) => member.id));
  if (ids.size === 0) return "empty";
  if (ids.size !== draft.members.length) return "duplicate-ids";
  if (draft.leader !== null && !ids.has(draft.leader)) {
    return "leader-not-member";
  }
  const missing = draft.members.find((candidate) =>
    [candidate.id, candidate.name, candidate.role, candidate.model, candidate.prompt].some(
      (text) => text.trim() === "",
    ),
  );
  if (missing !== undefined) return "missing-fields";
  const notReady = draft.members.find((candidate) => !readyInstances.has(candidate.instance));
  if (notReady !== undefined) return "agent-not-ready";
  const badLevel = draft.members.find(
    (candidate) => !Number.isInteger(candidate.level) || candidate.level < 0 || candidate.level > 4,
  );
  if (badLevel !== undefined) return "level-out-of-range";
  return null;
}

/** Builds the wire roster from a validated draft; empty effort and tool entries are dropped. */
export function rosterFromDraft(draft: DeskRosterDraft): Roster {
  return {
    members: draft.members.map((member) => ({
      id: member.id.trim(),
      name: member.name.trim(),
      role: member.role.trim(),
      prompt: member.prompt.trim(),
      instance: member.instance,
      model: member.model,
      ...(member.effort.trim() === "" ? {} : { effort: member.effort.trim() }),
      tools: member.tools.filter((tool) => tool.trim() !== "").map((tool) => tool.trim()),
      level: member.level,
    })),
    leader: draft.leader,
  };
}

/** Converts an existing confirmed roster into the editable draft shape. */
export function rosterDraftFromRoster(roster: Roster): DeskRosterDraft {
  return {
    members: roster.members.map((member) => ({
      id: member.id,
      name: member.name,
      role: member.role,
      prompt: member.prompt,
      instance: member.instance,
      model: member.model,
      effort: member.effort ?? "",
      tools: [...member.tools],
      level: member.level,
    })),
    leader: roster.leader,
  };
}

// Per-workspace team state (in memory; the server stays authoritative)

/** The workspace key is the local environment id combined with the project id (C12 contract). */
export function teamWorkspaceKey(environmentId: string, projectId: string): string {
  return `${environmentId}:${projectId}`;
}

export type TeamWorkspaceMode = "new" | "solo" | "team";

export type PendingOriginalMessage = {
  /** The first user request, preserved until the user confirms or skips setup. */
  readonly prompt: string;
  /**
   * True when the parked draft carries attachments or context (images, files, terminal or
   * thread contexts, review comments, annotations). Team delivery does not support them yet,
   * so TeamSetup blocks confirm while skip keeps the full single-player draft.
   */
  readonly hasNonTextContent: boolean;
  /** Stable id so the delivery desk post is idempotent and never delivered twice. */
  readonly requestId: string;
  /** The room the parked row was recorded in; the delivery command must address it. */
  readonly room: string;
  /**
   * The server-side park record's state: confirm/skip stay disabled until the park post
   * has a definitive receipt ("parked"), so a choose can never race a late park.
   */
  readonly parkState: "parking" | "parked" | "failed";
  readonly parkError: string | null;
};

export type TeamWorkspaceRecord = {
  readonly mode: TeamWorkspaceMode;
  /** The last desk receipt revision; choose/draft carry it for optimistic concurrency. */
  readonly revision: number;
  readonly roster: Roster | null;
  readonly pending: PendingOriginalMessage | null;
  readonly setupOpen: boolean;
  /**
   * The confirmed parked request whose delivery command still needs to run (a crash between
   * choose(confirm) and delivery, restored from the snapshot's `readyToDeliver`).
   */
  readonly deliveryPending: PendingOriginalMessage | null;
  readonly deliveryError: string | null;
  /** The room's pause marker, from the snapshot and this client's own stop/resume receipts. */
  readonly paused: boolean;
  /** The current authorization scope (default C / level 1); updated only after a receipt. */
  readonly policy: DeskPolicySnapshot;
  /** The room's task snapshot: stop controls and the timeline read id/attempt from it. */
  readonly tasks: ReadonlyArray<DeskTaskSnapshot>;
};

type TeamWorkspaceStore = {
  readonly workspaces: Readonly<Record<string, TeamWorkspaceRecord>>;
  /** Rehydrates one workspace from the deskSetup snapshot; never clobbers a live record. */
  hydrate: (workspace: string, snapshot: DeskSetupSnapshot) => void;
  parkMessage: (
    workspace: string,
    prompt: string,
    requestId: string,
    hasNonTextContent: boolean,
    room: string,
  ) => void;
  /** Settles the park post: confirm/skip unlock only on a definitive receipt. */
  parkSettled: (workspace: string, ok: boolean, error: string | null) => void;
  setParkState: (workspace: string, parkState: PendingOriginalMessage["parkState"]) => void;
  openSetup: (workspace: string) => void;
  closeSetup: (workspace: string) => void;
  adoptMode: (workspace: string, mode: TeamWorkspaceMode, revision: number) => void;
  saveRoster: (workspace: string, roster: Roster, revision: number) => void;
  clearPending: (workspace: string) => void;
  setDeliveryPending: (workspace: string, pending: PendingOriginalMessage) => void;
  clearDeliveryPending: (workspace: string) => void;
  setDeliveryError: (workspace: string, error: string | null) => void;
  setPolicy: (workspace: string, policy: DeskPolicySnapshot) => void;
  setPaused: (workspace: string, paused: boolean) => void;
  setTasks: (workspace: string, tasks: ReadonlyArray<DeskTaskSnapshot>) => void;
  /** Locally marks one task state after a successful stop/resume receipt. */
  setTaskState: (workspace: string, taskId: string, state: DeskTaskSnapshot["state"]) => void;
};

const EMPTY_TEAM_WORKSPACES: Readonly<Record<string, TeamWorkspaceRecord>> = {};
const DEFAULT_DESK_POLICY: DeskPolicySnapshot = { mode: "C", level: 1 };

export const useTeamWorkspaceStore = create<TeamWorkspaceStore>()((set) => ({
  workspaces: EMPTY_TEAM_WORKSPACES,
  hydrate: (workspace, snapshot) =>
    set((state) => {
      if (state.workspaces[workspace] !== undefined) return state;
      return {
        workspaces: {
          ...state.workspaces,
          [workspace]: {
            mode: snapshot.mode,
            revision: snapshot.revision,
            roster: snapshot.roster,
            pending:
              snapshot.pending === null
                ? null
                : {
                    // Server-parked requests are text-only by construction; attachments and
                    // context stay on the single-player draft and are never parked server-side.
                    prompt: snapshot.pending.prompt,
                    requestId: snapshot.pending.id,
                    room: snapshot.pending.room,
                    hasNonTextContent: false,
                    parkState: "parked",
                    parkError: null,
                  },
            // A reloaded parked request re-opens the decision; other modes stay closed.
            setupOpen: snapshot.pending !== null,
            deliveryPending:
              snapshot.readyToDeliver === null
                ? null
                : {
                    prompt: snapshot.readyToDeliver.prompt,
                    requestId: snapshot.readyToDeliver.id,
                    room: snapshot.readyToDeliver.room,
                    hasNonTextContent: false,
                    parkState: "parked",
                    parkError: null,
                  },
            deliveryError: null,
            paused: snapshot.paused,
            policy: snapshot.policy,
            tasks: snapshot.tasks,
          },
        },
      };
    }),
  parkMessage: (workspace, prompt, requestId, hasNonTextContent, room) =>
    set((state) => ({
      workspaces: {
        ...state.workspaces,
        [workspace]: {
          mode: "new",
          revision: 0,
          roster: null,
          pending: {
            prompt,
            requestId,
            room,
            hasNonTextContent,
            parkState: "parking",
            parkError: null,
          },
          setupOpen: true,
          deliveryPending: null,
          deliveryError: null,
          paused: false,
          policy: DEFAULT_DESK_POLICY,
          tasks: [],
        },
      },
    })),
  openSetup: (workspace) =>
    set((state) => {
      const current = state.workspaces[workspace];
      return {
        workspaces: {
          ...state.workspaces,
          [workspace]: {
            mode: current?.mode ?? "new",
            revision: current?.revision ?? 0,
            roster: current?.roster ?? null,
            pending: current?.pending ?? null,
            setupOpen: true,
            deliveryPending: current?.deliveryPending ?? null,
            deliveryError: current?.deliveryError ?? null,
            paused: current?.paused ?? false,
            policy: current?.policy ?? DEFAULT_DESK_POLICY,
            tasks: current?.tasks ?? [],
          },
        },
      };
    }),
  closeSetup: (workspace) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined) return state;
      return {
        workspaces: { ...state.workspaces, [workspace]: { ...current, setupOpen: false } },
      };
    }),
  adoptMode: (workspace, mode, revision) =>
    set((state) => {
      const current = state.workspaces[workspace];
      return {
        workspaces: {
          ...state.workspaces,
          [workspace]: {
            mode,
            revision,
            roster: current?.roster ?? null,
            pending: current?.pending ?? null,
            setupOpen: false,
            deliveryPending: current?.deliveryPending ?? null,
            deliveryError: current?.deliveryError ?? null,
            paused: current?.paused ?? false,
            policy: current?.policy ?? DEFAULT_DESK_POLICY,
            tasks: current?.tasks ?? [],
          },
        },
      };
    }),
  saveRoster: (workspace, roster, revision) =>
    set((state) => {
      const current = state.workspaces[workspace];
      return {
        workspaces: {
          ...state.workspaces,
          [workspace]: {
            mode: current?.mode ?? "new",
            revision,
            roster,
            pending: current?.pending ?? null,
            setupOpen: current?.setupOpen ?? false,
            deliveryPending: current?.deliveryPending ?? null,
            deliveryError: current?.deliveryError ?? null,
            paused: current?.paused ?? false,
            policy: current?.policy ?? DEFAULT_DESK_POLICY,
            tasks: current?.tasks ?? [],
          },
        },
      };
    }),
  clearPending: (workspace) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined) return state;
      return {
        workspaces: { ...state.workspaces, [workspace]: { ...current, pending: null } },
      };
    }),
  parkSettled: (workspace, ok, error) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined || current.pending === null) return state;
      return {
        workspaces: {
          ...state.workspaces,
          [workspace]: {
            ...current,
            pending: {
              ...current.pending,
              parkState: ok ? "parked" : "failed",
              parkError: error,
            },
          },
        },
      };
    }),
  setParkState: (workspace, parkState) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined || current.pending === null) return state;
      return {
        workspaces: {
          ...state.workspaces,
          [workspace]: {
            ...current,
            pending: { ...current.pending, parkState, parkError: null },
          },
        },
      };
    }),
  setDeliveryPending: (workspace, deliveryPending) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined) return state;
      return {
        workspaces: { ...state.workspaces, [workspace]: { ...current, deliveryPending } },
      };
    }),
  clearDeliveryPending: (workspace) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined) return state;
      return {
        workspaces: {
          ...state.workspaces,
          [workspace]: { ...current, deliveryPending: null, deliveryError: null },
        },
      };
    }),
  setDeliveryError: (workspace, deliveryError) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined) return state;
      return { workspaces: { ...state.workspaces, [workspace]: { ...current, deliveryError } } };
    }),
  setPolicy: (workspace, policy) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined) return state;
      return { workspaces: { ...state.workspaces, [workspace]: { ...current, policy } } };
    }),
  setPaused: (workspace, paused) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined) return state;
      return { workspaces: { ...state.workspaces, [workspace]: { ...current, paused } } };
    }),
  setTasks: (workspace, tasks) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined) return state;
      return { workspaces: { ...state.workspaces, [workspace]: { ...current, tasks } } };
    }),
  setTaskState: (workspace, taskId, taskState) =>
    set((state) => {
      const current = state.workspaces[workspace];
      if (current === undefined) return state;
      return {
        workspaces: {
          ...state.workspaces,
          [workspace]: {
            ...current,
            tasks: current.tasks.map((task) =>
              task.id === taskId ? { ...task, state: taskState } : task,
            ),
          },
        },
      };
    }),
}));

export function useTeamWorkspace(
  environmentId: string | null,
  projectId: string | null,
): TeamWorkspaceRecord | undefined {
  return useTeamWorkspaceStore((state) =>
    environmentId === null || projectId === null
      ? undefined
      : state.workspaces[teamWorkspaceKey(environmentId, projectId)],
  );
}

export function newDeskRequestId(): string {
  return `desk:${randomUUID()}`;
}

/** C13 has one room per project; later tasks add named rooms. */
export const DESK_DEFAULT_ROOM = "main";

/**
 * The one park decision shared by every send path (the direct composer send and the
 * detached dictation capture): an unconfigured workspace parks the first request instead
 * of dispatching it. `mode` is the workspace record's mode, or undefined without one.
 */
export function shouldParkDeskSend(input: {
  readonly deskContainer: boolean;
  readonly mode: TeamWorkspaceMode | undefined;
  readonly prompt: string;
}): boolean {
  return (
    input.deskContainer &&
    input.prompt.trim() !== "" &&
    (input.mode === undefined || (input.mode !== "solo" && input.mode !== "team"))
  );
}

/**
 * Whether a composer send context carries anything beyond the prompt text. Team delivery
 * (C13) only moves text, so a parked draft with such content keeps confirm blocked while
 * skip still delivers the whole original single-player draft.
 */
export function deskSendContextHasNonTextContent(context: {
  readonly images: ReadonlyArray<unknown>;
  readonly files: ReadonlyArray<unknown>;
  readonly terminalContexts: ReadonlyArray<unknown>;
  readonly previewAnnotations: ReadonlyArray<unknown>;
  readonly reviewComments: ReadonlyArray<unknown>;
  readonly threadContexts: ReadonlyArray<unknown>;
  readonly environmentContexts: ReadonlyArray<unknown>;
}): boolean {
  return (
    context.images.length > 0 ||
    context.files.length > 0 ||
    context.terminalContexts.length > 0 ||
    context.previewAnnotations.length > 0 ||
    context.reviewComments.length > 0 ||
    context.threadContexts.length > 0 ||
    context.environmentContexts.length > 0
  );
}

/** A desk command run as the team surface sees it: the receipt revision, or the server's error. */
export type DeskCommandOutcome =
  | { readonly ok: true; readonly revision: number }
  | {
      readonly ok: false;
      readonly message: string;
      /** The DeskError code ("revision"/"pending"/…), null when the failure has no code. */
      readonly code: string | null;
    };

/** One read-only advisor discussion turn; the server returns a reply and optional roster draft. */
export type DeskDiscussRequest = {
  readonly requestId: string;
  readonly advisor: ModelSelection;
  readonly goal: string;
  readonly message: string;
  readonly history: ReadonlyArray<DeskAdvisorTurn>;
  readonly draft: Roster | null;
};

export type DeskDiscussOutcome =
  | {
      readonly ok: true;
      readonly reply: string;
      readonly roster: Roster | null;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly code: string | null;
    };

/** Test-only: drops every in-memory workspace record between renders. */
export function __resetTeamWorkspacesForTests(): void {
  useTeamWorkspaceStore.setState({ workspaces: EMPTY_TEAM_WORKSPACES });
}
