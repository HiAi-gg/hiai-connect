import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { Engine, type EngineOptions } from "../src/core/engine.js";
import type { ActionRequest, Facts } from "../src/core/types.js";
import { openPostgres } from "../src/db/postgres.js";
import { GATE_SCHEMA } from "../src/db/schema.js";
import type { Db } from "../src/db/sql.js";
import { openSqlite, runSchema } from "../src/db/sqlite.js";

/** SQLite always. PostgreSQL too when TEST_POSTGRES_URL names a disposable database. */
export const BACKENDS: Array<[string, () => Promise<Db>]> = [
  [
    "sqlite",
    async () => {
      const db = openSqlite(":memory:");
      await runSchema(db, GATE_SCHEMA);
      return db;
    },
  ],
];
const url = process.env.TEST_POSTGRES_URL;
if (url) {
  BACKENDS.push([
    "postgres",
    async () => {
      const schema = `test_${randomUUID().replaceAll("-", "")}`;
      const admin = postgres(url, { max: 1, onnotice() {} });
      await admin.unsafe(`CREATE SCHEMA ${schema}`);
      const client = postgres(url, {
        max: 8,
        onnotice() {},
        connection: { search_path: schema },
      });
      const db = openPostgres(client);
      await runSchema(db, GATE_SCHEMA);
      return {
        tx: db.tx,
        async close() {
          await client.end();
          await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
          await admin.end();
        },
      };
    },
  ]);
}

export const WRITE: Facts = { access: "write", authority: { ok: true } };
export const READ: Facts = { access: "read", authority: { ok: true } };

export function clock(start = "2030-01-07T10:00:00Z") {
  let at = Date.parse(start);
  return {
    now: () => new Date(at),
    forward(ms: number) {
      at += ms;
    },
  };
}

export function engineOn(db: Db, options: EngineOptions = {}): Engine {
  return new Engine(db, { now: clock().now, ...options });
}

export function post(n: number, extra: Partial<ActionRequest> = {}): ActionRequest {
  return {
    project: "alpha",
    environment: "test",
    actor: { id: "writer", kind: "agent" },
    action: "publish.post",
    connectionId: "con-1",
    accountId: "acc-1",
    subject: `post-${n}`,
    content: `text-${n}`,
    attachments: [{ name: "photo.png", digest: `file-${n}` }],
    batch: "series",
    idempotencyKey: `post-${n}`,
    ...extra,
  };
}
