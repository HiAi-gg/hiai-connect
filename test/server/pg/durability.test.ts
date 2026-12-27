import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import type { Database } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { RETURN_URL, serviceToken } from "../fixtures.js";
import { dataOf, emptySchema, makeDeps, openSchema, send, testApp } from "../helpers.js";

const schema = "test_lock";
const seedRefresh = "fixture-refresh-seed";
const clientSecret = "google-user-client-secret";

let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  await emptySchema(database, schema);
  deps = makeDeps(database);
  app = testApp(deps);
});

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

type ProbeResult = {
  code: number;
  parsed: Record<string, unknown> | null;
  stderr: string;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function startCoordinator(): {
  url: string;
  fetches: Array<{ proc: string; hash: string }>;
  release: () => void;
  stop: () => void;
} {
  const fetches: Array<{ proc: string; hash: string }> = [];
  const waiters: Array<() => void> = [];
  let permits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/") {
        const body = (await request.json()) as { proc?: unknown; hash?: unknown };
        fetches.push({ proc: String(body.proc ?? ""), hash: String(body.hash ?? "") });
        return new Response("ok");
      }
      if (url.pathname === "/hold") {
        if (permits > 0) {
          permits -= 1;
          return new Response("ok");
        }
        await new Promise<void>((resolve) => waiters.push(resolve));
        return new Response("ok");
      }
      return new Response("no", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    fetches,
    release() {
      const waiter = waiters.shift();
      if (waiter) waiter();
      else permits += 1;
    },
    stop() {
      server.stop(true);
    },
  };
}

async function readPipe(stream: Bun.Subprocess["stdout"]): Promise<string> {
  if (!stream || typeof stream === "number") return "";
  return new Response(stream).text();
}

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const probeFile = fileURLToPath(new URL("../probes/probe.ts", import.meta.url));

function spawnProbe(env: Record<string, string>): Bun.Subprocess {
  return Bun.spawn({
    cmd: ["bun", probeFile],
    cwd: tmpdir(),
    env: { ...process.env, ...env, PROBE_SCHEMA: schema },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function finishProbe(child: Bun.Subprocess, timeoutMs = 15_000): Promise<ProbeResult> {
  const timer = setTimeout(() => child.kill(), timeoutMs);
  const code = await child.exited;
  clearTimeout(timer);
  const stdout = await readPipe(child.stdout);
  const stderr = await readPipe(child.stderr);
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl && (stdout.includes(databaseUrl) || stderr.includes(databaseUrl))) {
    throw new Error("probe output contains database url");
  }
  let line: string | undefined;
  for (const entry of stdout.trim().split("\n")) {
    if (entry.startsWith("{")) line = entry;
  }
  return {
    code,
    parsed: line ? (JSON.parse(line) as Record<string, unknown>) : null,
    stderr: stderr.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted]"),
  };
}

async function waitFor(label: string, predicate: () => boolean): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 12_000) throw new Error(`timeout: ${label}`);
    await Bun.sleep(25);
  }
}

async function seedGoogle(): Promise<{ token: string; connectionId: string }> {
  const token = serviceToken("marketing");
  const created = await send(app, "/api/v1/projects", {
    token,
    body: { sourceTenant: `lock-${crypto.randomUUID()}`, displayName: "Lock" },
  });
  expect(created.status).toBe(200);
  const projectId = String(dataOf(created.json).id);
  const connection = await send(app, "/api/v1/connections", {
    token,
    body: {
      projectId,
      provider: "google",
      authKind: "authorized_user",
      credentials: { clientId: "user-client", clientSecret, refreshToken: seedRefresh },
    },
  });
  expect(connection.status).toBe(200);
  return { token, connectionId: String(dataOf(connection.json).id) };
}

async function readConnection(
  id: string,
): Promise<{ status: string; generation: number; hasSecret: boolean }> {
  const rows = await database.sql<{ status: string; generation: number; has_secret: boolean }[]>`
    select status, refresh_generation as generation, ciphertext is not null as has_secret
    from connections where id = ${id}
  `;
  const row = rows[0];
  if (!row) throw new Error("missing connection");
  return { status: row.status, generation: row.generation, hasSecret: row.has_secret };
}

describe("cross-process refresh and oauth state", () => {
  test("serializes refresh rotation across two processes", async () => {
    const { connectionId } = await seedGoogle();
    const coordinator = startCoordinator();
    try {
      const first = spawnProbe({
        PROBE_KIND: "refresh",
        PROBE_PROVIDER: "google",
        PROBE_CONNECTION_ID: connectionId,
        PROBE_COORDINATOR: coordinator.url,
        PROBE_HOLD: "1",
        PROBE_PROC: "a",
      });
      const second = spawnProbe({
        PROBE_KIND: "refresh",
        PROBE_PROVIDER: "google",
        PROBE_CONNECTION_ID: connectionId,
        PROBE_COORDINATOR: coordinator.url,
        PROBE_HOLD: "1",
        PROBE_PROC: "b",
      });
      await waitFor("first fetch", () => coordinator.fetches.length >= 1);
      coordinator.release();
      await waitFor("second fetch", () => coordinator.fetches.length >= 2);
      coordinator.release();
      const results = await Promise.all([finishProbe(first), finishProbe(second)]);
      expect(results.map((result) => result.parsed?.ok)).toEqual([true, true]);
      expect(results[0]?.parsed?.checkout).toBe(repoRoot);
      expect(results[0]?.parsed?.cwd).toBe(tmpdir());
      expect(coordinator.fetches[0]?.hash).toBe(sha256(seedRefresh));
      const winner = coordinator.fetches[0]?.proc;
      expect(coordinator.fetches[1]?.hash).toBe(sha256(`rotated-${winner}`));
      expect(await readConnection(connectionId)).toEqual({
        status: "active",
        generation: 2,
        hasSecret: true,
      });
    } finally {
      coordinator.stop();
    }
  });

  test("a revoke during refresh clears the rotated secret", async () => {
    const { connectionId } = await seedGoogle();
    const coordinator = startCoordinator();
    try {
      const refresher = spawnProbe({
        PROBE_KIND: "refresh",
        PROBE_PROVIDER: "google",
        PROBE_CONNECTION_ID: connectionId,
        PROBE_COORDINATOR: coordinator.url,
        PROBE_HOLD: "1",
        PROBE_PROC: "hold",
      });
      await waitFor("held fetch", () => coordinator.fetches.length === 1);
      const revoker = spawnProbe({
        PROBE_KIND: "revoke",
        PROBE_CONNECTION_ID: connectionId,
        PROBE_COORDINATOR: coordinator.url,
        PROBE_PROC: "revoke",
      });
      await Bun.sleep(200);
      coordinator.release();
      const refreshed = await finishProbe(refresher);
      const revoked = await finishProbe(revoker);
      expect(refreshed.parsed?.ok).toBe(true);
      expect(revoked.parsed).toEqual(
        expect.objectContaining({ ok: true, status: "revoked", hasSecret: false, called: false }),
      );
      expect(await readConnection(connectionId)).toEqual({
        status: "revoked",
        generation: expect.any(Number),
        hasSecret: false,
      });
      const later = spawnProbe({
        PROBE_KIND: "refresh",
        PROBE_PROVIDER: "google",
        PROBE_CONNECTION_ID: connectionId,
        PROBE_COORDINATOR: coordinator.url,
        PROBE_PROC: "after",
      });
      const follow = await finishProbe(later);
      expect(follow.parsed).toEqual(
        expect.objectContaining({
          ok: false,
          called: false,
          code: "connection_revoked",
          hasSecret: false,
        }),
      );
      expect(coordinator.fetches).toHaveLength(1);
    } finally {
      coordinator.stop();
    }
  });

  test("revoke before refresh does not call the provider", async () => {
    const { token, connectionId } = await seedGoogle();
    const revoked = await send(app, `/api/v1/connections/${connectionId}/revoke`, {
      method: "POST",
      token,
    });
    expect(revoked.status).toBe(200);
    const coordinator = startCoordinator();
    try {
      const probe = spawnProbe({
        PROBE_KIND: "refresh",
        PROBE_PROVIDER: "google",
        PROBE_CONNECTION_ID: connectionId,
        PROBE_COORDINATOR: coordinator.url,
        PROBE_PROC: "idle",
      });
      const result = await finishProbe(probe);
      expect(result.parsed).toEqual(
        expect.objectContaining({ ok: false, called: false, code: "connection_revoked" }),
      );
      expect(coordinator.fetches).toHaveLength(0);
      expect((await readConnection(connectionId)).hasSecret).toBe(false);
    } finally {
      coordinator.stop();
    }
  });

  test("one of two callback processes exchanges the code", async () => {
    const token = serviceToken("marketing");
    const created = await send(app, "/api/v1/projects", {
      token,
      body: { sourceTenant: `oauth-${crypto.randomUUID()}`, displayName: "Callback" },
    });
    const projectId = String(dataOf(created.json).id);
    const started = await send(app, "/api/v1/connections/oauth/start", {
      token,
      body: { projectId, provider: "x", returnUrl: RETURN_URL },
    });
    expect(started.status).toBe(200);
    const state =
      new URL(String(dataOf(started.json).authorizationUrl)).searchParams.get("state") ?? "";
    const coordinator = startCoordinator();
    try {
      const left = spawnProbe({
        PROBE_KIND: "callback",
        PROBE_PROVIDER: "x",
        PROBE_PATH_PROVIDER: "x",
        PROBE_STATE: state,
        PROBE_CODE: "auth-code-fixture",
        PROBE_COORDINATOR: coordinator.url,
        PROBE_PROC: "left",
      });
      const right = spawnProbe({
        PROBE_KIND: "callback",
        PROBE_PROVIDER: "x",
        PROBE_PATH_PROVIDER: "x",
        PROBE_STATE: state,
        PROBE_CODE: "auth-code-fixture",
        PROBE_COORDINATOR: coordinator.url,
        PROBE_PROC: "right",
      });
      const results = await Promise.all([finishProbe(left), finishProbe(right)]);
      const codes = results.map((result) =>
        result.parsed?.ok === true ? "connected" : result.parsed?.code,
      );
      expect(codes.sort()).toEqual(["connected", "state_replayed"]);
      expect(coordinator.fetches).toHaveLength(1);
      const success = results.find((result) => result.parsed?.ok === true);
      expect(success?.parsed?.locationPath).toBe(RETURN_URL);
      expect(success?.parsed?.leaked).toBe(false);
    } finally {
      coordinator.stop();
    }
  });
});
