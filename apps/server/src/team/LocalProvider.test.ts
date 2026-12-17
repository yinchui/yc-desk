import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { expect, test } from "vite-plus/test";
import {
  availability,
  isLocalCliDriver,
  listLocalCandidates,
  projectLocalCandidates,
} from "./LocalProvider.ts";

const makeProvider = (
  overrides: Partial<ServerProvider> & {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
  },
): ServerProvider => ({
  displayName: undefined,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "1970-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const CODEX = ProviderDriverKind.make("codex");

test("A2 从本机注册表筛选成员候选", () => {
  const p = { installed: true, enabled: true, status: "ready", auth: { status: "authenticated" } };
  expect(availability(p, true)).toBe("ready");
  expect(availability(p, false)).toBe("unavailable");
  expect(availability({ ...p, auth: { status: "unauthenticated" } }, true)).toBe("login");
});

test("A2 仅本机 CLI 驱动可入选", () => {
  expect(isLocalCliDriver(CODEX)).toBe(true);
  expect(isLocalCliDriver(ProviderDriverKind.make("acpRegistry"))).toBe(false);
  expect(isLocalCliDriver(ProviderDriverKind.make("remote"))).toBe(false);
});

test("A2 远端/代理/模拟驱动不因 installed 为真入选", () => {
  const local = makeProvider({ instanceId: ProviderInstanceId.make("codex"), driver: CODEX });
  const registry = makeProvider({
    instanceId: ProviderInstanceId.make("acpRegistry"),
    driver: ProviderDriverKind.make("acpRegistry"),
    installed: true,
  });
  const candidates = projectLocalCandidates([registry, local]);
  expect(candidates.map((candidate) => candidate.instanceId)).toEqual([local.instanceId]);
});

test("A2 只投影实例 ID、名称、模型选项、支持模式与状态", () => {
  const models = [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }];
  const provider = makeProvider({
    instanceId: ProviderInstanceId.make("codex"),
    driver: CODEX,
    displayName: "Codex",
    supportedRuntimeModes: ["auto", "full-access"],
    models,
    auth: { status: "authenticated", email: "member@example.com" },
  });
  const [candidate] = projectLocalCandidates([provider]);
  expect(candidate).toBeDefined();
  expect(candidate!.instanceId).toBe(provider.instanceId);
  expect(candidate!.name).toBe("Codex");
  expect(candidate!.models).toEqual(models);
  expect(candidate!.supportedModes).toEqual(["auto", "full-access"]);
  expect(candidate!.status).toBe("ready");
  expect(candidate!.availability).toBe("ready");
  expect(candidate!.diagnostic).toBeUndefined();
  expect(candidate!.canRedetect).toBe(false);
  // No auth or credential surface leaks into the projection.
  expect("auth" in candidate!).toBe(false);
  expect(JSON.stringify(candidate)).not.toContain("member@example.com");
});

test("A2 关闭或卸载后保留成员 ID 并阻止新尝试", () => {
  const disabled = makeProvider({
    instanceId: ProviderInstanceId.make("codex-disabled"),
    driver: CODEX,
    enabled: false,
  });
  const uninstalled = makeProvider({
    instanceId: ProviderInstanceId.make("codex-missing"),
    driver: CODEX,
    installed: false,
  });
  const candidates = projectLocalCandidates([disabled, uninstalled]);
  expect(candidates.map((candidate) => candidate.instanceId)).toEqual([
    disabled.instanceId,
    uninstalled.instanceId,
  ]);
  expect(candidates.map((candidate) => candidate.availability)).toEqual([
    "unavailable",
    "unavailable",
  ]);
  expect(candidates[0]!.diagnostic).toBeDefined();
  expect(candidates[0]!.canRedetect).toBe(false);
});

it.effect("A2 只读一次快照且零次投递线程", () =>
  Effect.gen(function* () {
    const reads = yield* Ref.make(0);
    const providers = [
      makeProvider({ instanceId: ProviderInstanceId.make("codex"), driver: CODEX }),
      makeProvider({
        instanceId: ProviderInstanceId.make("claude"),
        driver: ProviderDriverKind.make("claudeAgent"),
      }),
    ];
    // `listLocalCandidates` takes only `getProviders`: there is no thread-send
    // dependency, so running it proves the projection never dispatches.
    const candidates = yield* listLocalCandidates(
      Ref.updateAndGet(reads, (count) => count + 1).pipe(Effect.as(providers)),
    );
    assert.equal(yield* Ref.get(reads), 1);
    assert.deepEqual(
      candidates.map((candidate) => candidate.instanceId),
      [providers[0]!.instanceId, providers[1]!.instanceId],
    );
  }),
);
