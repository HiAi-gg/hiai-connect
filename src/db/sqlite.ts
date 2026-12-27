import { Database } from "bun:sqlite";
import type { Db, Tx, Value } from "./sql.js";

/** One local file, or `:memory:` for the demo. */
export function openSqlite(path: string): Db {
  const database = new Database(path, { create: true, strict: true });
  database.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  if (path !== ":memory:") database.exec("PRAGMA journal_mode = WAL;");
  let queue: Promise<unknown> = Promise.resolve();
  const tx: Tx = {
    async query<T>(sql: string, params: readonly Value[] = []) {
      return database.query(sql.replace(/\$(\d+)/g, "?$1")).all(...params) as T[];
    },
    async lock() {
      // BEGIN IMMEDIATE already holds the only write lock.
    },
  };
  return {
    tx(work) {
      const run = queue.then(async () => {
        database.exec("BEGIN IMMEDIATE");
        try {
          const result = await work(tx);
          database.exec("COMMIT");
          return result;
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
    async close() {
      await queue;
      database.close();
    },
  };
}

export async function runSchema(db: Db, schema: string): Promise<void> {
  await db.tx(async (tx) => {
    for (const statement of schema.split(";")) {
      if (statement.trim()) await tx.query(statement);
    }
  });
}
