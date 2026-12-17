import * as Schema from "effect/Schema";
import { expect, test } from "vite-plus/test";

import { DeskRoster, validRoster } from "./DeskTeam.ts";
import type { Member, Roster } from "./DeskTeam.ts";

const makeMember = (overrides: Partial<Member> = {}): Member => ({
  id: "a",
  name: "科研",
  role: "核对",
  prompt: "核对单位",
  instance: "i",
  model: "m",
  tools: [],
  level: 0,
  ...overrides,
});

const ready = new Set(["i"]);

const encodeRoster = Schema.encodeSync(DeskRoster);
const decodeRoster = Schema.decodeUnknownSync(DeskRoster);

test("A3 定义可验证的团队配置与成员身份", () => {
  const m = {
    id: "a",
    name: "科研",
    role: "核对",
    prompt: "核对单位",
    instance: "i",
    model: "m",
    tools: [],
    level: 0,
  };
  const r = { members: [m, { ...m, id: "b", name: "数据" }], leader: null };
  expect(validRoster(r, new Set(["i"]))).toBe(true);
  expect(validRoster({ ...r, leader: "ghost" }, new Set(["i"]))).toBe(false);
  expect(validRoster({ ...r, members: [m, m] }, new Set(["i"]))).toBe(false);
});

test("A3 序列化回环保留 roster", () => {
  const roster: Roster = {
    members: [makeMember(), makeMember({ id: "b", name: "数据", level: 2 })],
    leader: "a",
  };
  const wire = JSON.parse(JSON.stringify(encodeRoster(roster)));
  expect(decodeRoster(wire)).toEqual(roster);
  expect(validRoster(roster, ready)).toBe(true);
});

test("A3 两个成员共用同一实例和模型通过", () => {
  const roster: Roster = {
    members: [makeMember(), makeMember({ id: "b", name: "数据" })],
    leader: null,
  };
  expect(validRoster(roster, ready)).toBe(true);
});

test("A3 空成员列表拒绝", () => {
  expect(validRoster({ members: [], leader: null }, ready)).toBe(false);
});

test("A3 空白 id/name/role/model/prompt 拒绝", () => {
  const blanks: ReadonlyArray<Partial<Member>> = [
    { id: " " },
    { name: " " },
    { role: " " },
    { model: " " },
    { prompt: " " },
  ];
  for (const blank of blanks) {
    expect(validRoster({ members: [makeMember(blank)], leader: null }, ready)).toBe(false);
  }
});

test("A3 未知实例拒绝", () => {
  expect(validRoster({ members: [makeMember({ instance: "ghost" })], leader: null }, ready)).toBe(
    false,
  );
});

test("A3 非整数 level 拒绝", () => {
  expect(validRoster({ members: [makeMember({ level: 1.5 })], leader: null }, ready)).toBe(false);
});

test("A3 越级 level 拒绝", () => {
  expect(validRoster({ members: [makeMember({ level: 5 })], leader: null }, ready)).toBe(false);
  expect(validRoster({ members: [makeMember({ level: -1 })], leader: null }, ready)).toBe(false);
});
