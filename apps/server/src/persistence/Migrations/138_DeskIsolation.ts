import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE yc_isolation(
    workspace TEXT NOT NULL,
    room TEXT NOT NULL,
    taskId TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    branch TEXT NOT NULL,
    worktreePath TEXT NOT NULL,
    PRIMARY KEY(workspace, room, taskId, attempt))`;
});
