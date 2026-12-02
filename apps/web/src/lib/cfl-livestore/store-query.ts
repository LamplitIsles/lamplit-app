import { queryDb, Schema, type Store } from "@livestore/livestore";
import { chatSchema } from "./chat-events";
import { validateRow, type SyncRow, type SyncScope } from "./recent";

const rowSchema = Schema.Struct({
  id: Schema.String,
  sessionId: Schema.String,
  messageId: Schema.String,
  orderKey: Schema.String,
  segmentIndex: Schema.Number,
  createdAt: Schema.Number,
  turnId: Schema.NullOr(Schema.String),
  operationId: Schema.NullOr(Schema.String),
  role: Schema.Literals(["user", "agent", "notice"]),
  text: Schema.String,
  renderJson: Schema.String,
});

const columns =
  "id, sessionId, messageId, orderKey, segmentIndex, createdAt, turnId, operationId, role, displayText AS text, renderJson";

export function timelineStore(
  store: Store<typeof chatSchema>,
  scope: SyncScope,
) {
  return {
    watch(limit: number, update: (rows: readonly SyncRow[]) => void) {
      const query = queryDb({
        query: `SELECT ${columns} FROM chat_rows WHERE sessionId = ? ORDER BY orderKey DESC, segmentIndex DESC LIMIT ?`,
        bindValues: [scope.sessionId, limit + 1],
        schema: Schema.Array(rowSchema),
        queriedTables: new Set(["chat_rows"]),
      });
      return store.subscribe(query, (rows) => {
        try {
          update(rows.map((row) => validateRow(row, scope.sessionId)));
        } catch {
          /* Keep the last validated view. */
        }
      });
    },
    contains(rows: readonly SyncRow[]) {
      if (!rows.length) return true;
      const found = store.query<SyncRow[]>({
        query: `SELECT ${columns} FROM chat_rows WHERE sessionId = ? AND id IN (${rows.map(() => "?").join(",")})`,
        bindValues: [scope.sessionId, ...rows.map((row) => row.id)],
      });
      const byId = new Map(found.map((row) => [row.id, row]));
      return rows.every((row) => {
        const actual = byId.get(row.id);
        return (
          !!actual &&
          (Object.keys(row) as Array<keyof SyncRow>).every(
            (key) => actual[key] === row[key],
          )
        );
      });
    },
    close: () => store.shutdownPromise(),
  };
}
