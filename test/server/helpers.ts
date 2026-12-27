import { createDatabase, type Database, databaseUrlForSchema } from "../../src/server/db/client.js";
import { ensureFixtureSchema, migrate } from "../../src/server/db/migrate.js";
import type { AppDeps } from "../../src/server/deps.js";
import { createApp } from "../../src/server/http/app.js";
import { testConfig } from "./fixtures.js";

export function requireDatabaseUrl(): string {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("NOT-RUN: DATABASE_URL is not set");
  return databaseUrl;
}

export async function openSchema(schema: string): Promise<Database> {
  const databaseUrl = requireDatabaseUrl();
  await ensureFixtureSchema(databaseUrl, schema);
  const database = createDatabase(databaseUrlForSchema(databaseUrl, schema));
  const check = await database.sql<
    { current_schema: string }[]
  >`select current_schema() as current_schema`;
  const current = check[0]?.current_schema;
  if (current !== schema) {
    await database.sql.end({ timeout: 1 });
    throw new Error(`refusing fixture connection outside ${schema}`);
  }
  await migrate(database.sql, databaseUrlForSchema(databaseUrl, schema));
  return database;
}

export async function emptySchema(database: Database, schema: string): Promise<void> {
  const check = await database.sql<
    { current_schema: string }[]
  >`select current_schema() as current_schema`;
  if (check[0]?.current_schema !== schema)
    throw new Error("refusing truncate outside fixture schema");
  for (const table of [
    "gate_policies",
    "gate_decisions",
    "gate_approvals",
    "gate_executions",
    "gate_reservations",
    "gate_suppressions",
    "gate_pauses",
    "gate_events",
    "gate_routes",
  ]) {
    await database.sql`delete from ${database.sql(table)}`;
  }
  await database.sql`delete from audit_events`;
  await database.sql`delete from oauth_states`;
  await database.sql`delete from import_rows`;
  await database.sql`delete from connections`;
  await database.sql`delete from service_grants`;
  await database.sql`delete from projects`;
}

export function makeDeps(
  database: Database,
  patch?: Partial<Pick<AppDeps, "fetchImpl" | "log" | "sleep" | "now">> & {
    config?: AppDeps["config"];
  },
): AppDeps {
  return {
    config: patch?.config ?? testConfig(),
    database,
    fetchImpl: patch?.fetchImpl ?? (async () => new Response("unexpected", { status: 500 })),
    now: patch?.now ?? (() => new Date()),
    sleep: patch?.sleep ?? (async () => undefined),
    log: patch?.log ?? (() => undefined),
  };
}

export function testApp(deps: AppDeps) {
  return createApp(deps);
}

export async function send(
  app: ReturnType<typeof createApp>,
  path: string,
  init: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; text: string; json: Json; headers: Headers }> {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  if (init.body !== undefined && !headers.has("content-type"))
    headers.set("content-type", "application/json");
  const response = await app.handle(
    new Request(`http://127.0.0.1${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
  );
  const text = await response.text();
  let json: Json = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as Json;
    } catch {
      json = text;
    }
  }
  return { status: response.status, text, json, headers: response.headers };
}

type Json = null | string | Record<string, unknown> | unknown[];

export function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("expected object");
  return value as Record<string, unknown>;
}

export function dataOf(payload: unknown): Record<string, unknown> {
  return asRecord(asRecord(payload).data);
}

export function assertSecretFree(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    if (secret.length > 0 && text.includes(secret)) {
      throw new Error("response or log contains a credential");
    }
  }
}
