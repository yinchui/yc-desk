import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
  type DeskCommand,
  type DeskDiscussInput,
  type DeskEvent,
  type DeskSetupSnapshot,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { DraftId, readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import { __resetTeamWorkspacesForTests } from "~/components/team/SetupView";
import { TeamShell } from "~/components/team/TeamShell";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render, stubGlobal } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Counts elements across the rendered page; the browser harness has no locator API. */
const countOf = (selector: string) => document.querySelectorAll(selector).length;

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

class DeskCommandDenied extends Schema.TaggedError<DeskCommandDenied>()("DeskCommandDenied", {
  message: Schema.String,
}) {}

class DeskCommandCoded extends Schema.TaggedError<DeskCommandCoded>()("DeskCommandCoded", {
  code: Schema.String,
  message: Schema.String,
}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef)).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [deletedPath] }));
  await router.load();
  const leftDeletedThread = new Promise<string>((resolve) => {
    const unsubscribe = router.history.subscribe(() => {
      if (router.history.location.pathname === deletedPath) return;
      unsubscribe();
      resolve(router.history.location.pathname);
    });
  });
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  expect(await leftDeletedThread).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${delegated.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

/** The recognized local YC Desk container: the desktop bridge with YC Desk branding. */
function installDeskContainer(): Disposable {
  return stubGlobal("desktopBridge", {
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentBearerToken: () => Promise.resolve("desktop-bearer-token"),
    getWindowZoomFactor: () => 1,
    onQuitShortcut: () => () => {},
    onMenuAction: () => () => {},
    getAppBranding: () => ({
      baseName: "YC Desk",
      stageLabel: "Beta",
      displayName: "YC Desk (Beta)",
    }),
  });
}

/** Answers desk commands with receipts and records each command, until disposed. */
function answerDeskCommands(commands: DeskCommand[]): Disposable {
  let revision = 0;
  return answerRpc(WS_METHODS.deskCommand, (input: DeskCommand) => {
    commands.push(input);
    revision += 1;
    return Effect.succeed({ id: input.requestId, revision });
  });
}

/** The default deskSetup snapshot an untouched workspace hydrates. */
function deskSetupSnapshot(overrides: Partial<DeskSetupSnapshot> = {}): DeskSetupSnapshot {
  return {
    projectId: PROJECT_ID,
    room: "main",
    revision: 0,
    mode: "new",
    roster: null,
    pending: null,
    readyToDeliver: null,
    paused: false,
    policy: { mode: "C", level: 1 },
    tasks: [],
    ...overrides,
  };
}

const DESK_TEAM_ROSTER = {
  members: [
    {
      id: "m1",
      name: "Checker",
      role: "reviewer",
      prompt: "You are a team member.",
      instance: "codex",
      model: "gpt-5.4",
      tools: [],
      level: 1,
    },
    {
      id: "m2",
      name: "Analyst",
      role: "analyst",
      prompt: "You are a team member.",
      instance: "codex",
      model: "gpt-5.4",
      tools: [],
      level: 1,
    },
  ],
  leader: null,
};

const deskTeamSetupSnapshot = (overrides: Partial<DeskSetupSnapshot> = {}): DeskSetupSnapshot =>
  deskSetupSnapshot({
    mode: "team",
    revision: 2,
    roster: DESK_TEAM_ROSTER,
    ...overrides,
  });

async function renderDeskThread(
  threadName: string,
  setup: DeskSetupSnapshot = deskSetupSnapshot(),
) {
  __resetTeamWorkspacesForTests();
  const stack = new AsyncDisposableStack();
  try {
    const thread = threadWithHistory(threadName, 1);
    stack.use(installFakeEnvironment([thread], { acceptCommands: true }));
    stack.use(installDeskContainer());
    stack.use(answerRpc(WS_METHODS.deskSetup, () => Effect.succeed(setup)));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    const screen = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    stack.use(screen);
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
    return stack.move();
  } catch (error) {
    await stack.disposeAsync();
    throw error;
  }
}

const deskEvent = (overrides: Partial<DeskEvent> & { readonly id: string }): DeskEvent => ({
  projectId: PROJECT_ID,
  room: "main",
  seq: 1,
  kind: "event",
  body: {},
  ...overrides,
});

/** The team composer's text area; the single-player composer sits underneath the shell. */
const teamEditor = () => page.getByLabelText("Message the team");

it("C13 第二版桌面外壳与首次组队：第一条消息暂存，取消不投递，单人路径原样保留", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread("thread-c13-cancel");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("C13 cancel request");
  await userEvent.keyboard("{Enter}");

  // The setup surface offers the three entries; discussion is available with the ready local
  // candidate, and manual/skip remain available.
  await expect.element(page.getByText("YC Desk first-time team setup")).toBeVisible();
  const discuss = page.getByRole("button", { name: /Discuss with a local advisor/ });
  await expect.element(discuss).toBeVisible();
  expect((discuss.element() as HTMLButtonElement).disabled).toBe(false);
  await expect.element(page.getByText("Manual setup")).toBeVisible();
  await expect.element(page.getByText("Skip and stay single-player")).toBeVisible();

  // Nothing was delivered: no orchestration dispatch, no desk command.
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(page.getByText("YC Desk first-time team setup")).not.toBeInTheDocument();
  // Cancel keeps the input intact: the parked prompt returns to the composer and nothing was sent.
  await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("C13 cancel request");
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);
  // The parked text was recorded server-side (mode stays new); no decision, no delivery.
  expect(
    deskCommands.filter(
      (command) =>
        command.action === "post" &&
        typeof command.body === "object" &&
        command.body !== null &&
        !Array.isArray(command.body) &&
        (command.body as Record<string, unknown>).text === "C13 cancel request",
    ),
  ).toHaveLength(1);
  expect(deskCommands.some((command) => command.action === "choose")).toBe(false);
});

it("C13 第二版桌面外壳与首次组队：确认提交 roster 且仅投递一次原始请求", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  const deskSubscribes: unknown[] = [];
  using _events = answerRpc(WS_METHODS.deskSubscribe, (input) => {
    deskSubscribes.push(input);
    return Stream.succeed({
      projectId: PROJECT_ID,
      room: "main",
      seq: 1,
      id: "delivery-1",
      kind: "delivery",
      body: {
        type: "delivery",
        text: "C13 confirm request",
        projectId: PROJECT_ID,
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        createdBy: "user",
        creationSource: "web",
      },
    });
  });
  await using _app = await renderDeskThread("thread-c13-confirm");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("C13 confirm request");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("YC Desk first-time team setup")).toBeVisible();

  await page.getByText("Manual setup").click();
  await page.getByRole("button", { name: "Add member" }).click();
  await userEvent.type(page.getByLabelText("Name"), "Checker");
  await userEvent.type(page.getByLabelText("Role"), "reviewer");
  await userEvent.type(page.getByLabelText("Prompt"), "check units");
  await page.getByRole("button", { name: "Confirm team" }).click();

  // choose(confirm, roster) then the parked request as one desk post.
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "choose",
        body: expect.objectContaining({
          choice: "confirm",
          roster: expect.objectContaining({
            leader: null,
            members: [
              expect.objectContaining({
                name: "Checker",
                role: "reviewer",
                prompt: "check units",
                instance: "codex",
                model: "gpt-5.4",
                level: 0,
              }),
            ],
          }),
        }),
      }),
    ),
  );
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "post",
        body: expect.objectContaining({ text: "C13 confirm request", to: [], auto: true }),
      }),
    ),
  );
  // The parked request is recorded once at park time and delivered once at confirm time
  // under a derived idempotent requestId, so replayed confirms never deliver twice.
  const posts = deskCommands.filter(
    (command) =>
      command.action === "post" &&
      typeof command.body === "object" &&
      command.body !== null &&
      !Array.isArray(command.body) &&
      (command.body as Record<string, unknown>).text === "C13 confirm request",
  );
  expect(posts).toHaveLength(2);
  expect(posts[1]!.requestId).toBe(`deliver:${posts[0]!.requestId}`);

  // The team shell shows the desk event stream and the confirmed member panel.
  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  await vi.waitFor(() => expect(deskSubscribes).toHaveLength(1));
  await expect.element(page.getByText("C13 confirm request")).toBeVisible();
  await expect.element(page.getByText("Checker")).toBeVisible();
});

it("C13 第二版桌面外壳与首次组队：带附件的首条消息阻止组队确认，跳过保留完整上下文", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread("thread-c13-attachment");
  using _uploads = acceptAttachmentUploads();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "note.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(page.getByRole("img", { name: "note.png" })).toBeVisible();

  await insertText("C13 attachment request");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("YC Desk first-time team setup")).toBeVisible();
  // The setup surface calls out that team delivery would drop the attachment.
  await expect
    .element(page.getByText("Attachments and context are not delivered to the team yet."))
    .toBeVisible();

  await page.getByText("Manual setup").click();
  await page.getByRole("button", { name: "Add member" }).click();
  await userEvent.type(page.getByLabelText("Name"), "Checker");
  await userEvent.type(page.getByLabelText("Role"), "reviewer");
  await userEvent.type(page.getByLabelText("Prompt"), "check units");
  // Confirm is blocked with an explanation; no choose/post may leave the client.
  const confirmButton = page.getByRole("button", { name: "Confirm team" });
  await expect.element(confirmButton).toBeDisabled();
  await expect.element(confirmButton).toHaveAttribute("aria-disabled", "true");
  expect(deskCommands).toEqual([]);
  expect(dispatchedCommands().filter((command) => command.type !== "thread.visit")).toEqual([]);

  // Skip keeps the full original draft on the single-player path, attachment included.
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "choose",
        body: expect.objectContaining({ choice: "skip" }),
      }),
    ),
  );
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: expect.stringContaining("C13 attachment request"),
        attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      }),
    ),
  );
  // The parked text was recorded at park time, but nothing was delivered to the team.
  expect(deskCommands.some((command) => command.requestId.startsWith("deliver:"))).toBe(false);
  await expect.element(page.getByText("YC Desk first-time team setup")).not.toBeInTheDocument();
});

it("C13 第二版桌面外壳与首次组队：跳过后保存单人模式并走原单人投递路径", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread("thread-c13-skip");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("C13 skip request");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("YC Desk first-time team setup")).toBeVisible();

  await page.getByText("Skip and stay single-player").click();

  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "choose",
        body: expect.objectContaining({ choice: "skip" }),
      }),
    ),
  );
  // The single-player path delivers the parked message.
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: expect.stringContaining("C13 skip request"),
      }),
    ),
  );
  // The parked text was recorded server-side at park time, but nothing was delivered to
  // the team: skip keeps the single-player path, so no delivery command may exist.
  expect(deskCommands.some((command) => command.requestId.startsWith("deliver:"))).toBe(false);
  await expect.element(page.getByText("YC Desk first-time team setup")).not.toBeInTheDocument();
  await expect.element(page.getByText("C13 skip request")).toBeVisible();
});

// ── C14: team conversation timeline, routing and permission controls ──────────────────

const deskPostEvent = (id: string, text: string, seq: number): DeskEvent =>
  deskEvent({
    id,
    seq,
    kind: "delivery",
    body: {
      type: "delivery",
      message: id,
      text,
      projectId: PROJECT_ID,
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      createdBy: "user",
      creationSource: "web",
    },
  });

const deskHandoffEvent = (
  id: string,
  seq: number,
  sender: string,
  target: string,
  text: string,
): DeskEvent =>
  deskEvent({
    id,
    seq,
    kind: "handoff",
    body: { type: "handoff", kind: "mention", target, sender, text, replyTo: null, depth: 0 },
  });

it("C14 重载后从快照恢复团队与待发消息并重新进入组队引导", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread(
    "thread-c14-hydrate",
    deskSetupSnapshot({
      mode: "new",
      pending: { id: "parked-7", prompt: "Reloaded prompt", room: "main" },
    }),
  );

  // The rehydrated workspace re-opens the setup decision with the parked message intact.
  await expect.element(page.getByText("YC Desk first-time team setup")).toBeVisible();
  await expect.element(page.getByText("Reloaded prompt")).toBeVisible();
});

it("C14 重载后团队工作区直接显示 TeamShell 与成员名单", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread("thread-c14-reload", deskTeamSetupSnapshot());

  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  await expect.element(page.getByText("YC Desk first-time team setup")).not.toBeInTheDocument();
  await expect.element(page.getByText("Checker")).toBeVisible();
  await expect.element(page.getByText("Analyst")).toBeVisible();
});

it("C14 双成员流式交错：按事件序号渲染成员姓名与消息", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  using _events = answerRpc(WS_METHODS.deskSubscribe, () =>
    Stream.fromIterable([
      deskPostEvent("post:req-1", "Check my units", 2),
      deskHandoffEvent("handoff:h1", 4, "m1", "m2", "Here is the data"),
      deskHandoffEvent("handoff:h2", 6, "m2", "m1", "Data checked"),
    ]),
  );
  await using _app = await renderDeskThread("thread-c14-stream", deskTeamSetupSnapshot());

  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  await expect.element(page.getByText("Check my units")).toBeVisible();
  await expect.element(page.getByText("Here is the data")).toBeVisible();
  await expect.element(page.getByText("Data checked")).toBeVisible();
  // Both member messages render under their roster names (the panel lists them too).
  await expect.element(page.getByText("Checker").first()).toBeVisible();
  await expect.element(page.getByText("Analyst").first()).toBeVisible();
});

it("C14 成员标签：选择生成可删除 ID 标签，粘贴 @ 文本不生成目标", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread("thread-c14-tags", deskTeamSetupSnapshot());
  await expect.element(page.getByText("Team conversation").first()).toBeVisible();

  await userEvent.click(teamEditor());
  // Pasted literal text keeps the @ mention as plain text: no structured target is created.
  await insertText("ask @Checker to check");
  expect(countOf("[data-member-tag]")).toBe(0);

  await page.getByRole("button", { name: "Mention members" }).click();
  await page.getByRole("button", { name: "Mention Checker" }).click();
  await vi.waitFor(() => expect(countOf('[data-member-tag="m1"]')).toBe(1));
  await page.getByRole("button", { name: "Remove Checker" }).click();
  await vi.waitFor(() => expect(countOf("[data-member-tag]")).toBe(0));

  await page.getByRole("button", { name: "Mention members" }).click();
  await page.getByRole("button", { name: "Mention Checker" }).click();
  await userEvent.click(teamEditor());
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "post",
        body: expect.objectContaining({ text: "ask @Checker to check", to: ["m1"], auto: true }),
      }),
    ),
  );
});

it("C14 提交路径唯一：Enter 与按钮共用同一幂等 requestId 且每次只提交一次", async () => {
  const deskCommands: DeskCommand[] = [];
  let failNext = true;
  using _desk = answerRpc(WS_METHODS.deskCommand, (input: DeskCommand) => {
    deskCommands.push(input);
    if (failNext && input.action === "post") {
      failNext = false;
      return Effect.fail(new DeskCommandDenied({ message: "temporary failure" }));
    }
    return Effect.succeed({ id: input.requestId, revision: 2 });
  });
  await using _app = await renderDeskThread("thread-c14-request", deskTeamSetupSnapshot());
  await expect.element(page.getByText("Team conversation").first()).toBeVisible();

  await userEvent.click(teamEditor());
  await insertText("retry once");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("alert")).toHaveTextContent("temporary failure");

  // The button retries the same draft: the same idempotent requestId, and no second send
  // from the form or Enter path.
  await page.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(deskCommands).toHaveLength(2));
  expect(deskCommands[0]!.requestId).toBe(deskCommands[1]!.requestId);
  expect(deskCommands.filter((command) => command.action === "post")).toHaveLength(2);
});

it("C14 手动/智能路由切换：post 携带结构化 to 与 auto", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread("thread-c14-route", deskTeamSetupSnapshot());
  await expect.element(page.getByText("Team conversation").first()).toBeVisible();

  // Manual routing without a target blocks sending.
  await page.getByRole("button", { name: "Smart routing on" }).click();
  await expect.element(page.getByRole("button", { name: "Send" })).toBeDisabled();

  await page.getByRole("button", { name: "Mention members" }).click();
  await page.getByRole("button", { name: "Mention Checker" }).click();
  await userEvent.click(teamEditor());
  await insertText("manual task");
  await page.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "post",
        body: expect.objectContaining({ text: "manual task", to: ["m1"], auto: false }),
      }),
    ),
  );
});

it("C14 B/C 切换仅在收据后生效且失败恢复旧值，成员消息不得触发切换", async () => {
  const deskCommands: DeskCommand[] = [];
  let failPolicy = true;
  using _desk = answerRpc(WS_METHODS.deskCommand, (input: DeskCommand) => {
    deskCommands.push(input);
    if (failPolicy && input.action === "policy") {
      return Effect.fail(new DeskCommandDenied({ message: "policy denied" }));
    }
    return Effect.succeed({ id: input.requestId, revision: 2 });
  });
  using _events = answerRpc(WS_METHODS.deskSubscribe, () =>
    Stream.fromIterable([deskHandoffEvent("handoff:h1", 2, "m1", "m2", "working on it")]),
  );
  await using _app = await renderDeskThread("thread-c14-policy", deskTeamSetupSnapshot());
  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  await expect.element(page.getByText("working on it")).toBeVisible();

  // A member event is display-only: the scope stays C.
  await expect.element(page.getByText("Mode C · level 1")).toBeVisible();

  await page.getByRole("button", { name: "Switch to mode B" }).click();
  await vi.waitFor(() =>
    expect(deskCommands.some((command) => command.action === "policy")).toBe(true),
  );
  await expect.element(page.getByRole("alert")).toHaveTextContent("policy denied");
  // No receipt: the displayed scope never moved.
  await expect.element(page.getByText("Mode C · level 1")).toBeVisible();

  failPolicy = false;
  await page.getByRole("button", { name: "Switch to mode B" }).click();
  await expect.element(page.getByText("Mode B · full autonomy")).toBeVisible();
});

it("C14 单成员停止携带正确 taskId/attempt，暂停全队调用无 taskId 的 stop", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread(
    "thread-c14-stop",
    deskTeamSetupSnapshot({
      tasks: [
        {
          id: "t1",
          title: "Check units",
          member: "m1",
          deps: [],
          reviewer: null,
          files: [],
          state: "running",
          attempt: 2,
          revision: 0,
          artifact: null,
          error: null,
        },
      ],
    }),
  );
  await expect.element(page.getByText("Team conversation").first()).toBeVisible();

  await page.getByRole("button", { name: "Stop Checker" }).click();
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "stop",
        body: expect.objectContaining({ taskId: "t1", attempt: 2 }),
      }),
    ),
  );
  await page.getByRole("button", { name: "Pause team" }).click();
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(expect.objectContaining({ action: "stop", body: {} })),
  );
  await expect.element(page.getByRole("button", { name: "Resume team" })).toBeVisible();
  await page.getByRole("button", { name: "Resume team" }).click();
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(expect.objectContaining({ action: "resume", body: {} })),
  );
});

it("C14 重复事件去重：同一事件出现两次只渲染一次且保留滚动回看", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  // A replay/live overlap re-sends one event; mergeEvents dedupes by id, so it renders once.
  using _events = answerRpc(WS_METHODS.deskSubscribe, () =>
    Stream.fromIterable([
      deskPostEvent("post:e1", "first", 1),
      deskPostEvent("post:e2", "second", 2),
      deskPostEvent("post:e2", "second", 2),
      deskPostEvent("post:e3", "third", 3),
    ]),
  );
  await using _app = await renderDeskThread("thread-c14-gap", deskTeamSetupSnapshot());

  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  await expect.element(page.getByText("first")).toBeVisible();
  await expect.element(page.getByText("second")).toBeVisible();
  await expect.element(page.getByText("third")).toBeVisible();
  await vi.waitFor(() => expect(countOf('[data-event-id="post:e2"]')).toBe(1));
  await vi.waitFor(() => expect(countOf('[data-event-id="post:e3"]')).toBe(1));
});

it("C14 点击事件在左侧面板定位成员", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  const subscribes: unknown[] = [];
  using _events = answerRpc(WS_METHODS.deskSubscribe, (input) => {
    subscribes.push(input);
    return Stream.fromIterable([deskHandoffEvent("handoff:h1", 2, "m1", "m2", "look at this")]);
  });
  await using _app = await renderDeskThread("thread-c14-locate", deskTeamSetupSnapshot());

  await vi.waitFor(() => expect(subscribes.length).toBeGreaterThanOrEqual(1));
  await expect.element(page.getByText("look at this")).toBeVisible();
  await page.getByRole("button", { name: "Locate Checker" }).click();
  await vi.waitFor(() => expect(countOf('[data-member-id="m1"][data-highlighted="true"]')).toBe(1));
});

it("C14 切换到单人模式经 choose skip 服务端确认后离开团队界面", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread("thread-c14-solo", deskTeamSetupSnapshot());
  await expect.element(page.getByText("Team conversation").first()).toBeVisible();

  await page.getByRole("button", { name: "Switch to single-player" }).click();
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "choose",
        body: expect.objectContaining({ choice: "skip" }),
      }),
    ),
  );
  await expect.element(page.getByText("Team conversation").first()).not.toBeInTheDocument();
  // The single-player surface returns.
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("C14 暂存收据前禁止组队决策，暂存失败可重试", async () => {
  const deskCommands: DeskCommand[] = [];
  let failFirstPark = true;
  let releasePark: () => void = () => {};
  const parkHeld = new Promise<void>((resolve) => {
    releasePark = resolve;
  });
  using _desk = answerRpc(WS_METHODS.deskCommand, (input: DeskCommand) => {
    deskCommands.push(input);
    if (input.action === "post" && !input.requestId.startsWith("deliver:")) {
      if (failFirstPark) {
        failFirstPark = false;
        return Effect.fail(new DeskCommandDenied({ message: "park failed" }));
      }
      // The retried park stays in flight until released: a deterministic receipt delay.
      return Effect.promise(() => parkHeld).pipe(Effect.as({ id: input.requestId, revision: 0 }));
    }
    return Effect.succeed({ id: input.requestId, revision: 0 });
  });
  await using _app = await renderDeskThread("thread-c14-park");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("park me");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("YC Desk first-time team setup")).toBeVisible();
  // The first park failed: no decision may run and the retry entry is visible.
  await expect.element(page.getByText("park failed")).toBeVisible();
  await expect.element(page.getByText("Manual setup")).toBeVisible();
  await page.getByText("Manual setup").click();
  await page.getByRole("button", { name: "Add member" }).click();
  await userEvent.type(page.getByLabelText("Name"), "Checker");
  await userEvent.type(page.getByLabelText("Role"), "reviewer");
  await userEvent.type(page.getByLabelText("Prompt"), "check units");
  const confirmButton = page.getByRole("button", { name: "Confirm team" });
  await expect.element(confirmButton).toBeDisabled();
  const skipButton = page.getByRole("button", { name: "Skip", exact: true });
  await expect.element(skipButton).toBeDisabled();
  expect(deskCommands.some((command) => command.action === "choose")).toBe(false);

  // Retry: the park is in flight (held), so the decision stays locked until its receipt.
  await page.getByRole("button", { name: "Retry parking" }).click();
  await expect.element(page.getByText("Parking your message…")).toBeVisible();
  await expect.element(confirmButton).toBeDisabled();
  expect(deskCommands.some((command) => command.action === "choose")).toBe(false);

  // The receipt settles: the decision unlocks and confirm proceeds.
  releasePark();
  await expect.element(page.getByText("Parking your message…")).not.toBeInTheDocument();
  await expect.element(confirmButton).not.toBeDisabled();
  await userEvent.click(confirmButton);
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "choose",
        body: expect.objectContaining({ choice: "confirm" }),
      }),
    ),
  );
});

it("C14 重载后自动投递未完成的团队待发且只投递一次", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread(
    "thread-c14-recover",
    deskTeamSetupSnapshot({
      readyToDeliver: { id: "parked-7", prompt: "Auto deliver", room: "main" },
    }),
  );

  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  // The rehydrated team workspace re-delivers with the derived idempotent requestId.
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "post",
        requestId: "deliver:parked-7",
        body: expect.objectContaining({
          text: "Auto deliver",
          to: [],
          auto: true,
          deliveryFrom: "parked-7",
        }),
      }),
    ),
  );
  expect(deskCommands.filter((command) => command.requestId === "deliver:parked-7")).toHaveLength(
    1,
  );
});

it("C14 崩溃遗留收据时自动换新 requestId 且以稳定锚只投递一次", async () => {
  const deskCommands: DeskCommand[] = [];
  let failFirst = true;
  using _desk = answerRpc(WS_METHODS.deskCommand, (input: DeskCommand) => {
    deskCommands.push(input);
    if (input.action === "post" && input.requestId.startsWith("deliver:") && failFirst) {
      failFirst = false;
      return Effect.fail(new DeskCommandCoded({ code: "pending", message: "still being applied" }));
    }
    return Effect.succeed({ id: input.requestId, revision: 2 });
  });
  await using _app = await renderDeskThread(
    "thread-c14-pending-retry",
    deskTeamSetupSnapshot({
      readyToDeliver: { id: "parked-7", prompt: "Auto deliver", room: "main" },
    }),
  );

  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  // The crash-stranded receipt wedges the old id; the watcher retries with a fresh derived id.
  await vi.waitFor(() =>
    expect(deskCommands.filter((command) => command.requestId.startsWith("deliver:"))).toHaveLength(
      2,
    ),
  );
  expect(deskCommands[0]!.requestId).toBe("deliver:parked-7");
  expect(deskCommands[1]!.requestId).toBe("deliver:parked-7:r1");
  for (const command of deskCommands) {
    expect(command.body).toEqual(expect.objectContaining({ deliveryFrom: "parked-7" }));
  }
});

it("C14 投递失败保留横幅可重试", async () => {
  const deskCommands: DeskCommand[] = [];
  let failFirst = true;
  using _desk = answerRpc(WS_METHODS.deskCommand, (input: DeskCommand) => {
    deskCommands.push(input);
    if (input.action === "post" && input.requestId.startsWith("deliver:") && failFirst) {
      failFirst = false;
      return Effect.fail(new DeskCommandCoded({ code: "internal", message: "delivery failed" }));
    }
    return Effect.succeed({ id: input.requestId, revision: 2 });
  });
  await using _app = await renderDeskThread(
    "thread-c14-deliver-retry",
    deskTeamSetupSnapshot({
      readyToDeliver: { id: "parked-8", prompt: "Banner retry", room: "main" },
    }),
  );

  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  await expect.element(page.getByText("delivery failed")).toBeVisible();
  await page.getByRole("button", { name: "Retry delivery" }).click();
  await vi.waitFor(() =>
    expect(deskCommands.filter((command) => command.requestId.startsWith("deliver:"))).toHaveLength(
      2,
    ),
  );
  await expect.element(page.getByText("delivery failed")).not.toBeInTheDocument();
});

it("C14 订阅失败且无事件时显示离线重连提示", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  using _events = answerRpc(WS_METHODS.deskSubscribe, () =>
    Stream.fail(new DeskCommandDenied({ message: "offline" })),
  );
  await using _app = await renderDeskThread("thread-c14-offline", deskTeamSetupSnapshot());

  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  await expect.element(page.getByText("Reconnecting to the team…")).toBeVisible();
});

it("C14 成员工具日志默认隐藏且可切换显示", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  using _events = answerRpc(WS_METHODS.deskSubscribe, () =>
    Stream.fromIterable([
      deskEvent({
        id: "tool:m1",
        seq: 1,
        kind: "tool-log",
        body: { type: "tool-log", member: "m1", text: "secret command" },
      }),
      deskPostEvent("post:e1", "hello", 2),
    ]),
  );
  await using _app = await renderDeskThread("thread-c14-tools", deskTeamSetupSnapshot());

  await expect.element(page.getByText("hello")).toBeVisible();
  await expect.element(page.getByText("secret command")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Show member tool logs" }).click();
  await expect.element(page.getByText("secret command")).toBeVisible();
});

// ── C15: the board and the conversation share one task state ────────────────────────────

const deskFailedTask = () => ({
  id: "t1",
  title: "Check units",
  member: "m1",
  deps: [],
  reviewer: null,
  files: [],
  state: "failed" as const,
  attempt: 2,
  revision: 3,
  artifact: "draft.md",
  error: "units wrong",
});

it("C15 从对话切到看板改派成员，返回对话后归属与状态一致", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  // A task delivery row renders under its task's owner, from the same snapshot rows
  // the board projects: after the reassign receipt both surfaces show the new owner.
  using _events = answerRpc(WS_METHODS.deskSubscribe, () =>
    Stream.fromIterable([
      deskEvent({
        id: "task:t1",
        seq: 2,
        kind: "delivery",
        body: {
          type: "delivery",
          message: "task:t1",
          text: "work result",
          projectId: PROJECT_ID,
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          createdBy: "member",
          creationSource: "web",
        },
      }),
    ]),
  );
  await using _app = await renderDeskThread(
    "thread-c15-reassign",
    deskTeamSetupSnapshot({ tasks: [deskFailedTask()] }),
  );

  // The conversation timeline names the current owner from the shared task snapshot.
  await vi.waitFor(() =>
    expect(document.querySelector('[data-event-id="task:t1"]')?.textContent).toContain("Checker"),
  );

  // Board: the failed task sits in attention; the card selects and reassigns to Analyst.
  await page.getByRole("tab", { name: "Board" }).click();
  await expect.element(page.getByText("Task board").first()).toBeVisible();
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="attention"] [data-task-card="t1"]')).toBe(1),
  );
  await page.getByRole("button", { name: /Check units/ }).click();
  const assignToAnalyst = page.getByRole("button", { name: "Assign to Analyst" });
  await expect.element(assignToAnalyst).toBeVisible();
  // Same-owner reassign is a no-op: the current owner's entry is disabled.
  await expect
    .element(page.getByRole("button", { name: "Assign to Checker" }))
    .toHaveAttribute("aria-disabled", "true");
  await assignToAnalyst.click();
  await vi.waitFor(() =>
    expect(deskCommands).toContainEqual(
      expect.objectContaining({
        action: "assign",
        // The workspace revision travels on the command; the attempt is resolved
        // server-side against the stored task (C12 contract).
        revision: 2,
        body: expect.objectContaining({
          taskId: "t1",
          memberId: "m2",
          deps: [],
          files: [],
          reviewer: null,
        }),
      }),
    ),
  );
  // The receipt projection requeues the task: the card moves to waiting with attempt 3.
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="waiting"] [data-task-card="t1"]')).toBe(1),
  );

  // Back to the conversation: the same store rows name the new owner in the timeline.
  await page.getByRole("tab", { name: "Conversation" }).click();
  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  await vi.waitFor(() =>
    expect(document.querySelector('[data-event-id="task:t1"]')?.textContent).toContain("Analyst"),
  );
  expect(document.querySelector('[data-event-id="task:t1"]')?.textContent).not.toContain("Checker");
});

it("C15 重复验收只提交一次 review 且验收后入口消失", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread(
    "thread-c15-accept",
    deskTeamSetupSnapshot({
      tasks: [{ ...deskFailedTask(), state: "review", artifact: "units.md", error: null }],
    }),
  );

  await page.getByRole("tab", { name: "Board" }).click();
  await expect.element(page.getByText("Task board").first()).toBeVisible();
  await page.getByRole("button", { name: /Check units/ }).click();
  const accept = page.getByRole("button", { name: "Accept task" });
  await expect.element(accept).toBeVisible();

  // Two clicks in one frame: the synchronous latch admits exactly one review command.
  const acceptElement = accept.element() as HTMLButtonElement;
  acceptElement.click();
  acceptElement.click();
  await vi.waitFor(() =>
    expect(deskCommands.filter((command) => command.action === "review")).toHaveLength(1),
  );
  const review = deskCommands.find((command) => command.action === "review");
  expect(review).toEqual(
    expect.objectContaining({
      action: "review",
      body: expect.objectContaining({ taskId: "t1", attempt: 2, accepted: true, opinion: "" }),
    }),
  );
  // Accepted: the card lands in done and the accept entry is gone for good.
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="done"] [data-task-card="t1"]')).toBe(1),
  );
  expect(countOf('button[aria-label="Accept task"]')).toBe(0);
});

it("C15 失败分支仍可查看错误与成果", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread(
    "thread-c15-failed",
    deskTeamSetupSnapshot({ tasks: [deskFailedTask()] }),
  );

  await page.getByRole("tab", { name: "Board" }).click();
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="attention"] [data-task-card="t1"]')).toBe(1),
  );
  // A failed task keeps its error and its artifact visible on the card.
  await expect.element(page.getByText("units wrong")).toBeVisible();
  await expect.element(page.getByText("draft.md")).toBeVisible();
});

it("C15 版本冲突重读 desk.setup 快照并禁用过期动作", async () => {
  const deskCommands: DeskCommand[] = [];
  let setup = deskTeamSetupSnapshot({ tasks: [deskFailedTask()] });
  let setupReads = 0;
  using _desk = answerRpc(WS_METHODS.deskCommand, (input: DeskCommand) => {
    deskCommands.push(input);
    if (input.action === "assign") {
      // The task moved on the server; the refreshed snapshot serves the new row.
      setup = deskTeamSetupSnapshot({
        tasks: [{ ...deskFailedTask(), state: "review", attempt: 3, revision: 5, error: null }],
      });
      return Effect.fail(new DeskCommandCoded({ code: "stale", message: "task moved on" }));
    }
    return Effect.succeed({ id: input.requestId, revision: 3 });
  });
  await using _app = await renderDeskThread(
    "thread-c15-conflict",
    deskTeamSetupSnapshot({ tasks: [deskFailedTask()] }),
  );
  using _setup = answerRpc(WS_METHODS.deskSetup, () => {
    setupReads += 1;
    return Effect.succeed(setup);
  });

  await page.getByRole("tab", { name: "Board" }).click();
  await page.getByRole("button", { name: /Check units/ }).click();
  await page.getByRole("button", { name: "Retry task" }).click();

  // The stale conflict re-reads the setup snapshot and shows the server's message inline.
  await expect.element(page.getByRole("alert")).toHaveTextContent("task moved on");
  await vi.waitFor(() => expect(setupReads).toBeGreaterThanOrEqual(1));
  // The fresh row moved the task to review: the failed-task retry entry is gone and the
  // review actions replace it; the task was never optimistically claimed as retried.
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="review"] [data-task-card="t1"]')).toBe(1),
  );
  expect(countOf('button[aria-label="Retry task"]')).toBe(0);
  await expect.element(page.getByRole("button", { name: "Accept task" })).toBeVisible();
  expect(
    deskCommands.filter((command) => command.action === "review" || command.action === "post"),
  ).toEqual([]);
});

it("C15 对话与看板切换保留草稿、成员标签与订阅，工作流入口禁用", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  const subscribes: unknown[] = [];
  using _events = answerRpc(WS_METHODS.deskSubscribe, (input) => {
    subscribes.push(input);
    return Stream.fromIterable([deskHandoffEvent("handoff:h1", 2, "m1", "m2", "hi")]);
  });
  await using _app = await renderDeskThread("thread-c15-toggle", deskTeamSetupSnapshot());
  await vi.waitFor(() => expect(subscribes).toHaveLength(1));

  await userEvent.click(teamEditor());
  await insertText("keep my draft");
  await page.getByRole("button", { name: "Mention members" }).click();
  await page.getByRole("button", { name: "Mention Checker" }).click();
  await vi.waitFor(() => expect(countOf('[data-member-tag="m1"]')).toBe(1));

  // The board shows the same room; the workflow editor stays a disabled phase-2 entry.
  await page.getByRole("tab", { name: "Board" }).click();
  await expect.element(page.getByText("Task board").first()).toBeVisible();
  await expect
    .element(page.getByRole("tab", { name: "Workflow" }))
    .toHaveAttribute("aria-disabled", "true");

  await page.getByRole("tab", { name: "Conversation" }).click();
  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  // The draft, the member tag and the single subscription all survive the round trip.
  expect((teamEditor().element() as HTMLTextAreaElement).value).toBe("keep my draft");
  expect(countOf('[data-member-tag="m1"]')).toBe(1);
  expect(subscribes).toHaveLength(1);
});

it("C15 发布后重读快照，切到看板即可见服务端新任务", async () => {
  const deskCommands: DeskCommand[] = [];
  let setup = deskTeamSetupSnapshot({ tasks: [] });
  let setupReads = 0;
  using _desk = answerRpc(WS_METHODS.deskCommand, (input: DeskCommand) => {
    deskCommands.push(input);
    if (input.action === "post") {
      setup = deskTeamSetupSnapshot({
        tasks: [{ ...deskFailedTask(), state: "running", error: null, artifact: null }],
      });
    }
    return Effect.succeed({ id: input.requestId, revision: 2 });
  });
  await using _app = await renderDeskThread("thread-c15-post-fresh", deskTeamSetupSnapshot());
  using _setup = answerRpc(WS_METHODS.deskSetup, () => {
    setupReads += 1;
    return Effect.succeed(setup);
  });

  await expect.element(page.getByText("Team conversation").first()).toBeVisible();
  await userEvent.click(teamEditor());
  await insertText("fresh task please");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(deskCommands.some((command) => command.action === "post")).toBe(true),
  );

  // The post receipt re-read the snapshot; the board shows the server's new task at once.
  await page.getByRole("tab", { name: "Board" }).click();
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="running"] [data-task-card="t1"]')).toBe(1),
  );
  // Event-driven refresh only: exactly one snapshot re-read after the post receipt.
  expect(setupReads).toBe(1);
});

it("C15 看板审批仅发送快照字段，成功后重读快照显示运行", async () => {
  const deskCommands: DeskCommand[] = [];
  const approval = { actionDigest: "t1:1", planVersion: 1, expiresAt: 6_000_000 };
  let setup = deskTeamSetupSnapshot({
    tasks: [{ ...deskFailedTask(), state: "queued", attempt: 1, revision: 2, approval }],
  });
  let setupReads = 0;
  using _desk = answerRpc(WS_METHODS.deskCommand, (input: DeskCommand) => {
    deskCommands.push(input);
    if (input.action === "approve") {
      setup = deskTeamSetupSnapshot({
        tasks: [{ ...deskFailedTask(), state: "running", attempt: 1, revision: 3, error: null }],
      });
    }
    return Effect.succeed({ id: input.requestId, revision: 2 });
  });
  await using _app = await renderDeskThread(
    "thread-c15-approve",
    deskTeamSetupSnapshot({
      tasks: [{ ...deskFailedTask(), state: "queued", attempt: 1, revision: 2, approval }],
    }),
  );
  using _setup = answerRpc(WS_METHODS.deskSetup, () => {
    setupReads += 1;
    return Effect.succeed(setup);
  });

  await page.getByRole("tab", { name: "Board" }).click();
  await page.getByRole("button", { name: /Check units/ }).click();
  await expect.element(page.getByText("Awaiting approval")).toBeVisible();
  await page.getByRole("button", { name: "Approve task" }).click();
  // The command carries exactly the snapshot's approval fields, never a client digest.
  await vi.waitFor(() =>
    expect(deskCommands.some((command) => command.action === "approve")).toBe(true),
  );
  const approveCommand = deskCommands.find((command) => command.action === "approve");
  expect(approveCommand?.revision).toBe(2);
  expect(approveCommand?.body).toEqual({
    taskId: "t1",
    attempt: 1,
    actionDigest: "t1:1",
    planVersion: 1,
    expiresAt: 6_000_000,
  });
  // The refreshed snapshot moved the task to running and cleared the approval.
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="running"] [data-task-card="t1"]')).toBe(1),
  );
  expect(countOf('button[aria-label="Approve task"]')).toBe(0);
  expect(setupReads).toBe(1);
});

it("C15 审批失败重读快照并内联报错", async () => {
  const deskCommands: DeskCommand[] = [];
  const approval = { actionDigest: "t1:1", planVersion: 1, expiresAt: 6_000_000 };
  let setup = deskTeamSetupSnapshot({
    tasks: [{ ...deskFailedTask(), state: "queued", attempt: 1, revision: 2, approval }],
  });
  let setupReads = 0;
  using _desk = answerRpc(WS_METHODS.deskCommand, (input: DeskCommand) => {
    deskCommands.push(input);
    if (input.action === "approve") {
      setup = deskTeamSetupSnapshot({
        tasks: [{ ...deskFailedTask(), state: "running", attempt: 1, revision: 3, error: null }],
      });
      return Effect.fail(new DeskCommandCoded({ code: "stale", message: "approval moved on" }));
    }
    return Effect.succeed({ id: input.requestId, revision: 2 });
  });
  await using _app = await renderDeskThread(
    "thread-c15-approve-fail",
    deskTeamSetupSnapshot({
      tasks: [{ ...deskFailedTask(), state: "queued", attempt: 1, revision: 2, approval }],
    }),
  );
  using _setup = answerRpc(WS_METHODS.deskSetup, () => {
    setupReads += 1;
    return Effect.succeed(setup);
  });

  await page.getByRole("tab", { name: "Board" }).click();
  await page.getByRole("button", { name: /Check units/ }).click();
  await page.getByRole("button", { name: "Approve task" }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("approval moved on");
  await vi.waitFor(() => expect(setupReads).toBeGreaterThanOrEqual(1));
  // The fresh snapshot shows the truth: the task runs and the stale approve entry is gone.
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="running"] [data-task-card="t1"]')).toBe(1),
  );
  expect(countOf('button[aria-label="Approve task"]')).toBe(0);
  expect(deskCommands.filter((command) => command.action === "approve")).toHaveLength(1);
});

it("C15 停止与暂停/恢复成功后重读快照保持看板新鲜", async () => {
  const deskCommands: DeskCommand[] = [];
  const setup = deskTeamSetupSnapshot({
    tasks: [{ ...deskFailedTask(), state: "running", error: null, artifact: null }],
  });
  let setupReads = 0;
  using _desk = answerDeskCommands(deskCommands);
  await using _app = await renderDeskThread("thread-c15-stop-refresh", setup);
  using _setup = answerRpc(WS_METHODS.deskSetup, () => {
    setupReads += 1;
    return Effect.succeed(setup);
  });

  await page.getByRole("tab", { name: "Board" }).click();
  await page.getByRole("button", { name: /Check units/ }).click();
  await page.getByRole("button", { name: "Stop task" }).click();
  await vi.waitFor(() =>
    expect(
      deskCommands.some(
        (command) =>
          command.action === "stop" &&
          (command.body as { readonly taskId?: unknown }).taskId === "t1",
      ),
    ).toBe(true),
  );
  // The receipt projection shows stopping; stopping still maps to the running column.
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="running"] [data-task-card="t1"]')).toBe(1),
  );
  await expect.element(page.getByText("Stopping")).toBeVisible();

  const board = page.getByRole("group", { name: "Task board" });
  await board.getByRole("button", { name: "Pause team" }).click();
  await vi.waitFor(() =>
    expect(
      deskCommands.some(
        (command) =>
          command.action === "stop" &&
          (command.body as { readonly taskId?: unknown }).taskId === undefined,
      ),
    ).toBe(true),
  );
  await expect.element(board.getByRole("button", { name: "Resume team" })).toBeVisible();
  await board.getByRole("button", { name: "Resume team" }).click();
  await vi.waitFor(() =>
    expect(deskCommands.some((command) => command.action === "resume")).toBe(true),
  );
  // One snapshot re-read per successful mutating command (stop, pause, resume) — and no more.
  await vi.waitFor(() => expect(setupReads).toBe(3));
  expect(setupReads).toBe(3);
});

// ── C16: the presentational TeamShell boundary ──────────────────────────────────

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

it("renders the solo node without any team chrome", async () => {
  await using _app = await render(
    <TeamShell
      mode="solo"
      tab="conversation"
      setup={null}
      solo={<button>single player</button>}
      conversation={null}
      board={null}
      sidebar={null}
      labels={{ conversation: "Conversation", board: "Board" }}
      select={() => {}}
    />,
  );
  await expect.element(page.getByRole("button", { name: "single player" })).toBeVisible();
  await expect.element(page.getByRole("tab", { name: "Conversation" })).not.toBeInTheDocument();
});

it("moves the member panel into a closable drawer on narrow screens with focus return", async () => {
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
  };
  await using _app = await render(
    <TeamShell
      mode="team"
      tab="conversation"
      setup={null}
      solo={null}
      conversation={<p>timeline area</p>}
      board={null}
      sidebar={<button>project entry</button>}
      labels={{ conversation: "Conversation", board: "Board" }}
      select={() => {}}
    />,
  );
  // Narrow viewport: the lg breakpoint (1024px) no longer applies.
  await page.viewport(900, 800);
  // The sidebar lives inside an accessible drawer; the project entry never disappears.
  const drawer = page.getByRole("dialog", { name: "Team panel" });
  await expect.element(drawer).toBeVisible();
  await expect.element(drawer.getByRole("button", { name: "project entry" })).toBeVisible();
  // Closing returns focus to the header toggle that opens it again.
  await drawer.getByRole("button", { name: "Close team panel" }).click();
  await expect.element(page.getByRole("dialog", { name: "Team panel" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Show team panel" })).toHaveFocus();
});

it("YC Desk 组队讨论：选择本地顾问生成草案、继续讨论并转入手动确认", async () => {
  const deskCommands: DeskCommand[] = [];
  using _desk = answerDeskCommands(deskCommands);
  const discussCalls: DeskDiscussInput[] = [];
  using _discuss = answerRpc(WS_METHODS.deskDiscuss, (input: DeskDiscussInput) => {
    discussCalls.push(input);
    if (discussCalls.length === 1) {
      return Effect.succeed({
        reply: "建议一位协调者和一位分析师。",
        roster: {
          members: [
            {
              id: "lead",
              name: "Lead",
              role: "Coordinator",
              prompt: "Coordinate the team and review results.",
              instance: "codex",
              model: "gpt-5.4",
              effort: "high",
              tools: ["read"],
              level: 2,
            },
            {
              id: "analyst",
              name: "Analyst",
              role: "Data analyst",
              prompt: "Inspect the measurements.",
              instance: "codex",
              model: "gpt-5.5",
              tools: [],
              level: 1,
            },
          ],
          leader: "lead",
        },
      });
    }
    return Effect.succeed({
      reply: "已更新为只保留协调者的草案。",
      roster: {
        members: [
          {
            id: "lead",
            name: "Lead",
            role: "Coordinator",
            prompt: "Coordinate the team and review results.",
            instance: "codex",
            model: "gpt-5.4",
            effort: "high",
            tools: ["read"],
            level: 2,
          },
        ],
        leader: null,
      },
    });
  });
  await using _app = await renderDeskThread("thread-advisor-discussion");

  // The first message is parked and opens setup; nothing is delivered yet.
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Analyze the lab measurements and prepare the report.");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("YC Desk first-time team setup")).toBeVisible();
  await vi.waitFor(() =>
    expect(deskCommands.some((command) => command.action === "post")).toBe(true),
  );

  // Enter the discussion mode: both advisor and model are explicit local selections.
  await page.getByRole("button", { name: /Discuss with a local advisor/ }).click();
  await expect.element(page.getByText("Discuss team roles with a local advisor")).toBeVisible();
  await expect.element(page.getByLabelText("Local advisor")).toBeVisible();
  await expect.element(page.getByLabelText("Advisor model")).toBeVisible();

  const box = page.getByLabelText("Message the advisor");
  await userEvent.click(box);
  await insertText("Please propose roles");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(discussCalls).toHaveLength(1));
  expect(discussCalls[0]!.advisor).toEqual({ instanceId: "codex", model: "gpt-5.4" });
  expect(discussCalls[0]!.goal).toBe("Analyze the lab measurements and prepare the report.");
  expect(discussCalls[0]!.message).toBe("Please propose roles");
  expect(discussCalls[0]!.history).toEqual([]);
  expect(discussCalls[0]!.draft).toBeNull();
  expect(typeof discussCalls[0]!.requestId).toBe("string");
  // The advisor reply and proposed roster appear; no task/delivery command was sent.
  await expect.element(page.getByText("建议一位协调者和一位分析师。")).toBeVisible();
  await expect.element(page.getByText("Roster draft")).toBeVisible();
  await expect.element(page.getByText("(Leader)")).toBeVisible();
  await expect.element(page.getByText("Analyst", { exact: true })).toBeVisible();
  expect(deskCommands.filter((command) => command.action === "choose")).toHaveLength(0);

  // Continuing the conversation includes the prior turns and the current draft.
  await userEvent.click(box);
  await insertText("Only keep the lead");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(discussCalls).toHaveLength(2));
  expect(discussCalls[1]!.history).toEqual([
    { role: "user", text: "Please propose roles" },
    { role: "advisor", text: "建议一位协调者和一位分析师。" },
  ]);
  expect(discussCalls[1]!.draft?.members.map((member) => member.id)).toEqual(["lead", "analyst"]);
  expect(discussCalls[1]!.message).toBe("Only keep the lead");
  await expect.element(page.getByText("已更新为只保留协调者的草案。")).toBeVisible();

  // The edited draft opens in the manual form, defaults remain covered, and confirm sends
  // the roster exactly once.
  await page.getByRole("button", { name: "Review and edit draft" }).click();
  await expect.element(page.getByText("Team members")).toBeVisible();
  await expect.element(page.getByLabelText("Role")).toHaveValue("Coordinator");
  await page.getByRole("button", { name: "Confirm team" }).click();
  await vi.waitFor(() =>
    expect(deskCommands.some((command) => command.action === "choose")).toBe(true),
  );
  const choose = deskCommands.find((command) => command.action === "choose");
  const roster =
    choose === undefined
      ? undefined
      : (
          choose.body as {
            readonly roster?: { readonly members: Array<{ readonly id: string }> };
          }
        ).roster;
  expect(roster?.members.map((member) => member.id)).toEqual(["lead"]);
  expect(deskCommands.filter((command) => command.action === "choose")).toHaveLength(1);
});

it("C15 refreshes a running card on asynchronous reply while the board is visible", async () => {
  const signal = Promise.withResolvers<void>();
  const reply = {
    ...deskHandoffEvent("reply:r", 3, "m1", "m2", "done"),
    kind: "reply",
    body: { type: "reply", member: "m1", taskId: "t1", run: "r", text: "done" },
  };
  using _events = answerRpc(WS_METHODS.deskSubscribe, () =>
    Stream.fromEffect(
      Effect.promise(async () => {
        await signal.promise;
        return reply;
      }),
    ),
  );
  const task = { ...deskFailedTask(), error: null, artifact: null };
  await using _app = await renderDeskThread(
    "thread-c15-async",
    deskTeamSetupSnapshot({ tasks: [{ ...task, state: "running", revision: 2 }] }),
  );
  await page.getByRole("tab", { name: "Board" }).click();
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="running"] [data-task-card="t1"]')).toBe(1),
  );
  using _setup = answerRpc(WS_METHODS.deskSetup, () =>
    Effect.succeed(deskTeamSetupSnapshot({ tasks: [{ ...task, state: "review", revision: 3 }] })),
  );
  signal.resolve();
  await vi.waitFor(() =>
    expect(countOf('[data-task-column="review"] [data-task-card="t1"]')).toBe(1),
  );
  expect(countOf('[data-task-column="running"] [data-task-card="t1"]')).toBe(0);
});

it("renders team replies as formatted headings, tables and emphasis", async () => {
  const text = "## Results\n\n| Current | Value |\n|---:|---:|\n| 200 | 29.50 |\n\n- **Verified**";
  const reply = {
    ...deskHandoffEvent("reply:md", 1, "m1", "m2", "done"),
    kind: "reply",
    body: { type: "reply", member: "m1", run: "md", text },
  };
  using _events = answerRpc(WS_METHODS.deskSubscribe, () => Stream.fromIterable([reply]));
  await using _app = await renderDeskThread("thread-c15-md", deskTeamSetupSnapshot());
  await expect.element(page.getByRole("heading", { name: "Results" })).toBeVisible();
  await expect.element(page.getByRole("cell", { name: "29.50" })).toBeVisible();
  expect(countOf("li strong")).toBeGreaterThan(0);
});
