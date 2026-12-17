import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE yc_relay(workspace TEXT NOT NULL, room TEXT NOT NULL, depth INTEGER NOT NULL, PRIMARY KEY(workspace,room))`;
});
