import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { createDatabase, databaseUrlForSchema } from "../../../src/server/db/client.js";
import { ensureFixtureSchema, migrate } from "../../../src/server/db/migrate.js";
import { requireDatabaseUrl } from "../helpers.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const probeFile = fileURLToPath(new URL("../probes/migrate-probe.ts", import.meta.url));

function _statements(text: string): string[] {
  return text
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

describe("embedded migrations", () => {
  test("two startup processes migrate one schema once", async () => {
    const schema = "test_migrate";
    const databaseUrl = requireDatabaseUrl();
    const root = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
    await root.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await root.end({ timeout: 1 });
    await ensureFixtureSchema(databaseUrl, schema);
    const env = { ...process.env, DATABASE_URL: databaseUrl, PROBE_SCHEMA: schema };
    const spawnOne = () =>
      Bun.spawn({
        cmd: ["bun", probeFile],
        cwd: tmpdir(),
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
    const [left, right] = [spawnOne(), spawnOne()];
    const [leftCode, rightCode] = await Promise.all([left.exited, right.exited]);
    const leftText = await new Response(left.stdout).text();
    const rightText = await new Response(right.stdout).text();
    expect(leftCode).toBe(0);
    expect(rightCode).toBe(0);
    const leftBody = JSON.parse(leftText) as {
      ok: boolean;
      versions: string[];
      checkout: string;
      cwd: string;
    };
    const rightBody = JSON.parse(rightText) as {
      versions: string[];
      checkout: string;
      cwd: string;
    };
    expect(leftBody.ok).toBe(true);
    expect(leftBody.versions).toEqual(["0001_init", "0002_identity", "0003_gate"]);
    expect(rightBody.versions).toEqual(["0001_init", "0002_identity", "0003_gate"]);
    expect(leftBody.checkout).toBe(repoRoot);
    expect(rightBody.checkout).toBe(repoRoot);
    expect(leftBody.cwd).toBe(tmpdir());
    expect(rightBody.cwd).toBe(tmpdir());
    const database = createDatabase(databaseUrlForSchema(databaseUrl, schema));
    try {
      const rows = await database.sql<{ version: string; checksum: string }[]>`
        select version, checksum from schema_migrations order by version
      `;
      expect(rows.map((row) => row.version)).toEqual(["0001_init", "0002_identity", "0003_gate"]);
      expect(new Set(rows.map((row) => row.checksum)).size).toBe(3);
      await migrate(database.sql, databaseUrlForSchema(databaseUrl, schema));
      const again = await database.sql<{ versions: number }[]>`
        select count(*)::int as versions from schema_migrations
      `;
      expect(again[0]?.versions).toBe(3);
    } finally {
      await database.sql.end({ timeout: 1 });
    }
  });
});
