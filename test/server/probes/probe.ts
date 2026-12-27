import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { revokeLocked } from "../../../src/server/connections/service.js";
import { createDatabase, databaseUrlForSchema } from "../../../src/server/db/client.js";
import { finishOAuth } from "../../../src/server/oauth/flow.js";
import { refreshConnection } from "../../../src/server/refresh/refresh.js";
import { testConfig } from "../fixtures.js";

const schema = process.env.PROBE_SCHEMA ?? "";
const kind = process.env.PROBE_KIND ?? "";
const coordinator = process.env.PROBE_COORDINATOR ?? "";
const proc = process.env.PROBE_PROC ?? "proc";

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

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !/^test_[a-z0-9_]+$/.test(schema)) out({ ok: false, code: "probe_config" });

const database = createDatabase(databaseUrlForSchema(databaseUrl, schema));
const deps = {
  config: testConfig(),
  database,
  now: () => new Date(),
  sleep: async () => undefined,
  log: () => undefined,
  fetchImpl: probeFetch,
};

let called = false;

async function probeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  called = true;
  const url = String(input);
  const provider = process.env.PROBE_PROVIDER ?? "google";
  const expected =
    provider === "x" ? "https://api.x.com/2/oauth2/token" : "https://oauth2.googleapis.com/token";
  if (url !== expected) return new Response("bad-url", { status: 500 });
  const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
  const refreshToken = params.get("refresh_token") ?? "";
  const hash = createHash("sha256").update(refreshToken).digest("hex");
  await fetch(coordinator, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phase: "fetch", proc, hash }),
  });
  if (process.env.PROBE_HOLD === "1") {
    await fetch(`${coordinator}/hold`);
  }
  return Response.json({
    access_token: `access-${proc}`,
    refresh_token: `rotated-${proc}`,
    expires_in: 3600,
  });
}

try {
  const check = await database.sql<
    { current_schema: string }[]
  >`select current_schema() as current_schema`;
  if (check[0]?.current_schema !== schema) out({ ok: false, code: "wrong_schema" });
  if (kind === "refresh") {
    const connectionId = required("PROBE_CONNECTION_ID");
    try {
      const result = await refreshConnection(deps, connectionId, { force: true });
      const row = await readRow(connectionId);
      out({
        ok: true,
        called,
        status: row.status,
        generation: row.refresh_generation,
        hasSecret: row.has_secret,
        tokenExpiresAt: result.tokenExpiresAt !== null,
      });
    } catch (error) {
      const row = await readRow(required("PROBE_CONNECTION_ID"));
      out({
        ok: false,
        called,
        code: codeOf(error),
        status: row.status,
        generation: row.refresh_generation,
        hasSecret: row.has_secret,
      });
    }
  } else if (kind === "revoke") {
    await revokeLocked(deps, required("PROBE_CONNECTION_ID"));
    const row = await readRow(required("PROBE_CONNECTION_ID"));
    out({
      ok: true,
      called,
      status: row.status,
      generation: row.refresh_generation,
      hasSecret: row.has_secret,
    });
  } else if (kind === "callback") {
    const state = required("PROBE_STATE");
    const code = process.env.PROBE_CODE ?? "auth-code-fixture";
    const pathProvider = process.env.PROBE_PATH_PROVIDER ?? "x";
    const url = new URL(`http://127.0.0.1/api/v1/oauth/${pathProvider}/callback`);
    url.searchParams.set("state", state);
    url.searchParams.set("code", code);
    url.searchParams.set("returnUrl", "https://evil.example/phish");
    try {
      const response = await finishOAuth(deps, url, pathProvider);
      const location = response.headers.get("location") ?? "";
      out({
        ok: response.status === 302,
        called,
        status: response.status,
        locationPath: safeLocation(location),
        leaked:
          location.includes("access_token") ||
          location.includes(code) ||
          location.includes("refresh_token"),
      });
    } catch (error) {
      out({ ok: false, called, code: codeOf(error), status: 0, leaked: false });
    }
  } else {
    out({ ok: false, code: "probe_kind" });
  }
} catch (error) {
  out({ ok: false, code: codeOf(error), called });
} finally {
  await database.sql.end({ timeout: 1 });
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) out({ ok: false, code: "probe_config" });
  return value ?? "";
}

async function readRow(
  id: string,
): Promise<{ status: string; refresh_generation: number; has_secret: boolean }> {
  const rows = await database.sql<
    { status: string; refresh_generation: number; has_secret: boolean }[]
  >`
    select status, refresh_generation, ciphertext is not null as has_secret
    from connections where id = ${id}
  `;
  const row = rows[0];
  if (!row) return { status: "missing", refresh_generation: -1, has_secret: false };
  return row;
}

function codeOf(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : "probe_failed";
}

function safeLocation(location: string): string {
  try {
    const url = new URL(location);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "";
  }
}
