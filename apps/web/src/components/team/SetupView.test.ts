import { expect, test } from "vite-plus/test";

import type { ProviderDriverKind, ServerProvider } from "@t3tools/contracts";

import {
  DESK_DEFAULT_ROOM,
  deskCandidateAvailability,
  deskSendContextHasNonTextContent,
  projectDeskCandidates,
  rosterDraftProblem,
  rosterFromDraft,
  setupView,
  shouldParkDeskSend,
  teamWorkspaceKey,
  useTeamWorkspaceStore,
  __resetTeamWorkspacesForTests,
} from "./SetupView.ts";

test("C13 第二版桌面外壳与首次组队", () => {
  expect(setupView("new", false)).toBe("setup");
  expect(setupView("solo", false)).toBe("solo");
  expect(setupView("team", true)).toBe("setup");
  expect(setupView("team", false)).toBe("team");
});

test("C13 setupView keeps unconfigured modes in setup", () => {
  expect(setupView("new", true)).toBe("setup");
  expect(setupView("solo", true)).toBe("setup");
  expect(setupView("unknown", false)).toBe("setup");
});

const provider = (
  overrides: Partial<ServerProvider>,
): Pick<ServerProvider, "driver" | "installed" | "enabled" | "status" | "auth"> => ({
  driver: "codex" as ProviderDriverKind,
  installed: true,
  enabled: true,
  status: "ready",
  auth: { status: "authenticated" },
  ...overrides,
});

test("C13 candidate availability mirrors the server projection", () => {
  expect(deskCandidateAvailability(provider({}))).toBe("ready");
  expect(deskCandidateAvailability(provider({ auth: { status: "unauthenticated" } }))).toBe(
    "login",
  );
  expect(deskCandidateAvailability(provider({ auth: { status: "unknown" } }))).toBe("unknown");
  expect(deskCandidateAvailability(provider({ status: "error" }))).toBe("unavailable");
  expect(deskCandidateAvailability(provider({ status: "disabled" }))).toBe("unavailable");
  expect(deskCandidateAvailability(provider({ installed: false }))).toBe("unavailable");
  expect(deskCandidateAvailability(provider({ enabled: false }))).toBe("unavailable");
  // Remote delegation and mock drivers are never local candidates.
  expect(deskCandidateAvailability(provider({ driver: "acpRegistry" as ProviderDriverKind }))).toBe(
    "unavailable",
  );
  expect(deskCandidateAvailability(provider({ driver: "mock" as ProviderDriverKind }))).toBe(
    "unavailable",
  );
});

test("C13 candidate projection keeps only local CLI providers and carries diagnostics", () => {
  const candidates = projectDeskCandidates([
    provider({}) as ServerProvider,
    provider({ driver: "acpRegistry" as ProviderDriverKind }) as ServerProvider,
    provider({ installed: false }) as ServerProvider,
    provider({ auth: { status: "unauthenticated" } }) as ServerProvider,
  ]);
  expect(candidates.map((candidate) => candidate.availability)).toEqual([
    "ready",
    "unavailable",
    "login",
  ]);
  expect(candidates[1]!.diagnostic).toBe("not-installed");
  expect(candidates[2]!.diagnostic).toBe("login");
});

test("C13 roster draft problems catch everything confirm must refuse", () => {
  const ready = new Set(["codex", "claudeAgent"]);
  const member = (id = "m1") => ({
    id,
    name: "R1",
    role: "reviewer",
    prompt: "check",
    instance: "codex",
    model: "gpt",
    effort: "",
    tools: [] as ReadonlyArray<string>,
    level: 2,
  });
  expect(rosterDraftProblem({ members: [], leader: null }, ready)).toBe("empty");
  expect(rosterDraftProblem({ members: [member(), member()], leader: null }, ready)).toBe(
    "duplicate-ids",
  );
  expect(rosterDraftProblem({ members: [member()], leader: "nobody" }, ready)).toBe(
    "leader-not-member",
  );
  expect(rosterDraftProblem({ members: [member("  ")], leader: null }, ready)).toBe(
    "missing-fields",
  );
  expect(
    rosterDraftProblem(
      { members: [{ ...member(), instance: "acpRegistry" }], leader: null },
      ready,
    ),
  ).toBe("agent-not-ready");
  expect(rosterDraftProblem({ members: [{ ...member(), level: 5 }], leader: null }, ready)).toBe(
    "level-out-of-range",
  );
  expect(rosterDraftProblem({ members: [member()], leader: "m1" }, ready)).toBeNull();
});

test("C13 rosterFromDraft trims and drops empty optional fields", () => {
  const roster = rosterFromDraft({
    members: [
      {
        id: " m1 ",
        name: " R1 ",
        role: " review ",
        prompt: " check ",
        instance: "codex",
        model: "gpt",
        effort: " ",
        tools: ["", "  edit  "],
        level: 2,
      },
    ],
    leader: "m1",
  });
  expect(roster).toEqual({
    members: [
      {
        id: "m1",
        name: "R1",
        role: "review",
        prompt: "check",
        instance: "codex",
        model: "gpt",
        tools: ["edit"],
        level: 2,
      },
    ],
    leader: "m1",
  });
});

test("C13 workspace key matches the server contract", () => {
  expect(teamWorkspaceKey("environment-a", "project-b")).toBe("environment-a:project-b");
});

test("C13 shared park decision guards every send path identically", () => {
  expect(shouldParkDeskSend({ deskContainer: true, mode: undefined, prompt: "do it" })).toBe(true);
  expect(shouldParkDeskSend({ deskContainer: true, mode: "new", prompt: "do it" })).toBe(true);
  expect(shouldParkDeskSend({ deskContainer: true, mode: "solo", prompt: "do it" })).toBe(false);
  expect(shouldParkDeskSend({ deskContainer: true, mode: "team", prompt: "do it" })).toBe(false);
  // Outside the recognized container, even an unconfigured workspace never parks.
  expect(shouldParkDeskSend({ deskContainer: false, mode: undefined, prompt: "do it" })).toBe(
    false,
  );
  expect(shouldParkDeskSend({ deskContainer: true, mode: undefined, prompt: "   " })).toBe(false);
});

test("C13 send context detects attachments and context beyond the prompt text", () => {
  const context = {
    images: [],
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
  };
  expect(deskSendContextHasNonTextContent(context)).toBe(false);
  for (const key of [
    "images",
    "files",
    "terminalContexts",
    "previewAnnotations",
    "reviewComments",
    "threadContexts",
    "environmentContexts",
  ] as const) {
    expect(deskSendContextHasNonTextContent({ ...context, [key]: [{}] }), key).toBe(true);
  }
});

test("C13 parkMessage records the non-text-content flag for the setup surface", () => {
  __resetTeamWorkspacesForTests();
  const workspace = teamWorkspaceKey("environment-a", "project-b");
  useTeamWorkspaceStore
    .getState()
    .parkMessage(workspace, "check this", "desk:req-1", true, DESK_DEFAULT_ROOM);
  expect(useTeamWorkspaceStore.getState().workspaces[workspace]).toEqual({
    mode: "new",
    revision: 0,
    roster: null,
    pending: {
      prompt: "check this",
      requestId: "desk:req-1",
      room: "main",
      hasNonTextContent: true,
      parkState: "parking",
      parkError: null,
    },
    setupOpen: true,
    deliveryPending: null,
    deliveryError: null,
    paused: false,
    policy: { mode: "C", level: 1 },
    tasks: [],
  });
  useTeamWorkspaceStore
    .getState()
    .parkMessage(workspace, "text only", "desk:req-2", false, DESK_DEFAULT_ROOM);
  expect(useTeamWorkspaceStore.getState().workspaces[workspace]?.pending).toEqual({
    prompt: "text only",
    requestId: "desk:req-2",
    room: "main",
    hasNonTextContent: false,
    parkState: "parking",
    parkError: null,
  });
});
