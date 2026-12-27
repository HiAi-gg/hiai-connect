import { fileURLToPath } from "node:url";

import { createDatabase, databaseUrlForSchema } from "../../../src/server/db/client.js";
import { migrate } from "../../../src/server/db/migrate.js";

const schema = process.env.PROBE_SCHEMA ?? "";
const databaseUrl = process.env.DATABASE_URL ?? "";

function out(body: Record<string, unknown>): never {
  console.log(
    JSON.stringify({
      ...body,
      checkout: fileURLToPath(new URL("../..", import.meta.url)),
      cwd: process.cwd(),
    }),
  );
  process.exit(body.ok === true ? 0 : 1);
}

if (!databaseUrl || !/^test_[a-z0-9_]+$/.test(schema)) out({ ok: false, code: "probe_config" });

const database = createDatabase(databaseUrlForSchema(databaseUrl, schema));
try {
  const check = await database.sql<{ current_schema: string }[]>`
    select current_schema() as current_schema
  `;
  if (check[0]?.current_schema !== schema) out({ ok: false, code: "wrong_schema" });
  await migrate(database.sql, databaseUrlForSchema(databaseUrl, schema));
  const rows = await database.sql<{ version: string }[]>`
    select version from schema_migrations order by version
  `;
  out({ ok: true, versions: rows.map((row) => row.version) });
} catch {
  out({ ok: false, code: "migrate_failed" });
} finally {
  await database.sql.end({ timeout: 1 });
}
