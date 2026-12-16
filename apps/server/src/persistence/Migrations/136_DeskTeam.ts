import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE yc_workspace(workspace TEXT PRIMARY KEY, revision INTEGER NOT NULL, mode TEXT NOT NULL, draft TEXT, roster TEXT, policy TEXT NOT NULL)`;
  yield* sql`CREATE TABLE yc_request(workspace TEXT, room TEXT, id TEXT, body TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(workspace,id))`;
  yield* sql`CREATE TABLE yc_binding(workspace TEXT, room TEXT, member TEXT, thread TEXT NOT NULL UNIQUE, PRIMARY KEY(workspace,room,member))`;
  yield* sql`CREATE TABLE yc_event(seq INTEGER PRIMARY KEY AUTOINCREMENT,workspace TEXT NOT NULL,room TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(workspace,room,id))`;
  yield* sql`CREATE TABLE yc_delivery(workspace TEXT,room TEXT,msg TEXT,member TEXT,attempt INTEGER,command TEXT NOT NULL UNIQUE,state TEXT NOT NULL,run TEXT,PRIMARY KEY(workspace,room,msg,member,attempt))`;
  yield* sql`CREATE TABLE yc_task(workspace TEXT,room TEXT,id TEXT,revision INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(workspace,room,id))`;
  yield* sql`CREATE INDEX yc_replay ON yc_event(workspace,room,seq)`;
});
