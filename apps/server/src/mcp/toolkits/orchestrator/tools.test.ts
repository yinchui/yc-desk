import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("yc_team_send accepts only targetMemberId/text/replyTo/clientRequestId", () => {
  const tool = OrchestratorToolkit.tools.yc_team_send;
  expect(Object.keys(tool.parametersSchema.fields).sort()).toEqual([
    "clientRequestId",
    "replyTo",
    "targetMemberId",
    "text",
  ]);
  const decode = Schema.decodeUnknownSync(tool.parametersSchema);
  // A forged identity (sender/room/workspace/member) is not part of the decoded value, so it can
  // never shadow the server-resolved caller.
  expect(
    decode({ targetMemberId: "b", text: "hi", sender: "a", room: "r", workspace: "ws" }),
  ).toEqual({ targetMemberId: "b", text: "hi" });
});
