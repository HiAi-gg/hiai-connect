import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";

import { assertSafeDatabaseUrl } from "../config.js";
import * as schema from "./schema.js";

export type Database = {
  sql: Sql;
  db: PostgresJsDatabase<typeof schema>;
};

export function createDatabase(databaseUrl: string): Database {
  assertSafeDatabaseUrl(databaseUrl);
  const sql = postgres(databaseUrl, {
    max: 8,
    onnotice: () => undefined,
    connection: { application_name: "hiai-connect" },
  });
  const db = drizzle(sql, { schema });
  return { sql, db };
}

export function databaseUrlForSchema(databaseUrl: string, schemaName: string): string {
  if (!/^test_[a-z0-9_]+$/.test(schemaName)) {
    throw new Error("invalid fixture schema");
  }
  const url = new URL(databaseUrl);
  url.searchParams.set("options", `-csearch_path=${schemaName}`);
  return url.toString();
}
