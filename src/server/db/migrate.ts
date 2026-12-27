import { createHash } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";

import { assertSafeDatabaseUrl } from "../config.js";
import init from "../migrations/0001_init.sql" with { type: "text" };
import identity from "../migrations/0002_identity.sql" with { type: "text" };
import gate from "../migrations/0003_gate.sql" with { type: "text" };

const MIGRATION_SQL: readonly string[] = [init, identity, gate];

const VERSIONS = ["0001_init", "0002_identity", "0003_gate"] as const;

export async function migrate(sql: Sql, databaseUrl: string): Promise<void> {
  assertSafeDatabaseUrl(databaseUrl);
  if (MIGRATION_SQL.length !== VERSIONS.length) throw new Error("migration metadata mismatch");
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('hiai-connect-migrate:' || current_schema()))`;
    await tx.unsafe(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`,
    );
    for (let index = 0; index < VERSIONS.length; index += 1) {
      const version = VERSIONS[index];
      const text = MIGRATION_SQL[index];
      if (!version || text === undefined) throw new Error("migration metadata mismatch");
      const checksum = createHash("sha256").update(text).digest("hex");
      const existing = await tx<{ checksum: string }[]>`
        SELECT checksum FROM schema_migrations WHERE version = ${version}
      `;
      const row = existing[0];
      if (row) {
        if (row.checksum !== checksum) throw new Error(`migration checksum mismatch: ${version}`);
        continue;
      }
      await applyStatements(tx, text);
      await tx`
        INSERT INTO schema_migrations (version, checksum)
        VALUES (${version}, ${checksum})
      `;
    }
  });
}

async function applyStatements(tx: TransactionSql, text: string): Promise<void> {
  const statements = text
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  for (const statement of statements) {
    await tx.unsafe(statement);
  }
}

export async function ensureFixtureSchema(databaseUrl: string, schemaName: string): Promise<void> {
  if (!/^test_[a-z0-9_]+$/.test(schemaName)) throw new Error("invalid fixture schema");
  assertSafeDatabaseUrl(databaseUrl);
  const postgres = (await import("postgres")).default;
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
  try {
    await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
  } finally {
    await sql.end({ timeout: 1 });
  }
}
